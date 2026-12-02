"""Run pinned HyperAgents TaskAgent/MetaAgent inside an isolated container.

Only the LLM transport and explicitly granted research tools cross JSON-RPC.
The host owns authentication, budgets, domain authorization and final acceptance.
"""
from __future__ import annotations

import contextlib
import difflib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import sys
import traceback
from typing import Any

UPSTREAM = Path('/upstream')
CANDIDATE = Path('/candidate')
OUTPUT = Path('/output')
MAX_LINE_BYTES = 4 * 1024 * 1024
MAX_ARTIFACT_BYTES = 256 * 1024
MAX_ARTIFACT_COUNT = 64
MAX_ARTIFACT_TOTAL = 2 * 1024 * 1024
ALLOWED_ROOTS = {'skills', 'tools', 'policies'}
ALLOWED_SUFFIXES = {'.py', '.md', '.json', '.yaml', '.yml', '.txt'}


class WorkerError(RuntimeError):
    pass


def read_message(stream: Any) -> dict[str, Any]:
    line = stream.readline(MAX_LINE_BYTES + 1)
    if not line:
        raise WorkerError('Host closed the JSON-RPC channel')
    if len(line.encode('utf-8')) > MAX_LINE_BYTES:
        raise WorkerError('JSON-RPC message exceeds its size limit')
    value = json.loads(line)
    if not isinstance(value, dict):
        raise WorkerError('JSON-RPC message must be an object')
    return value


def artifact_path(value: Any) -> PurePosixPath:
    if not isinstance(value, str) or '\\' in value:
        raise WorkerError('Artifact path must be a POSIX relative path')
    path = PurePosixPath(value)
    if path.is_absolute() or '..' in path.parts or not path.parts:
        raise WorkerError('Artifact path leaves the candidate directory')
    if any(part.startswith('.') for part in path.parts):
        raise WorkerError('Hidden artifacts are not accepted')
    if str(path) in {'task_agent.py', 'meta_agent.py'}:
        return path
    if len(path.parts) < 2 or path.parts[0] not in ALLOWED_ROOTS:
        raise WorkerError(f'Artifact outside the allowed editing scope: {value}')
    if path.suffix not in ALLOWED_SUFFIXES:
        raise WorkerError(f'Unsupported artifact format: {value}')
    return path


def normalized_digest(path: Path) -> str:
    digest = hashlib.sha256()
    # Preserve the manifest's universal-newline normalization without holding
    # the official dataset and its encoded copy in memory simultaneously.
    with path.open(encoding='utf-8') as source:
        while chunk := source.read(64 * 1024):
            digest.update(chunk.encode('utf-8'))
    return digest.hexdigest()


def verify_upstream() -> dict[str, Any]:
    manifest = json.loads((Path('/adapter') / 'upstream-manifest.json').read_text())
    for relative, expected in manifest['files'].items():
        actual = normalized_digest(UPSTREAM / relative)
        if actual != expected:
            raise WorkerError(f'Pinned upstream integrity check failed: {relative}')
    return manifest


