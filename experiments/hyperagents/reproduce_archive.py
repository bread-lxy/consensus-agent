"""Run the official one-generation archive with transport/budget adaptation only."""
from __future__ import annotations
import argparse
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import threading
import time

from reproduce_codex import codex_complete, write_json


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--upstream', required=True, type=Path)
    parser.add_argument('--host-deps', required=True, type=Path)
    parser.add_argument('--reuse-source', type=Path)
    parser.add_argument('--prior-usage', type=Path)
    parser.add_argument('--windows-compatibility', action='store_true')
    parser.add_argument('--max-requests', type=int, default=16)
    parser.add_argument('--max-tools', type=int, default=24)
    parser.add_argument('--max-tokens', type=int, default=600000)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    cli = os.environ['CODEX_APP_RUNTIME_CLI_PATH']
    counts = (json.loads(args.prior_usage.read_text(encoding='utf-8')) if args.prior_usage
              else {'requests': 0, 'tools': 0, 'tokens': 0})
    mutex = threading.Lock()
    token = secrets.token_urlsafe(32)
    started = time.time()

    def persist_usage():
        temporary = args.output / 'usage.json.tmp'
        temporary.write_text(json.dumps(counts, indent=2), encoding='utf-8')
        temporary.replace(args.output / 'usage.json')

    persist_usage()

    class Gateway(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass
        def do_POST(self):
            if not hmac.compare_digest(self.headers.get('Authorization', ''), token):
                self.send_error(403)
                return
            length = int(self.headers.get('Content-Length', 0))
            if length <= 0 or length > 4 * 1024 * 1024:
                self.send_error(413)
                return
            request = json.loads(self.rfile.read(length))
            try:
                if request['operation'] == 'health':
                    result = {'ready': True}
                elif request['operation'] == 'tool':
                    with mutex:
                        if counts['tools'] >= args.max_tools:
                            raise RuntimeError('Global archive tool budget exhausted')
                        counts['tools'] += 1
                        persist_usage()
                    result = {'allowed': True}
                elif request['operation'] == 'model':
                    with mutex:
                        if counts['requests'] >= args.max_requests or counts['tokens'] >= args.max_tokens:
                            raise RuntimeError('Global archive model budget exhausted')
                        counts['requests'] += 1
                        number = counts['requests']
                        persist_usage()
                    result = codex_complete(request['parameters'], args.output, number, cli, 180)
                    usage = result.get('usage', {})
                    with mutex:
                        counts['tokens'] += usage.get('inputTokens', 0) + usage.get('outputTokens', 0)
                        persist_usage()
                else:
                    raise RuntimeError('Unknown gateway operation')
                response = {'result': result}
            except Exception as exc:
                response = {'error': f'{type(exc).__name__}: {exc}'}
            encoded = json.dumps(response).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Gateway)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    config = {'url': f'http://host.docker.internal:{server.server_port}/', 'token': token}
    build_dir = args.output / 'transport-build'
    build_dir.mkdir()
    write_json(build_dir / 'runtime.json', config)
    shutil.copyfile(Path(__file__).parent / 'archive_transport.py', build_dir / 'sitecustomize.py')
    (build_dir / 'Dockerfile').write_text('''FROM consensus-hyperagents:59a68f672dfb-rsi3
USER root
ENV PYTHONPATH=/archive-transport:/hyperagents HOME=/tmp
COPY sitecustomize.py runtime.json /archive-transport/
ENTRYPOINT []
WORKDIR /hyperagents
CMD ["tail", "-f", "/dev/null"]
''')
    environment = os.environ.copy()
    environment['PYTHONPATH'] = str(args.host_deps)
    environment['PYTHONDONTWRITEBYTECODE'] = '1'
    environment['MPLCONFIGDIR'] = str(args.output / 'matplotlib-cache')
    for name in ('GIT_DIR', 'GIT_WORK_TREE'):
        environment.pop(name, None)
    manifest = {'upstreamCommit': '59a68f672dfb92c74aeb7e61535d776fb36e172d',
                'maxGeneration': 1, 'evalSamples': 1, 'maxRequests': args.max_requests,
                'maxTools': args.max_tools, 'maxTokensBeforeNextRequest': args.max_tokens,
                'transport': 'existing official Codex CLI account', 'steps': [],
                'inheritedUsage': dict(counts), 'reuseSource': str(args.reuse_source) if args.reuse_source else None,
                'windowsCompatibility': args.windows_compatibility}
    write_json(args.output / 'manifest.json', manifest)
    def execute(name, command, cwd=None, timeout=60):
        with (args.output / f'{name}.log').open('w', encoding='utf-8') as output:
            completed = subprocess.run(command, cwd=cwd, env=environment, stdout=output,
                                       stderr=subprocess.STDOUT, text=True, timeout=timeout)
        manifest['steps'].append({'name': name, 'command': command, 'exitCode': completed.returncode})
        write_json(args.output / 'manifest.json', manifest)
        print(json.dumps({'step': name, 'exitCode': completed.returncode}), flush=True)
        if completed.returncode:
            raise RuntimeError(f'{name} failed; see {name}.log')
    source = args.reuse_source.resolve() if args.reuse_source else args.output / 'source'
    created_image = None
    try:
        existing = subprocess.run(['docker', 'image', 'inspect', 'hyperagents:latest'], capture_output=True)
        if existing.returncode == 0:
            raise RuntimeError('Official image alias hyperagents:latest already exists; refusing to replace it')
        if not args.reuse_source:
            execute('clone', ['git', 'clone', '--local', str(args.upstream), str(source)])
        execute('transport-image', ['docker', 'build', '-t', 'consensus-hyperagents:archive-transport', str(build_dir)], timeout=120)
        created_image = subprocess.check_output(
            ['docker', 'image', 'inspect', '--format', '{{.Id}}', 'consensus-hyperagents:archive-transport'],
            text=True).strip()
        execute('alias', ['docker', 'tag', 'consensus-hyperagents:archive-transport', 'hyperagents:latest'])
        volume = str(source.resolve()) + ':/hyperagents'
        probe = "import sitecustomize; print(sitecustomize._request('health', {}))"
        execute('gateway-probe', ['docker', 'run', '--rm', '-v', volume, 'hyperagents:latest', 'python', '-c', probe], timeout=30)
        if not args.reuse_source:
            execute('curate', [sys.executable, '-m', 'domains.paper_review.curate_subsets'], source)
        for split in (() if args.reuse_source else ('train', 'val')):
            run_id = f'initial_paper_review_filtered_100_{split}_0'
            execute(f'initial-{split}', ['docker', 'run', '--rm', '-v', volume, 'hyperagents:latest',
                    'python', '-m', 'domains.harness', '--domain', 'paper_review', '--run_id', run_id,
                    '--subset', f'_filtered_100_{split}', '--num_samples', '1', '--num_workers', '1'], timeout=240)
            execute(f'report-{split}', ['docker', 'run', '--rm', '-v', volume, 'hyperagents:latest',
                    'python', '-m', 'domains.report', '--domain', 'paper_review', '--dname', f'./outputs/{run_id}'])
        entry = ([sys.executable, str(Path(__file__).parent / 'platform_archive.py'), str(source)]
                 if args.windows_compatibility else [sys.executable, 'generate_loop.py'])
        execute('official-generate-loop', [*entry, '--domains', 'paper_review',
                '--run_id', 'codex_one_generation', '--max_generation', '1', '--eval_samples', '1',
                '--eval_workers', '1', '--skip_staged_eval', '--output_dir_parent', str(args.output / 'archives')], source, timeout=1500)
    except Exception as exc:
        manifest['failure'] = f'{type(exc).__name__}: {exc}'
        print(manifest['failure'], flush=True)
    finally:
        server.shutdown()
        server.server_close()
        # Remove only aliases still pointing to the exact image created by this run.
        if created_image:
            for alias in ('hyperagents:latest', 'consensus-hyperagents:archive-transport'):
                found = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', alias],
                                       capture_output=True, text=True)
                if found.returncode == 0 and found.stdout.strip() == created_image:
                    removed = subprocess.run(['docker', 'image', 'rm', alias], capture_output=True, text=True)
                    manifest.setdefault('imageCleanup', []).append({'alias': alias, 'exitCode': removed.returncode})
        (build_dir / 'runtime.json').unlink(missing_ok=True)
        manifest['usage'] = counts
        manifest['wallSeconds'] = round(time.time() - started, 3)
        write_json(args.output / 'manifest.json', manifest)
    if 'failure' in manifest:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
