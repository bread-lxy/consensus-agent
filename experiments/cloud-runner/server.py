"""Authenticated cloud transport for the pinned HyperAgents worker.

The trusted research server retains model credentials, account authorization,
durable budgets and evaluation data. Candidates receive only stdin/stdout RPC.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import math
import os
import time
from urllib.parse import urlparse

from aiohttp import ClientSession, ClientTimeout, WSMsgType, web
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature

from isolation import MAX_LINE, MAX_OUTPUT, check_workspace_size, launch, reset_workspace, self_test, stop

UPSTREAM = '59a68f672dfb92c74aeb7e61535d776fb36e172d'
PROTOCOL = 'consensus-evolution/2'
log = logging.getLogger('cloud-runner')


def decode(value):
    return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))


class Runner:
    def __init__(self, origin: str, audience: str):
        parsed = urlparse(origin)
        if origin and (parsed.scheme != 'https' or parsed.path not in ('', '/') or parsed.query or parsed.fragment or parsed.username):
            raise ValueError('RSI_AUTH_ORIGIN must be an exact HTTPS origin')
        self.origin = origin.rstrip('/')
        self.audience = audience.rstrip('/')
        self.lock = asyncio.Lock()
        self.admission = asyncio.Semaphore(8)
        self.used = {}
        self.key = None
        self.key_time = 0
        self.isolated = False
        self.sockets = set()

    async def public_key(self):
        if self.key and time.monotonic() - self.key_time < 60:
            return self.key
        async with ClientSession(timeout=ClientTimeout(total=90)) as session:
            async with session.get(self.origin + '/api/evolution/runner-key', allow_redirects=False) as response:
                response.raise_for_status()
                payload = await response.content.read(4097)
                if len(payload) > 4096:
                    raise ValueError('Invalid signing key response')
                document = json.loads(payload)
        if document.get('protocol') != PROTOCOL:
            raise ValueError('Signing key protocol mismatch')
        self.key = Ed25519PublicKey.from_public_bytes(decode(document['key']))
        self.key_time = time.monotonic()
        return self.key

    async def authorize(self, token: str, request_text: str, timeout_ms: int):
        if len(token) > 4096:
            raise ValueError('Invalid execution ticket')
        payload, signature = token.split('.')
        (await self.public_key()).verify(decode(signature), payload.encode())
        claims = json.loads(decode(payload))
        now = time.time()
        if (claims.get('protocol') != PROTOCOL or claims.get('exp', 0) < now
                or claims.get('iat', now + 1) > now + 10
                or claims.get('exp', 0) - claims.get('iat', 0) > 120
                or claims.get('sha256') != hashlib.sha256(request_text.encode()).hexdigest()
                or claims.get('aud') != self.audience
                or claims.get('timeoutMs') != timeout_ms
                or not isinstance(claims.get('id'), str)):
            raise ValueError('Execution ticket is expired or does not match the request')
        self.used = {key: expiry for key, expiry in self.used.items() if expiry >= now}
        if claims['id'] in self.used:
            raise ValueError('Execution ticket has already been used')
        self.used[claims['id']] = claims['exp']
        return claims

    async def health(self, _request):
        return web.json_response({'status': 'ready' if self.isolated and self.origin else 'unconfigured',
                                  'protocol': PROTOCOL, 'upstreamCommit': UPSTREAM,
                                  'isolated': self.isolated, 'busy': self.lock.locked()})

    async def execute(self, request):
        if not self.isolated or not self.origin:
            raise web.HTTPServiceUnavailable()
        if self.admission.locked():
            raise web.HTTPTooManyRequests(headers={'Retry-After': '5'})
        # Anonymous sockets cannot occupy the execution slot. Only authenticated,
        # bounded requests enter the serial queue shared by task and meta agents.
        async with self.admission:
            socket = web.WebSocketResponse(max_msg_size=MAX_LINE, heartbeat=20, compress=False)
            await socket.prepare(request)
            self.sockets.add(socket)
            phase = 'authorization'
            responses = asyncio.Queue(maxsize=1)
            receiver = None
            try:
                async with asyncio.timeout(100):
                    initial = await socket.receive(timeout=5)
                    if initial.type != WSMsgType.TEXT or len(initial.data.encode()) > MAX_LINE:
                        raise ValueError('Invalid execution request')
                    envelope = json.loads(initial.data)
                    request_text = envelope['input']
                    if not isinstance(request_text, str) or len(request_text.encode()) > MAX_LINE:
                        raise ValueError('Invalid worker input')
                    seconds = envelope.get('timeoutMs', 0) / 1000
                    if not 1 <= seconds <= 1800:
                        raise ValueError('Invalid execution deadline')
                    # aiohttp processes ping/pong frames while receiving. Keep
                    # that reader active during key lookup and the execution queue.
                    receiver = asyncio.create_task(self.receive_responses(socket, responses))
                    await self.authorize(envelope['ticket'], request_text, envelope['timeoutMs'])
                    worker_input = json.loads(request_text)
                    if worker_input.get('mode') not in ('task', 'meta'):
                        raise ValueError('Invalid execution mode')
                phase = 'queue'
                async with asyncio.timeout(seconds):
                    async with self.lock:
                        if receiver.done():
                            receiver.result()
                        if not socket.closed:
                            phase = 'execution'
                            log.info('Starting isolated %s execution', worker_input['mode'])
                            await self.run(socket, request_text, math.ceil(seconds), responses, receiver)
                            log.info('Completed isolated %s execution', worker_input['mode'])
            except (TimeoutError, ValueError, KeyError, TypeError, InvalidSignature) as error:
                log.warning('Cloud execution rejected during %s (%s): %s', phase, type(error).__name__, str(error)[:200])
                await socket.close(code=1008, message=b'Execution request rejected')
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception('Cloud execution failed')
                await socket.close(code=1011, message=b'Cloud execution interrupted')
            finally:
                if receiver is not None:
                    receiver.cancel()
                    await asyncio.gather(receiver, return_exceptions=True)
                self.sockets.discard(socket)
                await socket.close()
        return socket

    async def receive_responses(self, socket, responses):
        async for message in socket:
            if message.type != WSMsgType.TEXT or len(message.data.encode()) > MAX_LINE:
                raise ValueError('Invalid host response')
            packet = json.loads(message.data)
            if packet.get('jsonrpc') != '2.0' or 'id' not in packet or 'method' in packet:
                raise ValueError('Host response protocol mismatch')
            await responses.put(message.data)
        raise ConnectionError('Research server disconnected')

    async def run(self, socket, request_text, seconds, responses, receiver):
        reset_workspace()
        process = await launch(seconds)
        errors = bytearray()

        async def from_worker():
            total = 0
            async for line in process.stdout:
                total += len(line)
                if len(line) > MAX_LINE or total > MAX_OUTPUT:
                    raise ValueError('Worker output exceeded its limit')
                # Binary frames carry untrusted candidate output. Only this
                # process can send the text-frame completion acknowledgement.
                await socket.send_bytes(line)
            await process.wait()
            if process.returncode != 0:
                raise RuntimeError('Isolated worker exited unsuccessfully: ' + errors.decode(errors='replace')[-2000:])

        async def from_host():
            while True:
                message = await responses.get()
                process.stdin.write((message.rstrip('\n') + '\n').encode())
                await process.stdin.drain()

        async def monitor():
            while True:
                await asyncio.to_thread(check_workspace_size)
                await asyncio.sleep(1)

        async def stderr():
            while chunk := await process.stderr.read(4096):
                errors.extend(chunk)
                del errors[:-8000]

        tasks = []
        try:
            process.stdin.write((request_text + '\n').encode())
            await process.stdin.drain()
            tasks = [asyncio.create_task(action()) for action in (from_worker, from_host, monitor, stderr)]
            async with asyncio.timeout(seconds + 5):
                done, _pending = await asyncio.wait([*tasks[:3], receiver], return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
        finally:
            await stop(process)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            reset_workspace()
        await socket.send_json({'type': 'completed', 'protocol': PROTOCOL})
        await socket.close(code=1000)

    async def startup(self, _app):
        result = await self_test()
        self.isolated = True
        log.info('Isolation self-test passed: %s', json.dumps(result))

    async def shutdown(self, _app):
        await asyncio.gather(*(socket.close(code=1001) for socket in list(self.sockets)))


RUNNER = web.AppKey('runner', Runner)


def create_app(origin=None, audience=None):
    runner = Runner(origin if origin is not None else os.environ.get('RSI_AUTH_ORIGIN', ''),
                    audience if audience is not None else os.environ.get('RENDER_EXTERNAL_URL', ''))
    app = web.Application(client_max_size=MAX_LINE)
    app[RUNNER] = runner
    app.router.add_get('/health', runner.health)
    app.router.add_get('/execute', runner.execute)
    app.on_startup.append(runner.startup)
    app.on_shutdown.append(runner.shutdown)
    return app


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    web.run_app(create_app(), host='0.0.0.0', port=int(os.environ.get('PORT', '10000')), access_log=None)
