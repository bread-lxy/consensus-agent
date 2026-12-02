import type { ModelSelection, ResearchTask } from "@consensus/contracts";
import type { CodexConnectorBroker } from "./codex-connector/broker.js";
import type { Repository } from "./db/repository.js";
import { ModelAccessError } from "./model-errors.js";
import type { BuiltinModel, ModelRegistry } from "./model-registry.js";
import type { ProviderRuntimeOptions } from "./runtime/provider.js";
import type { TrialProvider } from "./trial-provider.js";

type Binding = NonNullable<ResearchTask["modelBinding"]>;
type ServerProvider = Omit<
  ProviderRuntimeOptions,
  "model" | "mcp" | "onEvent"
> & { models: BuiltinModel[] };
export interface AutoModelStatus {
  available: boolean;
  source: "custom" | "trial" | "none";
  providerId?: string;
  modelId?: string;
  displayName?: string;
  message: string;
  remainingRequests?: number;
  remainingTasks?: number;
  resetAt?: string;
}

/** Resolves identity once per task. Credentials are read only on the server. */
export class ModelAccess {
  constructor(
    private readonly repo: Repository,
    private readonly registry: ModelRegistry,
    readonly trial: TrialProvider,
    private readonly server?: ServerProvider,
    private readonly codex?: CodexConnectorBroker,
  ) {}

  async preferences(ownerId: string) {
    return (
      (await this.repo.getSetting<{ defaultProviderId: string | null }>(
        `model-preferences:${ownerId}`,
      )) ?? { defaultProviderId: null }
    );
  }

  async setDefault(ownerId: string, defaultProviderId: string | null) {
    if (defaultProviderId) {
      const provider = await this.registry.getProvider(
        ownerId,
        defaultProviderId,
      );
      if (!provider) throw new ModelAccessError("所选模型不属于当前账户。");
      await this.registry.assertSelectable(ownerId, {
        mode: "explicit",
        source: "custom",
        providerId: provider.id,
        modelId: provider.modelId,
      });
    }
    const preference = { defaultProviderId };
    await this.repo.setSetting(`model-preferences:${ownerId}`, preference);
    return preference;
  }

  async auto(ownerId: string): Promise<AutoModelStatus> {
    const { defaultProviderId } = await this.preferences(ownerId);
    if (defaultProviderId) {
      const provider = await this.registry.getProvider(
        ownerId,
        defaultProviderId,
      );
      if (
        provider?.enabled &&
        provider.status === "available" &&
        provider.capabilities.toolCalling
      )
        return {
          available: true,
          source: "custom",
          providerId: provider.id,
          modelId: provider.modelId,
          displayName: provider.displayName,
          message: "使用账户默认模型，费用由你配置的模型服务商账户承担。",
        };
      // A broken chosen default is actionable, never an implicit billing/provider change.
      return {
        available: false,
        source: "custom",
        providerId: defaultProviderId,
        message:
          "账户默认模型不可用，请重新测试、选择其他默认模型，或清除默认模型以使用平台体验。",
      };
    }
    return this.trial.status(ownerId);
  }

  async assertSelectable(
    ownerId: string,
    selection?: ModelSelection,
    taskId?: string,
  ) {
    if (!selection || selection.mode === "auto") {
      if (taskId) {
        const task = await this.repo.getTaskForOwner(taskId, ownerId);
        if (
          task?.modelBinding &&
          task.modelBinding.selectedBy.mode === "auto"
        ) {
          if (task.modelBinding.source === "custom")
            return this.registry.assertSelectable(ownerId, {
              mode: "explicit",
              source: "custom",
              providerId: task.modelBinding.providerId,
              modelId: task.modelBinding.modelId,
            });
          // A saved trial task may continue after the new-task allowance is exhausted.
          if (task.modelBinding.source === "trial") {
            const trial = await this.trial.status();
            if (trial.available) return;
            throw new ModelAccessError(
              trial.message,
              "TRIAL_UNAVAILABLE",
              422,
              trial.resetAt,
            );
          }
        }
      }
      const resolved = await this.auto(ownerId);
      if (!resolved.available)
        throw new ModelAccessError(
          resolved.message,
          "AUTO_UNAVAILABLE",
          422,
          resolved.resetAt,
        );
      return;
    }
    if (
      selection.source === "builtin" &&
      selection.providerId.startsWith("codex:")
    ) {
      if (!this.codex) throw new ModelAccessError("Codex 连接尚未配置。");
      await this.codex.assertSelectable(
        ownerId,
        selection.providerId,
        selection.modelId,
      );
      return;
    }
    if (selection.source === "custom")
      return this.registry.assertSelectable(ownerId, selection);
    if (selection.providerId === "platform-trial") {
      const trial = await this.trial.status(taskId ? undefined : ownerId);
      if (trial.available && trial.modelId === selection.modelId) return;
      throw new ModelAccessError(
        trial.message,
        "TRIAL_UNAVAILABLE",
        422,
        trial.resetAt,
      );
    }
    if (
      !this.server?.apiKey ||
      !this.server.models.some(
        (model) =>
          model.id === selection.modelId &&
          model.providerId === selection.providerId,
      )
    )
      throw new ModelAccessError("所选平台模型尚未配置或已停用。");
  }

