# GitHub Pages 与远程研究服务

GitHub Pages 只托管 React 静态网页。Node.js、PostgreSQL、来源文件和模型 API 调用运行在独立的常驻后端；Pages 不包含数据库、API Key 或研究报告。后端推荐部署到 Oracle Cloud Always Free VM，部署步骤见[云端部署](cloud-deployment.md)。

## Pages 构建

执行：

```powershell
pnpm build:pages
```

构建输出为 `apps/web/output/pages`。构建变量如下：

```dotenv
VITE_DEPLOYMENT=pages
VITE_BASE_PATH=/consensus-agent-web/
VITE_API_ORIGIN=https://agent.example.com
```

配置 `VITE_API_ORIGIN` 后，所有用户直接连接该 HTTPS 服务地址。没有稳定域名时可以留空，用户在连接页面手动输入服务地址；长期使用应配置域名并启用 HTTPS。

## 后端允许的网页来源

后端 `.env` 必须包含 Pages 的完整来源，不包含仓库路径：

```dotenv
WEB_ORIGINS=https://bread-lxy.github.io
WEB_ORIGIN=https://bread-lxy.github.io
COOKIE_SECURE=true
```

用户登录后，Pages 使用服务端签发的短期 Bearer Token 调用 API。Token 只保存在当前浏览器会话，并与服务地址关联。API Key 由后端按账户使用 AES-GCM 加密保存，任何模型接口响应都不会返回密钥。

## 用户使用流程

1. 打开 Pages 地址，填写部署者提供的 HTTPS 后端地址。
2. 注册或登录工作区账号。
3. 打开右上角“模型设置”，填写 API 格式、服务地址、模型 ID 和 API Key，点击“测试并保存”。
4. 在创建研究前或对话框下方选择已验证的内置模型或自定义模型。
5. 提交研究问题，研究任务和证据由常驻后端持续执行。

## 发布核验

发布后检查：Pages 能加载入口资源；连接页面能保存 HTTPS 地址；用户注册和登录成功；模型设置不会回显 API Key；第二个账户看不到第一个账户的模型配置和研究任务；研究事件流、报告引用和导出请求都需要登录。
