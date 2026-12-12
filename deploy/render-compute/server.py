"""Authenticated, single-job Python service for Render Free (512 MB)."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hmac
import os
import re
import stat
import time
from aiohttp import web
import isolation

PROTOCOL = 'consensus-python/1'
MAX_INPUT = 128 * 1024 * 1024  # Existing text and original-file budgets are independent.
MAX_FILE = 64 * 1024 * 1024
MAX_OUTPUT = 4 * 1024 * 1024
JOB_ID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
INPUT_NAME = re.compile(r'^(manifest\.json|m[1-9][0-9]*\.(txt|original))$')
OUTPUT_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,70}\.(txt|csv|json|md|png)$')


@dataclass
class Job:
    id: str
    leased: bool = False
    expires: float = field(default_factory=lambda: time.time() + 300)
    deadline: float = field(default_factory=lambda: time.time() + 300)
    phase: str = 'preparing'
    bytes: int = 0
    operation: asyncio.Task | None = None
    timer: asyncio.Task | None = None


class Manager:
    def __init__(self):
        self.job: Job | None = None
        self.retired: dict[str, float] = {}
        self.removal = asyncio.Lock()

    def retire(self, id):
        now = time.monotonic()
        self.retired = {key: until for key, until in self.retired.items() if until > now}
        # A delayed PUT cannot recreate a job cancelled before its response arrived.
        if len(self.retired) >= 4096 and id not in self.retired:
            raise web.HTTPServiceUnavailable()
        self.retired[id] = now + 420

    def get(self, id):
        if not self.job or self.job.id != id:
            raise web.HTTPNotFound()
        if self.job.phase == 'closing':
            raise web.HTTPConflict()
        return self.job

    async def expire(self, job):
        while True:
            await asyncio.sleep(max(0, job.expires - time.time()))
            if time.time() >= job.expires:
                await self.remove(job.id)
                return

    async def remove(self, id):
        async with self.removal:
            self.retire(id)
            job = self.job
            if not job or job.id != id:
                return
            job.phase = 'closing'
            if job.operation and job.operation is not asyncio.current_task():
                # 同时收到断线与 DELETE 时，不重复打断进程清理的 finally。
                if not job.operation.cancelling():
                    job.operation.cancel()
                await asyncio.gather(job.operation, return_exceptions=True)
            if job.timer and job.timer is not asyncio.current_task():
                job.timer.cancel()
                await asyncio.gather(job.timer, return_exceptions=True)
            # A failed handler cleanup must not release capacity while Python is alive.
            await isolation.stop_active()
            isolation.reset_workspace()
            self.job = None


def create_app(key: str):
    if not 32 <= len(key) <= 256 or not key.isascii() or any(char.isspace() for char in key):
        raise RuntimeError('RENDER_COMPUTE_API_KEY must be 32-256 non-space ASCII characters')
    manager = Manager()
    cleanup_tasks = set()

    # Cleanup is tracked independently so a second client disconnect cannot cancel it.
    def start_removal(id):
        task = asyncio.create_task(manager.remove(id))
        cleanup_tasks.add(task)
        task.add_done_callback(cleanup_tasks.discard)
        return task

    async def remove(id):
        task = start_removal(id)
        await asyncio.shield(task)

    @web.middleware
    async def authenticate(request, handler):
        if request.path != '/health':
            provided = request.headers.get('Authorization', '').encode('utf-8')
            if not hmac.compare_digest(provided, ('Bearer ' + key).encode()):
                raise web.HTTPUnauthorized()
            if not JOB_ID.fullmatch(request.match_info.get('id', '')):
                raise web.HTTPBadRequest()
        try:
            return await handler(request)
        except (asyncio.CancelledError, ConnectionError):
            id = request.match_info.get('id')
            if id and JOB_ID.fullmatch(id):
                # Do not await here: DELETE may already be waiting for this handler.
                start_removal(id)
            raise
        except web.HTTPException:
            raise
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest() from None

    app = web.Application(client_max_size=MAX_FILE, middlewares=[authenticate])

    async def startup(_app):
        # Failing this test prevents the service from accepting any code.
        await isolation.self_test()

    async def shutdown(_app):
        if manager.job:
            await remove(manager.job.id)
        await asyncio.gather(*cleanup_tasks, return_exceptions=True)

    async def health(_request):
        return web.json_response({'ok': True, 'protocol': PROTOCOL, 'isolation': 'nsjail',
                                  'memoryMB': 512, 'pythonAddressSpaceMiB': 384,
                                  'leaseSeconds': 30,
                                  'commit': os.environ.get('CONSENSUS_COMPUTE_RELEASE') or os.environ.get('RENDER_GIT_COMMIT', '')})

    async def create(request):
        id = request.match_info['id']
        lease = request.headers.get('X-Compute-Lease')
        if lease not in (None, 'renewable'):
            raise web.HTTPBadRequest()
        if id in manager.retired and manager.retired[id] > time.monotonic():
            raise web.HTTPGone()
        if manager.job:
            raise web.HTTPTooManyRequests()
        if len(manager.retired) >= 4096:
            manager.retired = {key: until for key, until in manager.retired.items() if until > time.monotonic()}
            if len(manager.retired) >= 4096:
                raise web.HTTPServiceUnavailable()
        isolation.reset_workspace()
        job = manager.job = Job(id, leased=lease == 'renewable')
        if job.leased:
            job.expires = time.time() + 30
        job.timer = asyncio.create_task(manager.expire(job))
        return web.json_response({'protocol': PROTOCOL,
            **({'leaseSeconds': 30} if job.leased else {}),
            'expiresAt': datetime.fromtimestamp(job.expires, timezone.utc).isoformat().replace('+00:00', 'Z')}, status=201)

    async def renew(request):
        job = manager.get(request.match_info['id'])
        if not job.leased:
            raise web.HTTPConflict()
        if time.time() >= job.expires:
            await remove(job.id)
            raise web.HTTPGone()
        # 续期不超过原有 300 秒绝对上限，迟到的请求不能恢复已清理的任务。
        job.expires = min(job.deadline, time.time() + 30)
        return web.Response(status=204)

    async def upload(request):
        job = manager.get(request.match_info['id'])
        name = request.match_info['name']
        if not INPUT_NAME.fullmatch(name):
            raise web.HTTPBadRequest()
        if job.phase != 'preparing' or job.operation:
            raise web.HTTPConflict()
        path = isolation.ROOT / 'work/input' / name
        job.operation = asyncio.current_task()
        size = 0
        try:
            async with asyncio.timeout(30):
                # Exclusive creation prevents retry or concurrent requests replacing input.
                with path.open('xb') as stream:
                    async for chunk in request.content.iter_chunked(64 * 1024):
                        size += len(chunk)
                        if size > MAX_FILE or job.bytes + size > MAX_INPUT:
                            raise web.HTTPRequestEntityTooLarge(max_size=MAX_FILE, actual_size=size)
                        stream.write(chunk)
            job.bytes += size
            return web.Response(status=204)
        except FileExistsError:
            raise web.HTTPConflict() from None
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        finally:
            job.operation = None

    async def run(request):
        job = manager.get(request.match_info['id'])
        if job.phase != 'preparing' or job.operation:
            raise web.HTTPConflict()
        job.phase = 'running'
        job.operation = asyncio.current_task()
        try:
            async with asyncio.timeout(30):
                payload = await request.json()
            if not isinstance(payload, dict) or set(payload) != {'code'} or not isinstance(payload['code'], str) or not 1 <= len(payload['code']) <= 30_000:
                raise web.HTTPBadRequest()
            result = await isolation.execute(payload['code'])
            job.phase = 'finished'
            return web.json_response(result)
        finally:
            job.operation = None
            if job.phase == 'running':
                # A dropped backend connection stops NsJail in execute's finally block.
                job.phase = 'finished'

    async def download(request):
        job = manager.get(request.match_info['id'])
        name = request.match_info['name']
        if job.phase != 'finished':
            raise web.HTTPConflict()
        if not OUTPUT_NAME.fullmatch(name):
            raise web.HTTPBadRequest()
        try:
            # Use one descriptor for type, size and bytes; reject links and FIFOs.
            fd = os.open(isolation.ROOT / 'work/output' / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_OUTPUT:
                    raise web.HTTPUnprocessableEntity()
                data = stream.read(MAX_OUTPUT + 1)
                if len(data) != info.st_size or len(data) > MAX_OUTPUT:
                    raise web.HTTPUnprocessableEntity()
        except FileNotFoundError:
            raise web.HTTPNotFound() from None
        except OSError:
            raise web.HTTPUnprocessableEntity() from None
        return web.Response(body=data, content_type='application/octet-stream')

    async def delete(request):
        await remove(request.match_info['id'])
        return web.Response(status=204)

    app.on_startup.append(startup)
    app.on_shutdown.append(shutdown)
    app.router.add_get('/health', health)
    app.router.add_put('/v1/jobs/{id}', create)
    app.router.add_post('/v1/jobs/{id}/heartbeat', renew)
    app.router.add_put('/v1/jobs/{id}/input/{name}', upload)
    app.router.add_post('/v1/jobs/{id}/run', run)
    app.router.add_get('/v1/jobs/{id}/files/{name}', download)
    app.router.add_delete('/v1/jobs/{id}', delete)
    return app


if __name__ == '__main__':
    web.run_app(create_app(os.environ.get('RENDER_COMPUTE_API_KEY', '')),
                host='0.0.0.0', port=int(os.environ.get('PORT', '10000')),
                handler_cancellation=True, access_log=None, shutdown_timeout=15)