  async bind(task: ResearchTask): Promise<Binding> {
    return this.repo.withLock(`model-binding:${task.id}`, async () => {
      const current = await this.repo.getTask(task.id);
      const selection = task.modelSelection ?? { mode: "auto" as const };
      if (
        current?.modelBinding &&
        JSON.stringify(current.modelBinding.selectedBy) ===
          JSON.stringify(selection)
      )
        return current.modelBinding;
      return this.bindSelection(task);
    });
  }

  private async bindSelection(task: ResearchTask): Promise<Binding> {
    if (!task.ownerId) throw new ModelAccessError("研究任务缺少账户信息。");
    const selection = task.modelSelection ?? { mode: "auto" as const };
    if (
      task.modelBinding &&
      JSON.stringify(task.modelBinding.selectedBy) === JSON.stringify(selection)
    )
      return task.modelBinding;
    let selected: {
      providerId: string;
      modelId: string;
      displayName: string;
      source: Binding["source"];
    };
    if (selection.mode === "auto") {
      // Preserve the model already recorded by releases that predate modelBinding.
      const previous =
        !task.modelBinding && task.modelProvider && task.model
          ? await this.registry.getProvider(task.ownerId, task.modelProvider)
          : null;
      const resolved =
        previous && previous.modelId === task.model
          ? {
              available: previous.enabled && previous.status === "available",
              providerId: previous.id,
              modelId: previous.modelId,
              displayName: previous.displayName,
              source: "custom" as const,
              message: "任务原有模型不可用，请明确选择一个可用模型继续。",
              resetAt: undefined,
            }
          : await this.auto(task.ownerId);
      if (
        !resolved.available ||
        !resolved.modelId ||
        !resolved.providerId ||
        resolved.source === "none"
      )
        throw new ModelAccessError(
          resolved.message,
          "AUTO_UNAVAILABLE",
          422,
          resolved.resetAt,
        );
      selected = {
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        displayName: resolved.displayName ?? resolved.modelId,
        source: resolved.source,
      };
    } else {
      await this.assertSelectable(task.ownerId, selection, task.id);
      selected = {
        providerId: selection.providerId,
        modelId: selection.modelId,
        displayName: selection.modelId,
        source:
          selection.source === "custom"
            ? "custom"
            : selection.providerId.startsWith("codex:")
              ? "codex"
              : selection.providerId === "platform-trial"
                ? "trial"
                : "server",
      };
    }
    if (selected.source === "trial")
      await this.trial.budget.admit(task.ownerId, task.id);
    const binding: Binding = {
      ...selected,
      selectedBy: selection,
      boundAt: new Date().toISOString(),
    };
    await this.repo.updateTask(task.id, {
      modelBinding: binding,
      model: binding.modelId,
      modelProvider: binding.providerId,
    });
    await this.repo.appendEvent(task.id, "model.selected", { ...binding });
    return binding;
  }

  async connection(task: ResearchTask): Promise<ProviderRuntimeOptions> {
    const binding = await this.bind(task);
    if (binding.source === "codex")
      throw new ModelAccessError(
        "该任务使用 Codex 连接，必须由已配对的本机执行器运行。",
      );
    if (binding.source === "custom") {
      const ownerId = task.ownerId!;
      const provider = await this.registry.getProvider(
        ownerId,
        binding.providerId,
      );
      await this.registry.assertSelectable(ownerId, {
        mode: "explicit",
        providerId: binding.providerId,
        modelId: binding.modelId,
        source: "custom",
      });
      const apiKey = await this.registry.apiKey(ownerId, binding.providerId);
      if (!provider || !apiKey)
        throw new ModelAccessError("所选模型的连接配置已被删除。");
      return {
        protocol: provider.protocol as ProviderRuntimeOptions["protocol"],
        adapter: provider.configuration?.adapter,
        profile: provider.configuration?.profile,
        baseUrl: provider.baseUrl,
        fullUrl: provider.fullUrl,
        apiKey,
        providerId: provider.id,
        model: binding.modelId,
      };
    }
    if (binding.source === "trial") {
      const connection = await this.trial.connection(task.ownerId!, task.id);
      if (connection.model !== binding.modelId)
        throw new ModelAccessError(
          "该任务使用的免费模型已停用，请明确选择当前可用的模型继续。",
        );
      return connection;
    }
    if (
      !this.server?.apiKey ||
      !this.server.models.some((item) => item.id === binding.modelId)
    )
      throw new ModelAccessError("该任务使用的平台模型已停用。");
    return { ...this.server, model: binding.modelId };
  }

  async trialBuiltin(ownerId?: string): Promise<BuiltinModel[]> {
    const trial = await this.trial.status(ownerId);
    return [
      {
        id: trial.modelId,
        displayName: `${trial.modelId} · 免费体验`,
        providerId: "platform-trial",
        providerName: "平台免费体验 · OpenRouter",
        hasApiKey: trial.available,
        capabilities: {
          streaming: trial.available,
          toolCalling: trial.available,
        },
      },
    ];
  }
}
