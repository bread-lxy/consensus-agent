"""Bounded deployment capability probe; accepts no executable user input."""
import ctypes
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer


def check(command):
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=5)
        return {"available": result.returncode == 0, "detail": result.stderr[:400]}
    except Exception as error:
        return {"available": False, "detail": str(error)[:400]}


SECCOMP_PROBE = """
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
class Filter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_ushort), ('jt', ctypes.c_ubyte),
                ('jf', ctypes.c_ubyte), ('k', ctypes.c_uint)]
class Program(ctypes.Structure):
    _fields_ = [('length', ctypes.c_ushort), ('filter', ctypes.POINTER(Filter))]
instructions = (Filter * 1)(Filter(6, 0, 0, 0x7fff0000))
program = Program(1, instructions)
assert libc.prctl(38, 1, 0, 0, 0) == 0, ctypes.get_errno()
assert libc.prctl(22, 2, ctypes.byref(program), 0, 0) == 0, ctypes.get_errno()
"""
checks = {
    "userNamespaces": check(["unshare", "--user", "--map-root-user", "/bin/true"]),
    "containerNamespaces": check([
        "unshare", "--user", "--map-root-user", "--net", "--pid", "--mount",
        "--ipc", "--uts", "--fork", "/bin/true",
    ]),
    "privilegedNamespaces": check([
        "unshare", "--net", "--pid", "--mount", "--ipc", "--uts", "--fork", "/bin/true",
    ]),
    "unprivilegedNamespaces": check([
        "setpriv", "--reuid=65532", "--regid=65532", "--clear-groups",
        "unshare", "--user", "--map-root-user", "--net", "--pid", "--mount",
        "--ipc", "--uts", "--fork", "/bin/true",
    ]),
    "namespacesWithoutMountChanges": check([
        "setpriv", "--reuid=65532", "--regid=65532", "--clear-groups",
        "unshare", "--user", "--map-root-user", "--net", "--pid",
        "--ipc", "--uts", "--fork", "python", "-c",
        "import os,tempfile; p=tempfile.mkdtemp(); os.chroot(p); os.chdir('/'); assert os.getpid() == 1",
    ]),
    "mountNamespaceWithoutPropagation": check([
        "setpriv", "--reuid=65532", "--regid=65532", "--clear-groups",
        "unshare", "--user", "--map-root-user", "--net", "--pid", "--mount",
        "--propagation", "unchanged", "--ipc", "--uts", "--fork", "/bin/true",
    ]),
    "chroot": check([
        "python", "-c",
        "import os,tempfile; p=tempfile.mkdtemp(); os.chroot(p); os.chdir('/'); print(os.getcwd())",
    ]),
    "seccomp": check(["python", "-c", SECCOMP_PROBE]),
}
libc = ctypes.CDLL(None, use_errno=True)
checks["landlockAbi"] = libc.syscall(444, 0, 0, 1)
checks["uid"] = os.getuid()
print(json.dumps(checks), flush=True)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(checks if self.path == "/capabilities" else {"status": "ok"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


HTTPServer(("0.0.0.0", int(os.environ.get("PORT", "10000"))), Handler).serve_forever()