def prepare_candidate(artifacts: list[dict[str, Any]]) -> dict[str, str]:
    CANDIDATE.mkdir(parents=True, exist_ok=True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    if any(CANDIDATE.iterdir()):
        raise WorkerError('Candidate directory must be empty for each process')
    if len(artifacts) > MAX_ARTIFACT_COUNT:
        raise WorkerError('Too many candidate artifacts')
    seen: set[str] = set()
    total = 0
    for artifact in artifacts:
        path = artifact_path(artifact.get('path'))
        text = artifact.get('content')
        if not isinstance(text, str):
            raise WorkerError('Artifact content must be text')
        size = len(text.encode('utf-8'))
        total += size
        if size > MAX_ARTIFACT_BYTES or total > MAX_ARTIFACT_TOTAL:
            raise WorkerError('Candidate artifacts exceed their size limit')
        if str(path) in seen:
            raise WorkerError('Duplicate artifact path')
        seen.add(str(path))
        destination = CANDIDATE / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(text, encoding='utf-8')
    for name in ('task_agent.py', 'meta_agent.py'):
        if name not in seen:
            (CANDIDATE / name).write_bytes((UPSTREAM / name).read_bytes())
    return collect_artifacts()


def collect_artifacts() -> dict[str, str]:
    files: dict[str, str] = {}
    total = 0
    for path in sorted(CANDIDATE.rglob('*')):
        if path.is_symlink():
            raise WorkerError('Symlinks cannot be candidate artifacts')
        if path.is_dir():
            continue
        relative = str(path.relative_to(CANDIDATE).as_posix())
        artifact_path(relative)
        size = path.stat().st_size
        total += size
        if size > MAX_ARTIFACT_BYTES or total > MAX_ARTIFACT_TOTAL:
            raise WorkerError('Candidate artifacts exceed their size limit')
        files[relative] = path.read_bytes().decode('utf-8')
        if len(files) > MAX_ARTIFACT_COUNT:
            raise WorkerError('Too many candidate artifacts')
    if not {'task_agent.py', 'meta_agent.py'} <= files.keys():
        raise WorkerError('Candidate must retain both task_agent.py and meta_agent.py')
    return files


class HostChannel:
    def __init__(self, incoming: Any, outgoing: Any, limits: dict[str, Any]):
        self.incoming = incoming
        self.outgoing = outgoing
        self.sequence = 0
        self.model_requests = 0
        self.tool_calls = 0
        self.tokens = 0
        self.limits = limits

    def emit(self, method: str, params: dict[str, Any], request_id: int | None = None):
        message: dict[str, Any] = {'jsonrpc': '2.0', 'method': method, 'params': params}
        if request_id is not None:
            message['id'] = request_id
        self.outgoing.write(json.dumps(message, ensure_ascii=False) + '\n')
        self.outgoing.flush()

    def request(self, method: str, params: dict[str, Any]) -> Any:
        self.sequence += 1
        self.emit(method, params, self.sequence)
        response = read_message(self.incoming)
        if response.get('jsonrpc') != '2.0' or response.get('id') != self.sequence:
            raise WorkerError('Host response does not match the pending request')
        if 'error' in response:
            error = response['error']
            raise WorkerError(f"Host request failed: {error.get('message', 'unspecified error')}")
        if 'result' not in response:
            raise WorkerError('Host response is missing result')
        return response['result']

    def complete(self, msg: str, model: str, temperature: float = 0.0,
                 max_tokens: int = 16384, msg_history=None):
        if self.model_requests >= self.limits['modelRequests']:
            raise WorkerError('Model request budget exhausted')
        self.model_requests += 1
        messages = [{'role': item['role'], 'content': item.get('text', item.get('content', ''))}
                    for item in (msg_history or [])]
        messages.append({'role': 'user', 'content': msg})
        result = self.request('model.complete', {
            'messages': messages, 'model': model,
            'temperature': temperature, 'maxTokens': max_tokens,
        })
        if not isinstance(result, dict) or not isinstance(result.get('text'), str):
            raise WorkerError('Model response must contain text')
        usage = result.get('usage', {})
        total = usage.get('totalTokens')
        if total is None:
            total = usage.get('inputTokens', 0) + usage.get('outputTokens', 0)
        if isinstance(total, (int, float)) and total >= 0:
            self.tokens += int(total)
        history = [{'role': item['role'], 'text': item['content']} for item in messages]
        history.append({'role': 'assistant', 'text': result['text']})
        return result['text'], history, usage

    def research_tool(self, name: str, arguments: dict[str, Any]) -> Any:
        if self.tool_calls >= self.limits['toolCalls']:
            raise WorkerError('Research tool budget exhausted')
        self.tool_calls += 1
        return self.request('research.tool', {'name': name, 'arguments': arguments})

    def usage(self) -> dict[str, int]:
        return {'modelRequests': self.model_requests, 'tokens': self.tokens,
                'toolCalls': self.tool_calls}


def install_transport(channel: HostChannel, research_tools: list[dict[str, Any]]):
    sys.path.insert(0, str(UPSTREAM))
    sys.path.insert(0, str(CANDIDATE))
    llm = importlib.import_module('agent.llm')
    llm.get_response_from_llm = channel.complete
    withtools = importlib.import_module('agent.llm_withtools')
    withtools.get_response_from_llm = channel.complete
    original_loader = withtools.load_tools
    names = {tool['name'] for tool in research_tools}
    if len(names) != len(research_tools):
        raise WorkerError('Duplicate research tool names')

    def load_tools(logging=print, names=[]):
        if names != 'research':
            return original_loader(logging=logging, names=names)
        def wrap(name):
            return lambda **kwargs: channel.research_tool(name, kwargs)
        return [{'name': tool['name'], 'info': tool,
                 'function': wrap(tool['name']), 'host_proxy': True} for tool in research_tools]

    withtools.load_tools = load_tools
    original_process = withtools.process_tool_call

    def bounded_tool_call(tools, name, arguments):
        if not tools.get(name, {}).get('host_proxy', False):
            if channel.tool_calls >= channel.limits['toolCalls']:
                raise WorkerError('Agent tool budget exhausted')
            permission = channel.request('tool.admit', {'name': name, 'arguments': arguments})
            if not isinstance(permission, dict) or permission.get('allowed') is not True:
                raise WorkerError('Host denied native tool execution')
            channel.tool_calls += 1
        return original_process(tools, name, arguments)

    withtools.process_tool_call = bounded_tool_call


def load_agent(module_name: str, class_name: str):
    spec = importlib.util.spec_from_file_location(module_name, CANDIDATE / f'{module_name}.py')
    if spec is None or spec.loader is None:
        raise WorkerError('Could not load candidate agent')
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return getattr(module, class_name)


def resolve_inputs(request: dict[str, Any]) -> dict[str, Any]:
    official = request.get('officialTask')
    if official is None:
        inputs = request.get('inputs')
        if not isinstance(inputs, dict):
            raise WorkerError('Task request must include inputs')
        return inputs
    if official.get('domain') != 'paper_review':
        raise WorkerError('Only the official paper_review smoke experiment is configured')
    index = official.get('row', 0)
    if isinstance(index, bool) or not isinstance(index, int) or index < 0:
        raise WorkerError('Official row must be a nonnegative integer')
    import pandas as pd
    from domains.paper_review.utils import format_input_dict
    data = pd.read_csv(UPSTREAM / 'domains/paper_review/dataset.csv', dtype=str)
    if index >= len(data):
        raise WorkerError('Official row index exceeds dataset')
    row = data.iloc[index]
    # Only the unchanged official formatter sees the task input. Labels remain out of model input.
    request['_officialRow'] = row.to_dict()
    return format_input_dict(row)


def run(request: dict[str, Any], channel: HostChannel) -> dict[str, Any]:
    manifest = verify_upstream()
    mode = request.get('mode')
    if mode not in {'task', 'meta'}:
        raise WorkerError('mode must be task or meta')
    before = prepare_candidate(request.get('artifacts', []))
    install_transport(channel, request.get('researchTools', []))
    os.chdir(CANDIDATE)
    context_path = OUTPUT / 'evaluation'
    context_path.mkdir(exist_ok=True)
    (context_path / 'context.json').write_text(json.dumps(request.get('context', {})), encoding='utf-8')
    model = request.get('model', 'host-selected')
    if mode == 'task':
        agent_class = load_agent('task_agent', 'TaskAgent')
        agent = agent_class(model=model, chat_history_file=str(OUTPUT / 'task-history.md'))
        prediction, history = agent.forward(resolve_inputs(request))
        result: dict[str, Any] = {'status': 'ok', 'mode': mode, 'prediction': prediction,
                                 'history': history, 'upstreamCommit': manifest['commit']}
        if '_officialRow' in request:
            import pandas as pd
            from domains.report import report
            row = dict(request['_officialRow'])
            row['prediction'] = prediction
            pd.DataFrame([row]).to_csv(OUTPUT / 'predictions.csv', index=False)
            official_report, _ = report(str(OUTPUT), 'paper_review')
            result['officialEvaluation'] = official_report
            result['officialTask'] = {'domain': 'paper_review', 'questionId': row['question_id']}
    else:
        agent_class = load_agent('meta_agent', 'MetaAgent')
        agent = agent_class(model=model, chat_history_file=str(OUTPUT / 'meta-history.md'))
        meta_history = agent.forward(repo_path=str(CANDIDATE), eval_path=str(context_path),
                      iterations_left=request.get('iterationsLeft'))
        after = collect_artifacts()
        diff = ''.join(''.join(difflib.unified_diff(
            before.get(path, '').splitlines(keepends=True), after.get(path, '').splitlines(keepends=True),
            fromfile=f'a/{path}', tofile=f'b/{path}')) for path in sorted(before.keys() | after.keys()))
        result = {'status': 'ok', 'mode': mode,
                  'artifacts': [{'path': path, 'content': content} for path, content in after.items()],
                  'diff': diff,
                  'rationale': (meta_history[-1].get('text', '') if isinstance(meta_history, list) and meta_history
                                else 'Official MetaAgent returned no rationale; inspect the actual source diff.'),
                  'upstreamCommit': manifest['commit']}
    result['execution'] = {
        'className': 'TaskAgent' if mode == 'task' else 'MetaAgent',
        'taskSha256': hashlib.sha256(before['task_agent.py'].encode('utf-8')).hexdigest(),
        'metaSha256': hashlib.sha256(before['meta_agent.py'].encode('utf-8')).hexdigest(),
        'modelTransport': 'host-json-rpc',
    }
    result['usage'] = channel.usage()
    return result


def main():
    outgoing, incoming = sys.stdout, sys.stdin
    request = read_message(incoming)
    if request.get('method') == 'worker.run':
        request = request.get('params', {})
    supplied = request.get('limits', {})
    limits = {'modelRequests': supplied.get('modelRequests', 40),
              'toolCalls': supplied.get('toolCalls', 100)}
    if any(isinstance(value, bool) or not isinstance(value, int) or value <= 0
           for value in limits.values()):
        raise WorkerError('Worker budgets must be positive integers')
    channel = HostChannel(incoming, outgoing, limits)
    try:
        # Imported candidate prints and upstream reports cannot corrupt the host protocol.
        with contextlib.redirect_stdout(sys.stderr):
            result = run(request, channel)
        channel.emit('worker.result', result)
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        channel.emit('worker.result', {'status': 'error', 'mode': request.get('mode'),
                     'error': {'code': type(exc).__name__, 'message': str(exc)},
                     'usage': channel.usage()})
        raise SystemExit(1)


if __name__ == '__main__':
    main()
