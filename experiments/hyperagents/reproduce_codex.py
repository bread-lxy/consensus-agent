"""Functional reproduction using the official installed Codex CLI account.

This changes model transport only. It does not reproduce paper model scores.
No API tokens are read, copied, or converted into API credentials.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
import uuid


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')


def codex_complete(params, run_dir, number, cli, timeout):
    prompt = ('Complete the supplied model conversation as a text-only model. '
              'Return only the next assistant response, preserving any requested JSON format. '
              'Do not call built-in tools. Tool requests, when requested in the conversation, '
              'must be emitted as text for the caller to execute.\n\n'
              + json.dumps(params['messages'], ensure_ascii=False))
    command = [cli, 'exec', '--ignore-user-config', '--ephemeral', '--json',
               '--skip-git-repo-check', '--sandbox', 'read-only',
               '--disable', 'shell_tool', '--disable', 'multi_agent_v2',
               '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
               '-C', str(run_dir), '-']
    completed = subprocess.run(command, input=prompt, capture_output=True, text=True,
                               encoding='utf-8', errors='replace', timeout=timeout)
    (run_dir / f'codex-{number:03d}.jsonl').write_text(completed.stdout, encoding='utf-8')
    (run_dir / f'codex-{number:03d}.stderr.log').write_text(completed.stderr, encoding='utf-8')
    if completed.returncode:
        raise RuntimeError(f'Codex exited with status {completed.returncode}; inspect local stderr')
    outputs = []
    usage = {}
    for line in completed.stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        item = event.get('item', {})
        if event.get('type') == 'item.completed' and item.get('type') == 'agent_message':
            outputs.append(item['text'])
        if event.get('type') == 'turn.completed':
            raw = event.get('usage', {})
            usage = {'inputTokens': raw.get('input_tokens', 0),
                     'outputTokens': raw.get('output_tokens', 0)}
        if event.get('type') in {'error', 'turn.failed'}:
            raise RuntimeError(f'Codex model turn failed: {event.get("message", "see local event log")}')
        if item.get('type') in {'command_execution', 'file_change', 'mcp_tool_call'}:
            raise RuntimeError('Text-only model transport emitted a forbidden built-in tool event')
    if not outputs:
        raise RuntimeError('Codex returned no assistant text')
    return {'text': outputs[-1], 'usage': usage}


def run_worker(request, run_dir, cli, image, timeout):
    run_dir.mkdir(parents=True, exist_ok=False)
    write_json(run_dir / 'request.json', request)
    container_name = 'rsi-repro-' + uuid.uuid4().hex
    command = ['docker', 'run', '--name', container_name, '--rm', '-i', '--network', 'none', '--read-only',
               '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
               '--pids-limit', '128', '--memory', '1g', '--cpus', '2',
               '--tmpfs', '/candidate:rw,nosuid,nodev,size=16m,uid=65532,gid=65532',
               '--tmpfs', '/output:rw,nosuid,nodev,size=32m,uid=65532,gid=65532',
               '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m,uid=65532,gid=65532', image]
    events = queue.Queue()
    result = None
    admitted_tools = 0
    started = time.monotonic()
    stderr = (run_dir / 'worker.stderr.log').open('w', encoding='utf-8')
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=stderr, text=True, encoding='utf-8', bufsize=1)
    def read_lines():
        for line in process.stdout:
            events.put(line)
        events.put(None)
    reader = threading.Thread(target=read_lines, daemon=True)
    reader.start()
    try:
        process.stdin.write(json.dumps(request) + '\n')
        process.stdin.flush()
        with (run_dir / 'rpc.jsonl').open('w', encoding='utf-8') as log:
            while time.monotonic() - started < timeout * 12:
                line = events.get(timeout=timeout + 30)
                if line is None:
                    break
                log.write(line)
                log.flush()
                message = json.loads(line)
                method = message.get('method')
                if method == 'worker.result':
                    result = message['params']
                    write_json(run_dir / 'result.json', result)
                    break
                if method not in {'model.complete', 'research.tool', 'tool.admit'}:
                    raise RuntimeError(f'Unexpected worker method {method}')
                response = {'jsonrpc': '2.0', 'id': message['id']}
                try:
                    if method == 'research.tool':
                        raise RuntimeError('Official paper_review task does not require research tools')
                    if method == 'tool.admit':
                        admitted_tools += 1
                        if admitted_tools > request.get('limits', {}).get('toolCalls', 100):
                            raise RuntimeError('Host native tool budget exhausted')
                        response['result'] = {'allowed': True}
                    else:
                        response['result'] = codex_complete(message['params'], run_dir,
                                                            message['id'], cli, timeout)
                except Exception as exc:
                    response['error'] = {'code': -32001, 'message': str(exc)}
                log.write(json.dumps(response, ensure_ascii=False) + '\n')
                log.flush()
                process.stdin.write(json.dumps(response) + '\n')
                process.stdin.flush()
            process.stdin.close()
            exit_code = process.wait(timeout=30)
            if result is None:
                raise RuntimeError(f'Worker returned no result; exit code {exit_code}')
            result['wallSeconds'] = round(time.monotonic() - started, 3)
            result['workerExitCode'] = exit_code
            write_json(run_dir / 'result.json', result)
            print(json.dumps({'run': run_dir.name, 'status': result['status'],
                              'usage': result.get('usage'),
                              'evaluation': result.get('officialEvaluation')}, ensure_ascii=False), flush=True)
            return result
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
            subprocess.run(['docker', 'rm', '-f', container_name], capture_output=True, timeout=20)
        stderr.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--image', default='consensus-hyperagents:59a68f672dfb')
    parser.add_argument('--codex', default=os.environ.get('CODEX_APP_RUNTIME_CLI_PATH'))
    parser.add_argument('--timeout', type=int, default=180)
    parser.add_argument('--include-meta', action='store_true')
    args = parser.parse_args()
    if not args.codex or not Path(args.codex).is_file():
        parser.error('Existing official Codex executable is required')
    baseline = {'mode': 'task', 'officialTask': {'domain': 'paper_review', 'row': 0},
                'model': 'existing-codex-account', 'limits': {'modelRequests': 2, 'toolCalls': 1}}
    initial = run_worker(baseline, args.output / 'official-task', args.codex, args.image, args.timeout)
    if initial['status'] != 'ok':
        raise SystemExit(1)
    if args.include_meta:
        meta = run_worker({'mode': 'meta', 'model': 'existing-codex-account',
                           'limits': {'modelRequests': 8, 'toolCalls': 8}, 'iterationsLeft': 1,
                           'context': {'officialEvaluation': initial.get('officialEvaluation')}},
                          args.output / 'official-meta', args.codex, args.image, args.timeout)
        if meta['status'] != 'ok':
            raise SystemExit(1)
        child = dict(baseline, artifacts=meta['artifacts'])
        run_worker(child, args.output / 'child-task', args.codex, args.image, args.timeout)


if __name__ == '__main__':
    main()
