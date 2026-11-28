# 中文研究工作台

视觉：白色工作面、细分隔线、深墨绿色操作强调，使用列表和分栏。
内容：研究任务、研究过程、证据原文、共识、洞察、报告、RSI 核查记录与研究方法评估。
交互：短暂状态反馈；尊重 prefers-reduced-motion，辅助文字至少 12 像素。

## 数据与状态

所有业务数据来自同源 /api。React Query 负责保存请求结果、刷新数据和显示错误；密码不会写入浏览器存储。会话过期时清除研究缓存并返回登录页面。

EventSource 接收服务端持续推送的研究事件，浏览器断线后自动重新连接。事件只驱动界面更新，完整研究记录与聊天消息仍从各自的持久化接口读取。相同事件编号不会重复拼接流式文字；完成的助手消息替换临时文字。

报告引用使用 [evidence:UUID]。remarkEvidence 在 Markdown 的语法树中转换普通文本引用，保留代码块和行内代码的原样内容。语法树是解析器得到的文档结构，因此无需自行解析整套 Markdown。点击引用后，证据抽屉另外请求完整原文；列表摘录不会当作全文展示。报告图片会转换为说明文字与查看链接，不自动请求图片地址。

策略评测从实际运行记录读取配对数、任务状态和成绩。发起操作明确提示会创建 24 对任务。启用按钮只在服务端返回 eligible=true 时开放，服务端仍会在提交时重新检查条件；被拒绝的原因会保留在页面中。

## 本地命令

- 开发：pnpm --filter @consensus/web dev。端口 4310，/api 代理至 localhost:4311。
- 类型检查：pnpm --filter @consensus/web typecheck。
- 组件测试：pnpm --filter @consensus/web test。
- 生产构建：pnpm --filter @consensus/web build。

## 浏览器检查

scripts/browser-check.mjs 使用真实后端的临时验证会话，只查看页面和打开表单。它不会设置初始密码或发起研究。

scripts/browser-fixture-check.mjs 在独立浏览器上下文内替换 API 响应，检查完整报告、原文引用、评价标准、策略启用拒绝与窄屏布局。测试内容不会发送到真实后端。

scripts/browser-live-check.mjs <研究UUID> 只读检查已有任务。附加 --exports 时，通过页面的实际导出按钮检查 Markdown、JSON、CSV 和 PDF。可以用 WEB_CHECK_ORIGIN 切换开发或生产地址，WEB_CHECK_SESSION 指定临时会话文件，WEB_CHECK_CHROME 指定 Chrome 可执行文件。

运行浏览器检查前，将 TEMP 和 TMP 指向 D:/AgentData/consensus-agent/runtime。截图和检查记录保存在 output/playwright/，已在当前目录的 .gitignore 中排除。临时会话文件由本地验证流程生成，脚本不输出会话内容。

## 验证范围

组件测试覆盖引用定位、代码内容保留、原文加载失败、创建失败后保留输入、初始密码确认、流式事件去重、截止时间转换，以及策略启用的服务端条件。页面中的研究与策略操作使用真实 API；测试样本仅在测试文件与隔离浏览器中使用。
