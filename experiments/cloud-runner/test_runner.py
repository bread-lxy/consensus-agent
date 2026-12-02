"""Zero-model checks against the actual Linux jail and WebSocket service."""
import asyncio
import base64
import hashlib
import json
import time
import unittest
import uuid

from aiohttp import WSMsgType
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from isolation import ROOT, launch, reset_workspace, stop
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

    async def execute(self, mode, artifacts, timeout=30000):
        request = json.dumps(dict(mode=mode, artifacts=artifacts, inputs={},
                                  limits=dict(modelRequests=1, toolCalls=1)))
        socket = await self.client.ws_connect('/execute')
        await socket.send_json(dict(input=request, timeoutMs=timeout, ticket=ticket(self.key, request, timeout)))
        result = None
        async with asyncio.timeout(timeout / 1000 + 10):
            async for message in socket:
                self.assertEqual(message.type, WSMsgType.TEXT)
                packet = json.loads(message.data)
                self.assertEqual(packet['method'], 'worker.result', 'Software fixtures must make no model/tool calls')
                result = packet['params']
        self.assertEqual(socket.close_code, 1000)
        self.assertIsNotNone(result)
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(result['upstreamCommit'], UPSTREAM)
        self.assertEqual(result['usage']['modelRequests'], 0)
        return result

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


if __name__ == '__main__':
    unittest.main(verbosity=2)
