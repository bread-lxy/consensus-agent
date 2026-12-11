# 模型配置接口与存储

## 模型服务接口

`ModelService` 为服务端 TypeScript 模块，不包含 HTTP 路由或登录系统。正式组装使用 `openModelService()`；测试可以向构造函数注入受控网络实现。

| 方法 | 参数 | 返回 |
|---|---|---|
| `listPresets()` | 无 | 供应商、地区、内置目录及能力 |
| `listConnections(ownerId)` | 已认证用户 ID | 当前用户连接，含 `keyConfigured` |
| `discoverModels(ownerId, input, connectionId?)` | 协议／预设、地址、Key；编辑时可指定已有连接 | 模型列表及提供商返回的容量 |
| `testConnection(ownerId, draft, connectionId?)` | 完整连接草稿 | 流式输出及工具往返结果 |
| `saveConnection(ownerId, draft, options?)` | 完整连接草稿；编辑时必须给出 ID 和旧 `updatedAt` | 验证通过后保存的公开配置 |
| `deleteConnection(ownerId, connectionId)` | 用户 ID、连接 ID | 删除连接，并清空指向该连接的默认选择 |
| `setDefaultConnection(ownerId, connectionId \| null)` | 用户 ID、连接 ID 或空值 | 设置／清空默认选择 |
| `getDefaultConnection(ownerId)` | 用户 ID | 默认连接 ID 或空值 |
| `resolveSelection(ownerId, selection)` | `{mode:"auto"}` 或 `{mode:"explicit",connectionId}` | 含解密凭据的服务端专用对象 |

`testConnection`、`saveConnection` 发送真实的短工具往返请求；每次保存需要验证。首次使用平台体验也会验证，结果在当前服务实例中复用，价格在每次解析 Auto 时重新查询。

### 内置连接

```ts
const connection = await service.saveConnection(ownerId, {
  source: "builtin",
  providerId: "anthropic",
  regionId: "global",
  name: "我的 Claude",
  modelId: "claude-sonnet-4-6",
  apiKey: userProvidedKey,
});
await service.setDefaultConnection(ownerId, connection.id);
```

| `providerId` | `regionId` |
|---|---|
| `openai` | `global` |
| `anthropic` | `global` |
| `moonshotai` | `cn` / `global` |
| `qwen` | `cn` / `sg` / `us` |
| `deepseek` | `global` |
| `openrouter` | `global` |

内置连接使用固定的官方地址。Pi 1.8.0 没有百炼按量计费目录，因此 Qwen 可以读取官方模型目录或手动填写模型 ID；缺失的容量仍须明确填写。

### 自定义连接

```ts
const connection = await service.saveConnection(ownerId, {
  source: "custom",
  name: "我的兼容模型",
  api: "openai-completions",
  baseUrl: "https://模型服务域名/v1",
  modelId: "服务商模型ID",
  apiKey: userProvidedKey,
  fullUrl: false,
  profile: {
    contextWindow: 128000, // 示例，必须按实际服务填写
    maxTokens: 4096,
    reasoning: false,
    input: ["text"],
    compat: { maxTokensField: "max_tokens" },
  },
});

const updated = await service.saveConnection(ownerId, {
  ...editedDraft,
  apiKey: undefined, // 省略表示保留原 Key
}, {
  connectionId: connection.id,
  expectedUpdatedAt: connection.updatedAt,
});
```

| 字段／行为 | 规则 |
|---|---|
| `api` | `openai-completions` / `anthropic-messages` |
| `baseUrl` | 公网 HTTPS；使用标准 URL 解析 |
| `fullUrl: false` | OpenAI 追加 `/chat/completions`；Anthropic 使用 `/v1/messages`，避免重复 `/v1` |
| `fullUrl: true` | 推理请求使用填写的完整地址；不猜测模型目录地址 |
| `profile.contextWindow` / `maxTokens` | 未知时必须填写，最大输出不能超过上下文长度 |
| `profile.reasoning` / `input` | 自定义默认 `false` / `["text"]` |
| `profile.compat` | 可设置输出字段、developer role、store、reasoning effort、流式 usage 支持 |
| `profile.pricing` | 服务端输出；未知为 `null`，不显示为免费 |
| `apiKey: ""` | 拒绝；省略才表示保留 |
| 保存失败 | 保留旧配置；不替换已验证 Key |
| `updatedAt` | 原样传回，保留数据库微秒精度 |

## 数据库

迁移文件：`migrations/001_models.sql`。使用 `pg` 参数化查询；事务中的操作使用同一连接。

| 表 | 字段 |
|---|---|
| `model_connections` | `id uuid PK`、`owner_id uuid`、`source text`、`name text`、`provider_id text`、`model_id text`、`api text`、`base_url text`、`full_url boolean`、`profile jsonb`、`encrypted_key jsonb`、`enabled boolean`、`verified_at/created_at/updated_at timestamptz` |
| `model_preferences` | `owner_id uuid PK`、`default_connection_id uuid nullable`、`updated_at timestamptz` |
| `trial_requests` | `id uuid PK`、`owner_id uuid`、`requested_at timestamptz` |

