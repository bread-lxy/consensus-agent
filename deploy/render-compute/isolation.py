"""Reuse the main branch's NsJail namespace, chroot and seccomp boundary."""
from __future__ import annotations

import asyncio
import codecs
import json
import os
from pathlib import Path
import shutil
import signal
import stat

ROOT = Path('/sandbox')
CONFIG = Path(__file__).with_name('sandbox.cfg')
POLICY = Path(__file__).with_name('syscalls.policy')
MAX_LOG = 200_000


def reset_workspace():
    # These roots are owned by the service, outside the jail; never follow links.
    for name in ('work/input', 'work/output', 'tmp'):
        directory = ROOT / name
        if directory.is_symlink():
            directory.unlink()
        elif directory.exists():
            shutil.rmtree(directory)
        directory.mkdir(mode=0o755)
        if name != 'work/input':
            os.chown(directory, 65532, 65532)


def check_workspace_size():
    total = entries = 0
    for name in ('work/output', 'tmp'):
        for _path, directories, files, fd in os.fwalk(ROOT / name, follow_symlinks=False):
            entries += len(directories) + len(files)
            if entries > 4096:
                raise RuntimeError('Too many output filesystem entries')
            for filename in files:
                try:
                    total += os.stat(filename, dir_fd=fd, follow_symlinks=False).st_size
                except FileNotFoundError:
                    continue
                if total > 64 * 1024 * 1024:
                    raise RuntimeError('Output workspace exceeded 64 MiB')


async def launch(seconds: int, *command: str):
    return await asyncio.create_subprocess_exec(
        'nsjail', '--config', str(CONFIG), '--chroot', str(ROOT),
        '--seccomp_policy', str(POLICY), '--time_limit', str(seconds), '--',
        *(command or ('/usr/local/bin/python', '-B', '/work/input/_code.py')),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, user=65532, group=65532, extra_groups=[],
        start_new_session=True, env={'PATH': '/usr/local/bin:/usr/bin:/bin'},
    )


async def stop(process):
    if process.returncode is None:
        try:
            process.send_signal(signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(process.wait(), 5)
        except TimeoutError:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()


async def execute(code: str):
    (ROOT / 'work/input/_code.py').write_text(code, encoding='utf-8')
    process = await launch(120)
    fragments = []
    size = 0

    async def collect(stream, prefix=''):
        nonlocal size
        decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
        while True:
            raw = await stream.read(8192)
            text = decoder.decode(raw, final=not raw)
            if text:
                text = prefix + text
                # JS consumers count UTF-16 code units.
                size += len(text.encode('utf-16-le')) // 2
                if size > MAX_LOG:
                    raise RuntimeError('Output exceeded 200000 characters')
                fragments.append(text)
            if not raw:
                return

    async def watch():
        while process.returncode is None:
            check_workspace_size()
            await asyncio.sleep(0.25)

    error = None
    tasks = [asyncio.create_task(collect(process.stdout)), asyncio.create_task(collect(process.stderr, '[stderr] ')), asyncio.create_task(watch())]
    try:
        async with asyncio.timeout(120):
            await asyncio.gather(process.wait(), *tasks)
        if process.returncode:
            error = f'Python exited with status {process.returncode}. Check stderr, memory usage and execution limits.'
    except (RuntimeError, TimeoutError) as exc:
        error = str(exc) or 'Python execution exceeded 120 seconds'
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        # NsJail's PID namespace also terminates descendants when its init exits.
        await stop(process)
    result = {'text': ''.join(fragments)}
    if error:
        result['error'] = error[:6000]
    return result


SELF_TEST = r'''
import json, os, socket, subprocess
assert os.getpid() == 1 and os.getppid() == 0
assert not os.path.exists('/runner/server.py')
assert not os.path.exists('/proc/self/environ')
assert 'RENDER_COMPUTE_API_KEY' not in os.environ
with open('/dev/null', 'wb') as stream: stream.write(b'discard')
with open('/dev/zero', 'rb') as stream: assert stream.read(8) == bytes(8)
with open('/dev/urandom', 'rb') as stream: assert len(stream.read(8)) == 8
for path in ('/usr/local/bin/python', '/work/input/_check.py'):
    try:
        with open(path, 'a'): pass
    except PermissionError: pass
    else: raise AssertionError('immutable file writable: ' + path)
try: socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except PermissionError: pass
else: raise AssertionError('network socket permitted')
try: os.chroot('/tmp')
except PermissionError: pass
else: raise AssertionError('additional chroot permitted')
assert subprocess.check_output(['/bin/sh', '-c', 'printf isolated']).decode() == 'isolated'
with open('/work/output/check.txt', 'w') as stream: stream.write('isolated')
print(json.dumps({'filesystem': True, 'processes': True, 'network': True, 'subprocess': True}))
'''


async def self_test():
    for name, minor in (('null', 3), ('zero', 5), ('urandom', 9)):
        path = ROOT / 'dev' / name
        # Render's image builder cannot create device nodes. Initialize only these
        # fixed devices before accepting requests; missing permission stops startup.
        try:
            info = path.lstat()
        except FileNotFoundError:
            os.mknod(path, stat.S_IFCHR | 0o666, os.makedev(1, minor))
            path.chmod(0o666)
            info = path.lstat()
        if not stat.S_ISCHR(info.st_mode) or info.st_rdev != os.makedev(1, minor):
            raise RuntimeError('Invalid sandbox device: ' + name)
    reset_workspace()
    (ROOT / 'work/input/_check.py').write_text(SELF_TEST)
    process = await launch(15, '/usr/local/bin/python', '-B', '/work/input/_check.py')
    try:
        output, error = await asyncio.wait_for(process.communicate(), 20)
        if process.returncode != 0:
            raise RuntimeError('Isolation self-test failed: ' + error.decode(errors='replace')[-4000:])
        result = json.loads(output)
        if not all(result.values()):
            raise RuntimeError('Incomplete isolation self-test')
        return result
    finally:
        await stop(process)
        reset_workspace()
