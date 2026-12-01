# 研究工具配置

研究工具在账户内配置，密钥由服务端使用 AES-256-GCM 加密保存。公开接口只返回是否已配置。保存时省略 apiKey 保留原值，传入 null 清除。加密密钥必须稳定保存；更换后需要重新配置或迁移已加密的密钥。

## 搜索和网页正文

Tavily 是默认搜索入口，Exa 仅在 Agent 明确选择时调用。结果保留服务商、查询、请求编号、原始排名、日期线索和实际用量。摘要只用于发现 URL，不能直接作为报告证据。服务商日期是发布或更新时间估计，不能证明网页在截止日的实际内容。

现有安全抓取器先获取正文。正文不足或普通解析失败时，启用的 Firecrawl 使用 v2 Scrape API 读取动态网页。私网、非法地址、取消和 Docling 环境错误不会转交远端重试。Firecrawl 正文保存为独立文件，标明 rendered_html 或 provider_markdown；日期元数据保留为未核验线索。

服务使用固定官方 HTTPS 端点。请求具有 60 秒超时和 16 MiB 响应限制；密钥不跟随重定向。HTTP 429 保留等待信息，由任务调度处理，适配器不自动重试付费请求。

## SEC EDGAR

secUserAgent 需要填写真实组织名称和联系邮箱。公开 Submissions 和 Company Facts JSON API 不需要 API Key。进程内所有实例共用每秒最多四次请求的限速；多实例部署需在出口统一限流。

filings 优先核对 acceptanceDateTime 与精确截止时刻；仅有 filingDate 时按 America/New_York 日期核对，同日记录缺少公开时刻则排除并返回说明。只输入 YYYY-MM-DD 时包含该披露日期全天。必要时读取历史 submission 文件，最多请求九份记录文件。结果保留 accession、form、filed、period 及公告 URL。Agent 应继续抓取原始公告建立证据。

companyFacts 未指定 concepts 时返回指标目录，指定后返回截止日前披露的记录。精确截止查询排除缺少公开时刻的同日指标并返回说明，保留单位、期间和重述版本。不同期间与单位不会自动合并。当前 SEC JSON 加上日期过滤不构成历史文件快照，引用仍需对应原始披露。超出 JavaScript 安全整数范围的数值不能用作无损计算输入。

## Docling

账户启用 Docling 后，PDF 使用官方布局、表格和 OCR 解析器。Node 控制进程、文件、超时与取消，Python 处理文档。固定版本记录在 sources/requirements-docling.txt，没有模型训练。

Windows 安装示例：

```powershell
python -m venv D:\AgentData\consensus-agent\docling-venv
$env:PIP_CACHE_DIR = 'D:\AgentData\consensus-agent\cache\pip'
$env:TEMP = 'D:\AgentData\consensus-agent\docling-install-tmp'
$env:TMP = $env:TEMP
New-Item -ItemType Directory -Force -Path $env:TEMP
D:\AgentData\consensus-agent\docling-venv\Scripts\python.exe -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu 'torch==2.9.1+cpu' 'torchvision==0.24.1+cpu'
D:\AgentData\consensus-agent\docling-venv\Scripts\python.exe -m pip install --no-cache-dir --no-compile -r D:\Projects\consensus-agent\apps\server\src\sources\requirements-docling.txt
```

将服务的 DOCLING_PYTHON 设置为该 python.exe 绝对路径。首次使用可能下载官方模型，应在生产运行前准备。运行时的 Hugging Face、Torch、Docling 和 EasyOCR 缓存以及临时文件目录全部位于 DATA_DIR/docling/cache。RapidOCR 将自身模型保存到 D 盘 Python 虚拟环境的 rapidocr/models。安装前应为 Python 依赖和预训练解析模型预留空间；CPU 版 PyTorch 不包含 CUDA 运行库。

输出保存页码、元素引用、正文范围与表格行列。字符位置使用 JavaScript UTF-16 索引，因此中文和 emoji 不会造成定位偏移。最多解析 300 页及 50 MiB，仍受上层默认 10 MiB 下载限制。启用 Docling 时单次来源读取总时限为 180 秒；未启用时为 45 秒。模型应先完成预热。Windows 取消会终止本次解析的 Python 进程树。依赖缺失、部分解析或空正文明确报错。部署构建必须复制 docling-worker.py，容器还需安装独立 Python 环境。

## 验证说明

适配器测试使用隔离 HTTP/进程替身，检查服务协议、截止时间、密钥隔离、取消和清理。Tavily、Exa 和 Firecrawl 的真实调用需要相应账户密钥。

2026 年 12 月 1 日在本机使用上述 CPU 环境解析 [Docling Technical Report](https://arxiv.org/abs/2408.09869)。通过 Node 适配器得到 9 页、34,518 个字符、118 个定位元素，以及第 5、8、8 页的三张表，分别含 26、9、76 个单元格。页码与 UTF-16 字符范围检查通过。首次含依赖导入和模型下载耗时 313 秒，预热后耗时 129.410 秒。该结果用于验证解析集成与运行时限，不能外推为研究质量或任意文档的解析速度。

真实取消检查在 1.803 秒内返回 ABORTED，临时 PDF 已删除，无残留 Docling Python 进程。安装、解析及取消的本机记录保存在 D:\AgentData\consensus-agent\docling-verification。虚拟环境约 1.25 GB，官方模型缓存约 1.06 GB；Windows 上 Hugging Face 缓存可能保存文件副本。

## 官方接口

- [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search)
- [Exa Search](https://exa.ai/docs/reference/search)
- [Firecrawl Scrape](https://docs.firecrawl.dev/features/scrape)
- [SEC EDGAR APIs](https://www.sec.gov/search-filings/edgar-application-programming-interfaces)
- [Docling 2.60.1 官方实现](https://github.com/docling-project/docling/tree/v2.60.1)
