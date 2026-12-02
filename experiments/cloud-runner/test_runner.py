"""Zero-model checks against the actual Linux jail and WebSocket service."""
import asyncio
import base64
import hashlib
import json
import time
import unittest
import uuid
from unittest.mock import patch

from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from isolation import ROOT
from server import PROTOCOL, RUNNER, UPSTREAM, Runner, create_app

ORIGIN = 'https://research.example.org'
AUDIENCE = 'https://runner.example.org'
TASK = '''from pathlib import Path
class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs):
        return {'generation': int(Path('/candidate/policies/generation.txt').read_text())}, []
'''
META = '''from pathlib import Path
class MetaAgent:
    def __init__(self, **kwargs): pass
    def forward(self, repo_path, eval_path, iterations_left=None):
        generation = 1
        source = Path(__file__)
        source.write_text(source.read_text().replace(f'generation = {generation}', f'generation = {generation + 1}'))
        Path(repo_path, 'policies').mkdir(exist_ok=True)
        Path(repo_path, 'policies/generation.txt').write_text(str(generation))
'''


def encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip('=')


def ticket(key, request, timeout=30000, **overrides):
    now = int(time.time())
    claims = dict(protocol=PROTOCOL, id=str(uuid.uuid4()), iat=now, exp=now + 120,
                  aud=AUDIENCE, timeoutMs=timeout, sha256=hashlib.sha256(request.encode()).hexdigest())
    claims.update(overrides)
    payload = encode(json.dumps(claims).encode())
    return payload + '.' + encode(key.sign(payload.encode()))


