import { DefaultAdapterFactory, SandboxApiException, type ConnectionConfig } from "@alibaba-group/opensandbox";
import { abortable, ResourceCleanupError } from "./errors.js";

/** 只包装公开的 fetch 入口；地址、认证、文件协议仍由官方 SDK 处理。 */
function cancellableConfig(config: ConnectionConfig, signal: AbortSignal): ConnectionConfig {
  const withSignal = (send: typeof fetch): typeof fetch => (input, init) => {
    signal.throwIfAborted();
    const incoming = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return send(input, { ...init, signal: incoming ? AbortSignal.any([incoming, signal]) : signal });
  };
  const transports = { fetch: withSignal(config.fetch), sseFetch: withSignal(config.sseFetch), uploadFetch: withSignal(config.uploadFetch) };
  return new Proxy(config, {
    get(target, key) {
      if (key === "fetch" || key === "sseFetch" || key === "uploadFetch") return transports[key];
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** 每次计算单独创建，清理请求不使用已经取消的工作信号。 */
export class SandboxLifecycle extends DefaultAdapterFactory {
  private cleanupSignal?: AbortSignal;
  private deletion?: Promise<void>;
  private removeKnown?: () => Promise<void>;
  private creationUncertain = false;

  constructor(private readonly workSignal: AbortSignal, private readonly cleanupTimeoutMs = 20_000,
    private readonly created?: (id: string) => Promise<void>) { super(); }

  get hasKnownSandbox(): boolean { return this.removeKnown !== undefined; }

  cleanupDeadline(): AbortSignal {
    return this.cleanupSignal ??= AbortSignal.timeout(this.cleanupTimeoutMs);
  }

  override createExecdStack(options: Parameters<DefaultAdapterFactory["createExecdStack"]>[0]) {
    return super.createExecdStack({ ...options, connectionConfig: cancellableConfig(options.connectionConfig, this.workSignal) });
  }

  override createLifecycleStack(options: Parameters<DefaultAdapterFactory["createLifecycleStack"]>[0]) {
    const stack = super.createLifecycleStack(options);
    const remove = (id: string): Promise<void> => this.deletion ??= (async () => {
      const cleanup = this.cleanupDeadline();
      for (let attempt = 0; attempt < 2; attempt++) {
        cleanup.throwIfAborted();
        try { await abortable(stack.sandboxes.deleteSandbox(id, cleanup), cleanup); return; }
        catch (error) {
          if (error instanceof SandboxApiException && error.statusCode === 404) return;
          if (cleanup.aborted || attempt === 1) throw error;
        }
      }
    })();
    const create: typeof stack.sandboxes.createSandbox = async (request, signal) => {
      try {
        const created = await stack.sandboxes.createSandbox(request, signal);
        this.removeKnown = () => remove(created.id);
        await this.created?.(created.id);
        return created;
      } catch (error) {
        // 取消、连接中断或服务端错误都可能发生在分配实例之后；没有 ID 时无法确认释放状态。
        if (!this.removeKnown && (signal?.aborted || !(error instanceof SandboxApiException) || (error.statusCode ?? 500) >= 500)) this.creationUncertain = true;
        throw error;
      }
    };
    return { ...stack, sandboxes: new Proxy(stack.sandboxes, {
      get(target, key) {
        if (key === "createSandbox") return create;
        if (key === "deleteSandbox") return remove;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) };
  }

  async remove(): Promise<void> {
    await this.removeKnown?.();
    if (this.creationUncertain) {
      throw new ResourceCleanupError("SANDBOX_CLEANUP_UNCONFIRMED", "创建请求未返回沙箱 ID，无法确认远端实例是否已释放；已设置 300 秒自动到期。", "请管理员检查沙箱服务中的实例状态。");
    }
  }
}
