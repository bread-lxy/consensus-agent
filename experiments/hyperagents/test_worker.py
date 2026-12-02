"""Protocol and execution tests. Fixtures here are not research performance evidence."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch
import unittest

import worker


class ProtocolTests(unittest.TestCase):
    def test_streamed_hash_preserves_unicode_and_newline_normalization(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent) as directory:
            source = Path(directory) / 'source.txt'
            source.write_bytes(('x' * 65535 + '\r\n共识\r证据\n' + '测' * 65536).encode('utf-8'))
            expected = hashlib.sha256(source.read_text(encoding='utf-8').encode('utf-8')).hexdigest()
            self.assertEqual(worker.normalized_digest(source), expected)

    def test_paths_cannot_escape_or_edit_infrastructure(self):
        for path in ('../task_agent.py', '/upstream/task_agent.py', 'agent/llm.py',
                     'skills/../../bad.py', 'tools\\bad.py', '.git/config'):
            with self.subTest(path=path), self.assertRaises(worker.WorkerError):
                worker.artifact_path(path)
        self.assertEqual(str(worker.artifact_path('skills/evidence.md')), 'skills/evidence.md')

    def test_loading_a_descendant_executes_the_new_meta_class(self):
        # Executes the real module loader twice; the programs are explicit software fixtures.
        parent = Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory(prefix='lineage-test-', dir=parent) as directory:
            candidate = Path(directory)
            source = candidate / 'meta_agent.py'
            source.write_text('class MetaAgent:\n    def forward(self): return 1\n', encoding='utf-8')
            with patch.object(worker, 'CANDIDATE', candidate):
                self.assertEqual(worker.load_agent('meta_agent', 'MetaAgent')().forward(), 1)
                source.write_text('class MetaAgent:\n    def forward(self): return 222\n', encoding='utf-8')
                self.assertEqual(worker.load_agent('meta_agent', 'MetaAgent')().forward(), 222)

    def test_response_id_is_checked(self):
        channel = worker.HostChannel(io.StringIO('{"jsonrpc":"2.0","id":99,"result":{}}\n'),
                                     io.StringIO(), {'modelRequests': 1, 'toolCalls': 1})
        with self.assertRaises(worker.WorkerError):
            channel.request('model.complete', {})

    def test_request_budget_prevents_another_host_call(self):
        channel = worker.HostChannel(io.StringIO('{"jsonrpc":"2.0","id":1,"result":{"text":"done"}}\n'),
                                     io.StringIO(), {'modelRequests': 1, 'toolCalls': 1})
        channel.complete('test', 'host')
        with self.assertRaises(worker.WorkerError):
            channel.complete('second', 'host')
        self.assertEqual(channel.sequence, 1)


@unittest.skipUnless(os.environ.get('RUN_DOCKER_TESTS') == '1', 'explicit Docker integration run required')
class DockerExecutionTests(unittest.TestCase):
    def invoke(self, request, handler=None, expected_status='ok'):
        args = ['docker', 'run', '--rm', '-i', '--network', 'none', '--read-only',
                '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                '--pids-limit', '64', '--memory', '1g', '--cpus', '2',
                '--tmpfs', '/candidate:rw,nosuid,nodev,size=16m,uid=65532,gid=65532',
                '--tmpfs', '/output:rw,nosuid,nodev,size=16m,uid=65532,gid=65532',
                '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m,uid=65532,gid=65532',
                os.environ.get('HYPERAGENTS_IMAGE', 'consensus-hyperagents:59a68f672dfb')]
        with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True, encoding='utf-8') as process:
            process.stdin.write(json.dumps(request) + '\n')
            process.stdin.flush()
            result = None
            for line in process.stdout:
                message = json.loads(line)
                if message['method'] == 'worker.result':
                    result = message['params']
                    break
                if handler is None:
                    self.fail('Fixture unexpectedly called the model or a host tool')
                response = handler(message)
                process.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': message['id'], 'result': response}) + '\n')
                process.stdin.flush()
            process.stdin.close()
            process.wait(timeout=20)
            errors = process.stderr.read()
            self.assertIsNotNone(result, errors)
            self.assertEqual(result['status'], expected_status, errors)
            return result

    def test_descendants_execute_inherited_meta_program(self):
        # This fixture makes the executed generation observable without any LLM.
        meta = '''from pathlib import Path
class MetaAgent:
    def __init__(self, **kwargs): pass
    def forward(self, repo_path, eval_path, iterations_left=None):
        generation = 1
        source = Path(__file__)
        source.write_text(source.read_text().replace(f"generation = {generation}", f"generation = {generation + 1}"))
        Path(repo_path, 'policies').mkdir(exist_ok=True)
        Path(repo_path, 'policies/generation.txt').write_text(str(generation))
'''
        artifacts = [{'path': 'meta_agent.py', 'content': meta}]
        first = self.invoke({'mode': 'meta', 'artifacts': artifacts})
        first_files = {a['path']: a['content'] for a in first['artifacts']}
        self.assertEqual(first_files['policies/generation.txt'], '1')
        second = self.invoke({'mode': 'meta', 'artifacts': first['artifacts']})
        second_files = {a['path']: a['content'] for a in second['artifacts']}
        self.assertEqual(second_files['policies/generation.txt'], '2')
        self.assertEqual(second['execution']['metaSha256'],
                         hashlib.sha256(first_files['meta_agent.py'].encode()).hexdigest())
        self.assertIn('generation = 3', second_files['meta_agent.py'])

    def test_native_tool_requires_host_admission_before_execution(self):
        calls = []
        def reply(message):
            calls.append(message['method'])
            if message['method'] == 'tool.admit':
                self.assertEqual(message['params']['name'], 'bash')
                return {'allowed': True}
            if len(calls) == 1:
                return {'text': '<json>{"tool_name":"bash","tool_input":{"command":"echo admitted-command"}}</json>'}
            self.assertIn('admitted-command', message['params']['messages'][-1]['content'])
            return {'text': 'No source change needed for this protocol fixture.'}
        result = self.invoke({'mode': 'meta', 'limits': {'modelRequests': 2, 'toolCalls': 1}}, reply)
        self.assertEqual(calls, ['model.complete', 'tool.admit', 'model.complete'])
        self.assertEqual(result['usage']['toolCalls'], 1)

    def test_native_tool_denial_stops_before_execution(self):
        calls = []
        def reply(message):
            calls.append(message['method'])
            if message['method'] == 'tool.admit':
                return {'allowed': False}
            return {'text': '<json>{"tool_name":"bash","tool_input":{"command":"echo must-not-run"}}</json>'}
        result = self.invoke({'mode': 'meta'}, reply, expected_status='error')
        self.assertEqual(calls, ['model.complete', 'tool.admit'])
        self.assertEqual(result['usage']['toolCalls'], 0)
        self.assertIn('Host denied native tool execution', result['error']['message'])

    def test_research_seed_uses_host_tools_and_returns_result(self):
        seed = (Path(__file__).parent / 'seed/task_agent.py').read_text(encoding='utf-8-sig')
        calls = []
        def reply(message):
            calls.append(message['method'])
            if message['method'] == 'research.tool':
                self.assertEqual(message['params'], {'name': 'get_state', 'arguments': {}})
                return {'content': [{'type': 'text', 'text': 'fixture-state'}]}
            if len(calls) == 1:
                return {'text': '<json>{"tool_name":"get_state","tool_input":{}}</json>'}
            self.assertIn('fixture-state', message['params']['messages'][-1]['content'])
            return {'text': 'fixture research completed'}
        result = self.invoke({'mode': 'task', 'artifacts': [{'path': 'task_agent.py', 'content': seed}],
                              'inputs': {'domain': 'protocol-test'},
                              'researchTools': [{'name': 'get_state', 'description': 'Read test state',
                                                 'input_schema': {'type': 'object', 'properties': {}}}]}, reply)
        self.assertEqual(result['prediction'], 'fixture research completed')
        self.assertEqual(calls, ['model.complete', 'research.tool', 'model.complete'])
        self.assertEqual(result['usage']['toolCalls'], 1)


if __name__ == '__main__':
    unittest.main()
