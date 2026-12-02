"""NsJail lifecycle. The service admits one isolated invocation at a time."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil
import signal
import stat

ROOT = Path('/sandbox')
CONFIG = Path(__file__).with_name('sandbox.cfg')
POLICY = Path(__file__).with_name('syscalls.policy')
WRITABLE = ('candidate', 'output', 'tmp')
MAX_LINE = 4 * 1024 * 1024
MAX_OUTPUT = 32 * 1024 * 1024


def reset_workspace():
    # The parent is root-owned and outside the jail. Never follow candidate links.
    for name in WRITABLE:
        directory = ROOT / name
        if directory.is_symlink():
            directory.unlink()
        elif directory.exists():
            shutil.rmtree(directory)
        directory.mkdir(mode=0o700)
        os.chown(directory, 65532, 65532)


def check_workspace_size():
    total = 0
    entries = 0
    for name in WRITABLE:
        for _path, directories, files, directory_fd in os.fwalk(ROOT / name, follow_symlinks=False):
            entries += len(directories) + len(files)
            if entries > 4096:
                raise RuntimeError('Candidate created too many filesystem entries')
            for filename in files:
                try:
                    total += os.stat(filename, dir_fd=directory_fd, follow_symlinks=False).st_size
                except FileNotFoundError:
                    continue
                if total > 64 * 1024 * 1024:
                    raise RuntimeError('Candidate exceeded its workspace limit')


async def launch(seconds: int, *command: str) -> asyncio.subprocess.Process:
    return await asyncio.create_subprocess_exec(
        'nsjail', '--config', str(CONFIG), '--chroot', str(ROOT),
        '--seccomp_policy', str(POLICY), '--time_limit', str(seconds),
        '--', *(command or ('/usr/local/bin/python', '-B', '/adapter/worker.py')),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, limit=MAX_LINE + 1,
        user=65532, group=65532, extra_groups=[], start_new_session=True,
        env={'PATH': '/usr/local/bin:/usr/bin:/bin'},
    )


async def stop(process: asyncio.subprocess.Process):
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


SELF_TEST = r'''
import json, os, socket, subprocess
assert os.getpid() == 1
assert os.getppid() == 0
assert not os.path.exists('/runner/server.py')
assert not os.path.exists('/proc/self/environ')
assert 'HOST_SECRET_SENTINEL' not in os.environ
with open('/dev/null', 'wb') as stream: stream.write(b'discard')
with open('/dev/zero', 'rb') as stream: assert stream.read(8) == bytes(8)
with open('/dev/urandom', 'rb') as stream: assert len(stream.read(8)) == 8
for path in ('/adapter/worker.py', '/upstream/task_agent.py', '/usr/local/bin/python'):
    try:
        with open(path, 'a'): pass
    except PermissionError: pass
    else: raise AssertionError('immutable file was writable: ' + path)
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except PermissionError: pass
else: raise AssertionError('network socket was permitted')
try:
    os.chroot('/tmp')
except PermissionError: pass
else: raise AssertionError('additional chroot was permitted')
assert subprocess.check_output(['/bin/bash', '-c', 'printf isolated']).decode() == 'isolated'
with open('/candidate/isolation-check.txt', 'w') as f: f.write('isolated')
print(json.dumps({'filesystem': True, 'processes': True, 'network': True, 'subprocess': True}))
'''


async def self_test():
    for name, minor in (('null', 3), ('zero', 5), ('urandom', 9)):
        info = (ROOT / 'dev' / name).stat()
        if not stat.S_ISCHR(info.st_mode) or info.st_rdev != os.makedev(1, minor):
            raise RuntimeError('Invalid sandbox device: ' + name)
    reset_workspace()
    (ROOT / 'candidate/isolation_check.py').write_text(SELF_TEST)
    process = await launch(15, '/usr/local/bin/python', '-B', '/candidate/isolation_check.py')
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
