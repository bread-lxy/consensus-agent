# 云端部署

生产服务使用 Docker Compose 运行在一台具备持久磁盘的 Linux 云主机上。模型 API Key 由用户在网页中填写，服务端使用 `MODEL_SECRET` 加密保存。GitHub Pages 只提供网页静态资源，研究 API 仍然运行在云主机上。

## 准备主机

主机需要安装 Docker 和 Docker Compose，开放 TCP 80、443 以及受限的 SSH 管理端口。将仓库放在 `/opt/consensus-agent`，复制配置文件并设置随机密钥：

```bash
sudo mkdir -p /opt/consensus-agent
sudo git clone https://github.com/bread-lxy/consensus-agent.git /opt/consensus-agent
cd /opt/consensus-agent
sudo cp .env.example .env
sudoedit .env
```

`.env` 至少包含：

```dotenv
POSTGRES_PASSWORD=随机长密码
MCP_SECRET=随机长字符串
MODEL_SECRET=随机长字符串
WEB_ORIGIN=https://你的Pages地址
WEB_ORIGINS=https://你的Pages地址
COOKIE_SECURE=true
```

## 启动服务

```bash
docker compose --env-file .env -f docker-compose.prod.yml up -d --build
curl http://127.0.0.1:4311/api/health
```

生产 compose 会启动 PostgreSQL 和 Agent，并将数据库、来源原文和运行数据保存到 Docker volume。不要把 `.env` 提交到 Git，也不要把数据库端口暴露到公网。

## HTTPS 与 Pages

将域名解析到主机公网 IP，在 `.env` 设置：

```dotenv
CADDY_DOMAIN=agent.example.com
```

然后启动公开入口：

```bash
docker compose --env-file .env -f docker-compose.prod.yml --profile public up -d --build
```

Caddy 会为域名申请和续期 HTTPS 证书。构建 Pages 时设置：

```dotenv
VITE_API_ORIGIN=https://agent.example.com
```

仓库中的 `deploy-pages` workflow 会在 `main` 更新后构建并发布 Pages。首次启用前，在仓库 Settings → Secrets and variables → Actions → Variables 中设置 `VITE_API_ORIGIN=https://agent.example.com`，并在 Settings → Pages 中选择 GitHub Actions。手动发布时运行 `pnpm build:pages` 并上传 `apps/web/output/pages`。

## 运维要求

定期执行数据库和 `/data` 目录备份。更新镜像前先执行 `pnpm ops doctor` 或访问 `/api/health` 检查数据库、运行时和存储状态。恢复操作应写入独立数据库，完成记录核对后再切换服务。
