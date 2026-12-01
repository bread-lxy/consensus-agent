"""Windows container-path compatibility and optional diagram omission.

No archive selection, mutation, inheritance, evaluation, or scoring code is replaced.
"""
import importlib
from pathlib import Path, PurePosixPath
import runpy
import shlex
import sys

source = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(source))
import docker
from docker.models.containers import Container

_original_client = docker.DockerClient


class CompatibleClient(_original_client):
    def __init__(self, *args, **kwargs):
        kwargs.setdefault('timeout', 180)
        super().__init__(*args, **kwargs)


docker.DockerClient = CompatibleClient
_paths = importlib.import_module('utils.docker_utils')


def container_aware_path(value):
    value = str(value)
    if value.startswith('/'):
        return PurePosixPath(value.replace('\\', '/'))
    return Path(value)


_paths.Path = container_aware_path
_original_exec = Container.exec_run


def compatible_exec(self, cmd, *args, **kwargs):
    if isinstance(cmd, (list, tuple)):
        cmd = [item.replace('\\', '/') if isinstance(item, str) and item.startswith('/')
               else item for item in cmd]
        if len(cmd) == 3 and cmd[:2] == ['bash', '-lc'] and cmd[2].startswith("find '/"):
            words = shlex.split(cmd[2])
            words[1] = words[1].replace('\\', '/')
            cmd[2] = shlex.join(words)
    return _original_exec(self, cmd, *args, **kwargs)


Container.exec_run = compatible_exec
_visualization = importlib.import_module('analysis.visualize_archive')


def omitted_diagram(*args, **kwargs):
    print('Graphviz archive diagram omitted: optional pygraphviz is not installed.')


_visualization.visualize_archive_single = omitted_diagram
_visualization.visualize_archive_together = omitted_diagram
sys.argv = [str(source / 'generate_loop.py'), *sys.argv[2:]]
runpy.run_path(sys.argv[0], run_name='__main__')
