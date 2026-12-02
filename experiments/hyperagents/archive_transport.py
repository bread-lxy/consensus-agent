"""Transport-only startup adapter for the unmodified official archive runner."""
import importlib
import json
from pathlib import Path
from urllib.request import Request, urlopen

_config = json.loads(Path('/archive-transport/runtime.json').read_text())


def _request(operation, parameters):
    payload = json.dumps({'operation': operation, 'parameters': parameters}).encode()
    request = Request(_config['url'], data=payload,
                      headers={'Content-Type': 'application/json', 'Authorization': _config['token']})
    with urlopen(request, timeout=240) as response:
        result = json.load(response)
    if 'error' in result:
        raise RuntimeError(result['error'])
    return result['result']


def _complete(msg, model, temperature=0.0, max_tokens=16384, msg_history=None):
    messages = [{'role': item['role'], 'content': item.get('text', item.get('content', ''))}
                for item in (msg_history or [])]
    messages.append({'role': 'user', 'content': msg})
    result = _request('model', {'messages': messages, 'model': model,
                                'temperature': temperature, 'maxTokens': max_tokens})
    history = [{'role': item['role'], 'text': item['content']} for item in messages]
    history.append({'role': 'assistant', 'text': result['text']})
    return result['text'], history, result.get('usage', {})


llm = importlib.import_module('agent.llm')
llm.get_response_from_llm = _complete
withtools = importlib.import_module('agent.llm_withtools')
withtools.get_response_from_llm = _complete
_process_tool_call = withtools.process_tool_call


def _budgeted_tool_call(tools, name, arguments):
    admitted = _request('tool', {'name': name, 'arguments': arguments})
    if admitted.get('allowed') is not True:
        raise RuntimeError('Archive tool budget denied')
    return _process_tool_call(tools, name, arguments)


withtools.process_tool_call = _budgeted_tool_call
