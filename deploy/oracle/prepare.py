"""在专用 Oracle Linux 主机准备资源。镜像解析为 digest，凭据只写入本机 runtime。"""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import secrets
import subprocess
import tomllib

parser = argparse.ArgumentParser()
parser.add_argument("--ip", required=True, help="Oracle 保留的公网 IPv4 地址")
args = parser.parse_args()
address = ipaddress.ip_address(args.ip)
if address.version != 4 or not address.is_global:
    parser.error("需要固定公网 IPv4 地址")
base = Path(__file__).resolve().parent
runtime = base / "runtime"
if runtime.exists():
    parser.error("runtime 已存在；请使用现有凭据与证书，升级时单独审查镜像变更")
images = {
    "CADDY_IMAGE": "caddy:2.10",
    "SEARXNG_IMAGE": "ghcr.io/searxng/searxng:latest",
    "OPENSANDBOX_SERVER_IMAGE": "opensandbox/server:release-1.3.0",
    "EXECD_IMAGE": "opensandbox/execd:release-1.3.0",
    "EGRESS_IMAGE": "opensandbox/egress:release-1.3.0",
    "OPENSANDBOX_IMAGE": "ghcr.io/opensandbox-group/opensandbox/code-interpreter:v1.2.0",
}
resolved = {}
for key, reference in images.items():
    subprocess.run(["docker", "pull", reference], check=True)
    info = json.loads(subprocess.check_output(["docker", "image", "inspect", reference]))[0]
    resolved[key] = info["RepoDigests"][0]
    if info["Architecture"] not in ("arm64", "amd64"):
        raise RuntimeError("不支持的镜像架构：" + reference)
values = {**resolved, "SERVICE_IP": str(address), **{key: secrets.token_hex(32) for key in ("SEARXNG_API_KEY", "SEARXNG_SECRET", "OPENSANDBOX_API_KEY")}}
config = f'''[server]
host = "127.0.0.1"
port = 8080
api_key = "{values['OPENSANDBOX_API_KEY']}"
max_sandbox_timeout_seconds = 300
[runtime]
type = "docker"
execd_image = "{resolved['EXECD_IMAGE']}"
[proxy]
resolve_internal = true
[docker]
network_mode = "bridge"
publish_host = "127.0.0.1"
port_range_min = 40000
port_range_max = 40100
no_new_privileges = true
pids_limit = 256
[storage]
allowed_host_paths = []
[egress]
image = "{resolved['EGRESS_IMAGE']}"
mode = "dns+nft"
[renew_intent]
enabled = false
'''
tomllib.loads(config)
os.umask(0o077)
runtime.mkdir(mode=0o700)
(runtime / "resources.env").write_text("".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8")
(runtime / "sandbox.toml").write_text(config, encoding="utf-8")
(runtime / "images.json").write_text(json.dumps({key: {"source": images[key], "digest": value} for key, value in resolved.items()}, indent=2), encoding="utf-8")
print("配置已保存至 deploy/oracle/runtime；请按部署文档启动服务并传递公开 CA 证书。")