class Authorization(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.key = Ed25519PrivateKey.generate()
        self.runner = Runner(ORIGIN, AUDIENCE)
        self.runner.key = self.key.public_key()
        self.runner.key_time = time.monotonic()

    async def test_ticket_is_bound_to_request_deadline_origin_and_nonce(self):
        value = ticket(self.key, '{}')
        await self.runner.authorize(value, '{}', 30000)
        for request, timeout in [('{}', 30000), ('{"tampered":true}', 30000), ('{}', 60000)]:
            with self.assertRaises(ValueError):
                await self.runner.authorize(value, request, timeout)
        for claims in [dict(aud='https://other.example.org'), dict(exp=0), dict(iat=time.time()+60),
                       dict(exp=time.time()+500), dict(protocol='other')]:
            with self.assertRaises(ValueError):
                await self.runner.authorize(ticket(self.key, '{}', **claims), '{}', 30000)

    async def test_untrusted_signer_cannot_execute(self):
        from cryptography.exceptions import InvalidSignature
        with self.assertRaises(InvalidSignature):
            await self.runner.authorize(ticket(Ed25519PrivateKey.generate(), '{}'), '{}', 30000)


class Execution(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.key = Ed25519PrivateKey.generate()
        app = create_app(ORIGIN, AUDIENCE)
        self.runner = app[RUNNER]
        self.runner.key = self.key.public_key()
        self.runner.key_time = time.monotonic()
        self.client = TestClient(TestServer(app))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()

    async def execute(self, mode, artifacts, timeout=30000, handler=None, **options):
        request = json.dumps(dict(mode=mode, artifacts=artifacts, inputs={},
                                  limits=dict(modelRequests=2, toolCalls=1), **options))
        socket = await self.client.ws_connect('/execute')
        await socket.send_json(dict(input=request, timeoutMs=timeout, ticket=ticket(self.key, request, timeout)))
        result = None
        completed = False
        async with asyncio.timeout(timeout / 1000 + 10):
            async for message in socket:
                self.assertFalse(completed, 'No output may follow completion')
                if message.type == WSMsgType.TEXT:
                    self.assertEqual(json.loads(message.data), {'type': 'completed', 'protocol': PROTOCOL})
                    completed = True
                    continue
                self.assertEqual(message.type, WSMsgType.BINARY)
                packet = json.loads(message.data)
                if packet['method'] == 'worker.result':
                    result = packet['params']
                else:
                    self.assertIsNotNone(handler, 'Unexpected model/tool call from software fixture')
                    await socket.send_json(dict(jsonrpc='2.0', id=packet['id'], result=handler(packet)))
        self.assertEqual(socket.close_code, 1000)
        self.assertTrue(completed, 'The trusted runner must confirm process exit and cleanup')
        self.assertIsNotNone(result)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(result['upstreamCommit'], UPSTREAM)
        if handler is None:
            self.assertEqual(result['usage']['modelRequests'], 0)
        return result

    async def test_official_meta_tools_use_the_authenticated_host_channel(self):
        calls = []
        def reply(packet):
            calls.append(packet['method'])
            if packet['method'] == 'tool.admit':
                self.assertEqual(packet['params']['name'], 'bash')
                return {'allowed': True}
            if len(calls) == 1:
                return {'text': '<json>{"tool_name":"bash","tool_input":{"command":"echo admitted-command"}}</json>'}
            self.assertIn('admitted-command', packet['params']['messages'][-1]['content'])
            return {'text': 'No source change needed for this software fixture.'}
        result = await self.execute('meta', [], handler=reply)
        self.assertEqual(calls, ['model.complete', 'tool.admit', 'model.complete'])
        self.assertEqual(result['usage']['toolCalls'], 1)

    async def test_research_tools_use_the_same_host_protocol(self):
        calls = []
        def reply(packet):
            calls.append(packet['method'])
            if packet['method'] == 'research.tool':
                self.assertEqual(packet['params'], {'name': 'get_state', 'arguments': {}})
                return {'content': [{'type': 'text', 'text': 'fixture-state'}]}
            if len(calls) == 1:
                return {'text': '<json>{"tool_name":"get_state","tool_input":{}}</json>'}
            self.assertIn('fixture-state', packet['params']['messages'][-1]['content'])
            return {'text': 'fixture research completed'}
        seed = (ROOT / 'adapter/seed/task_agent.py').read_text(encoding='utf-8-sig')
        result = await self.execute('task', [dict(path='task_agent.py', content=seed)], handler=reply,
                                    researchTools=[dict(name='get_state', description='Read software fixture',
                                                        input_schema={'type': 'object', 'properties': {}})])
        self.assertEqual(result['prediction'], 'fixture research completed')
        self.assertEqual(calls, ['model.complete', 'research.tool', 'model.complete'])

    async def test_recursive_code_inheritance_and_research_execution(self):
        first = await self.execute('meta', [dict(path='meta_agent.py', content=META), dict(path='task_agent.py', content=TASK)])
        second = await self.execute('meta', first['artifacts'])
        research = await self.execute('task', second['artifacts'])
        self.assertEqual(research['prediction'], {'generation': 2})
        self.assertNotEqual(first['execution']['metaSha256'], second['execution']['metaSha256'])
        self.assertFalse(any((ROOT / 'candidate').iterdir()))

    async def test_disconnect_cleans_descendants_and_candidate_files(self):
        task = '''import subprocess, time
class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs):
        subprocess.Popen(['/bin/bash', '-c', 'while true; do sleep 1; done'])
        open('/candidate/running.txt', 'w').write('started')
        time.sleep(120)
'''
        request = json.dumps(dict(mode='task', inputs={}, artifacts=[dict(path='task_agent.py', content=task)],
                                  limits=dict(modelRequests=1, toolCalls=1)))
        socket = await self.client.ws_connect('/execute')
        await socket.send_json(dict(input=request, timeoutMs=30000, ticket=ticket(self.key, request)))
        async with asyncio.timeout(30):
            while not (ROOT / 'candidate/running.txt').exists():
                await asyncio.sleep(.05)
        await socket.close()
        async with asyncio.timeout(10):
            while self.runner.lock.locked():
                await asyncio.sleep(.05)
        self.assertFalse(any((ROOT / 'candidate').iterdir()))
        # A subsequent independent candidate must execute with a fresh filesystem.
        await self.execute('meta', [dict(path='meta_agent.py', content=META), dict(path='task_agent.py', content=TASK)])

    async def test_invalid_signature_never_acquires_execution_slot(self):
        socket = await self.client.ws_connect('/execute')
        await socket.send_json(dict(input='{"mode":"task"}', timeoutMs=30000,
                                    ticket=ticket(Ed25519PrivateKey.generate(), '{"mode":"task"}')))
        await socket.receive()
        self.assertEqual(socket.close_code, 1008)
        self.assertFalse(self.runner.lock.locked())

    async def test_failed_process_cannot_confirm_completion(self):
        task = '''import os
class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs):
        open('/candidate/failure.txt', 'w').write('must be removed')
        os._exit(4)
'''
        request = json.dumps(dict(mode='task', inputs={}, artifacts=[dict(path='task_agent.py', content=task)],
                                  limits=dict(modelRequests=1, toolCalls=1)))
        socket = await self.client.ws_connect('/execute')
        await socket.send_json(dict(input=request, timeoutMs=30000, ticket=ticket(self.key, request)))
        async with asyncio.timeout(30):
            async for message in socket:
                self.assertEqual(message.type, WSMsgType.BINARY, 'Failed execution must not send trusted completion')
        self.assertEqual(socket.close_code, 1011)
        self.assertFalse(any((ROOT / 'candidate').iterdir()))

    async def test_concurrent_tasks_have_independent_workspaces(self):
        def program(marker):
            return f'''import os, time
from pathlib import Path
class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs):
        target = Path('/candidate/marker.txt')
        assert not target.exists()
        target.write_text({marker!r})
        time.sleep(.1)
        return target.read_text(), []
'''
        first, second = await asyncio.gather(*(self.execute('task', [dict(path='task_agent.py', content=program(marker))])
                                                for marker in ('account-a-fixture', 'account-b-fixture')))
        self.assertEqual(first['prediction'], 'account-a-fixture')
        self.assertEqual(second['prediction'], 'account-b-fixture')

    async def test_heartbeats_continue_during_authorization_and_queue_wait(self):
        original_key = self.runner.public_key
        async def slow_key():
            await asyncio.sleep(.7)
            return await original_key()
        self.runner.public_key = slow_key
        response_type = web.WebSocketResponse
        task = '''class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs): return 'queue completed', []
'''
        await self.runner.lock.acquire()
        pending = None
        try:
            with patch('server.web.WebSocketResponse', side_effect=lambda **options:
                       response_type(**{**options, 'heartbeat': .2})):
                pending = asyncio.create_task(self.execute('task', [dict(path='task_agent.py', content=task)]))
                try:
                    await asyncio.sleep(1.2)
                    self.assertFalse(pending.done(), 'A live peer must survive authorization and queue waits')
                finally:
                    self.runner.lock.release()
                result = await pending
                self.assertEqual(result['prediction'], 'queue completed')
        finally:
            if pending is not None:
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