| 一致性要求 | 实现 |
|---|---|
| 用户隔离 | 每次读写限定 `owner_id`；默认连接使用用户与连接 ID 的联合外键 |
| 编辑冲突 | `UPDATE ... WHERE updated_at = expectedUpdatedAt`；事务内再次检查 |
| 默认选择与删除 | 同一用户的修改使用事务级 advisory lock |
| 免费额度 | 全局事务级锁；检查 UTC 当日及最近 60 秒计数后写入一条请求记录 |
| 失败请求 | 已获准发送的请求仍计数 |
| 重启 | 配置、默认选择和额度记录保留；会话与验证缓存不保留 |
| 数据库故障 | 返回 `MODEL_DATABASE_ERROR`，不使用内存计数代替额度检查 |

## 密钥

| 配置 | 实现 |
|---|---|
| 算法 | Node.js `aes-256-gcm` |
| 主密钥 | `MODEL_ENCRYPTION_KEY`，Base64 解码后严格为 32 字节 |
| 每条密文 | `{version:1, iv, ciphertext, tag}`；字段使用 Base64 |
| IV / tag | 随机 12 字节 / 16 字节 |
| 用户绑定 | `JSON.stringify(["model-key", ownerId, connectionId])` 作为附加认证数据 |
| 查询返回 | 只有 `keyConfigured`；无明文和密文 |
| Pi 运行 | 解密后调用独立实例的 `setRuntimeApiKey()` |
| 错误处理 | HTTP 错误返回固定信息；SSE 错误过滤当前连接的 Key |

## Pi 配置

实现位置：`src/agent.ts`、`src/models/runtime.ts`。提示词与研究背景的拼装见 [系统提示词说明](system-prompt.md)。

| 组件 | 配置项 |
|---|---|
| `ModelRuntime.create` | `credentials: new InMemoryCredentialStore()`、`modelsPath: null`、`allowModelNetwork: false`、`refreshOnCreate: false` |
| `DefaultResourceLoader` | 项目 `SYSTEM.md` + 可选 `researchContext`；关闭自动发现，仅通过 `extensionFactories` 加载计算结果元数据扩展（连接验证不加载） |
| `SessionManager` | `SessionManager.inMemory(projectRoot)` |
| `createAgentSession` | 显式 `model/modelRuntime/resourceLoader/sessionManager/settingsManager`；研究工具通过 `customTools` 注册，`tools` 使用对应名称白名单 |

```ts
SettingsManager.inMemory({
  defaultProvider: model.provider,
  defaultModel: model.id,
  defaultThinkingLevel: "medium",
  transport: "sse",
  httpIdleTimeoutMs: 300000,
  cacheWarming: "off",
  compaction: {
    enabled: true,
    reserveTokens: Math.min(16384, Math.floor(model.contextWindow / 4)),
    keepRecentTokens: Math.min(20000, Math.floor(model.contextWindow / 4)),
  },
  retry: {
    enabled: true,
    maxRetries: 2,
    baseDelayMs: 2000,
    maxAgentDelayMs: 60000,
    provider: { timeoutMs: 300000, maxRetries: 0, maxRetryDelayMs: 60000 },
  },
  enableAnalytics: false,
  enableSkillCommands: false,
});
```

连接验证会话关闭自动重试，最多发送两次模型请求，最长运行 60 秒，仅启用 `connection_probe`。模型必须读取工具返回的随机值并继续输出，才通过验证。

普通会话的研究工具不改变模型重试设置。工具配置和请求范围见 [研究工具说明](research-tools.md)；研究服务请求与模型请求分别管理，搜索和计算不占用模型服务的请求计数，但相关供应商可能另行计费。

## 请求保护与平台体验

| 请求配置 | 值 |
|---|---|
| 传输 | 官方 Pi 协议适配器 + 请求级 `fetch` 注入 |
| TLS / DNS | HTTPS；检查全部 DNS 地址；连接已检查的 IP，保留原域名的 TLS 校验 |
| 重定向 | 拒绝 |
| 响应大小 | 16 MiB |
| 请求超时 | 300000 毫秒 |
| 完整地址 | 仅在推理入口改写；限制同一 origin |
| 平台模型 | 固定 `TRIAL_MODEL`，目录价格必须全部为零且支持工具 |
| 平台请求体 | `plugins: []`、`provider.allow_fallbacks: false`、`provider.max_price: {prompt:0,completion:0,request:0}` |
| 平台请求计数 | 验证、正常推理、失败、重试和压缩均在发送前检查并记录 |
| 个人模型 | 不占用平台额度 |

参考：[Pi SDK v1.8.0](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent)、[OpenRouter 价格与路由限制](https://openrouter.ai/docs/guides/routing/provider-selection)。
