import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ResearchError, toolFailure } from "../research/errors.js";
import type { createPythonRunner, PythonPhase, PythonObserver } from "../research/python.js";
import type { Material, ResearchWorkspace } from "../research/workspace.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

import { progressReporter } from "./progress.js";

const phaseMessages: Record<PythonPhase, string> = {
  preparing: "正在准备计算", uploading: "正在传入研究材料", running: "正在执行计算",
  collecting: "正在转存计算文件", cleaning_up: "正在结束计算",
};

export function createRunPythonTool(workspace: WorkspaceAccess, run: ReturnType<typeof createPythonRunner>) {
  return defineTool({
    name: "run_python", label: "执行研究计算", executionMode: "sequential",
    description: "在每次新建的隔离 Python 沙箱中清理数据、计算统计、比较情景或检验假设。code 必须完整，不能依赖上一次调用的变量；使用 print 输出可复核的数字，并说明单位、期间、缺失值及假设。material_ids 指定输入材料：/work/input/manifest.json 记录对应路径，m3.txt 为来源提取正文或计算文件摘要，text_scope 标明 full/preview；m3.original 为完整文件（存在时），处理 CSV、JSON 或计算输出时读取 original。沙箱禁止访问网络，不包含主机文件或模型密钥；需要的数据先用 read_source 获取。结果文件写入 /work/output，并在 output_files 指定文件名；支持 txt/csv/json/md/png，每个最多 4 MiB、最多 4 个。返回计算状态、计算记录 material_id、已保存文件的材料 ID 和未保存项原因；文件独立转存，部分文件失败时保留成功项，仅处理失败项。模型先读取最多 4000 字符日志摘要，完整日志和文件使用 read_material；图表可直接查看。取消后保留已保存文件。已保存文件关联当前研究会话。计算流程时限 120 秒，另有最多 20 秒清理时间；运行后请求删除沙箱；代码错误会返回原因和修正指引，输入、代码及已返回的错误输出会留存供复查。",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160, pattern: "\\S", description: "本次计算要检查的问题。" }),
      code: Type.String({ minLength: 1, maxLength: 30_000, pattern: "\\S", description: "完整 Python 代码；用 print 输出结果或写入声明的输出文件，不依赖其他调用的状态。" }),
      material_ids: Type.Optional(Type.Array(materialId, { maxItems: 10, uniqueItems: true, description: "需要传入沙箱的当前会话材料 ID，省略为空。" })),
      output_files: Type.Optional(Type.Array(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,70}\\.(txt|csv|json|md|png)$", description: "相对于 /work/output 的文件名，例如 scenario.csv；不接受目录路径。" }), { maxItems: 4, uniqueItems: true })),
    }, { additionalProperties: false }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let store: ResearchWorkspace | undefined;
      let material: Material | undefined;
      try {
        signal?.throwIfAborted();
        store = workspace(ctx);
        const materials = (params.material_ids ?? []).map(id => store!.get(id));
        material = store.beginCalculation(toolCallId, params.title, params.code, params.material_ids ?? [], params.output_files ?? []);
        await store.persist();
        const record = material.calculation!;
        const currentStore = store, recordId = material.id;
        const observer: PythonObserver = {
          created: async (id, service, expiresAt) => {
            record.sandboxId = id; record.sandboxService = service; record.sandboxExpiresAt = expiresAt;
            await currentStore.persist();
          },
          readInput: (input, abort) => currentStore.readFile(input, abort),
          execution: async (text, error) => { record.logs = text.slice(0, 200_000); record.error = error; record.execution = error ? "failed" : "succeeded"; await currentStore.persist(); },
          saveFile: async (name, bytes, abort) => {
            const saved = await currentStore.addArtifact(recordId, name, bytes, abort);
            Object.assign(record.files.find(file => file.name === name)!, { status: "saved", material_id: saved.id });
            await currentStore.persist();
          },
          fileFailed: async (name, error) => {
            if (record.files.find(file => file.name === name)!.status === "saved") throw error;
            Object.assign(record.files.find(file => file.name === name)!, { status: "failed", reason: toolFailure("文件转存", error).message.slice(0, 2000) });
            await currentStore.persist();
          },
          interrupted: async (error, text) => {
            record.logs = text.slice(0, 200_000);
            const cancelled = signal?.aborted || (error instanceof Error && error.name === "AbortError");
            if (record.execution === "running") record.execution = cancelled ? "cancelled" : "failed";
            for (const file of record.files) if (file.status === "pending") {
              file.status = cancelled ? "cancelled" : "failed";
              file.reason = toolFailure("文件转存", error, signal).message.slice(0, 2000);
            }
            await currentStore.persist();
          },
          cleanup: async (status, error) => { record.cleanup = status; record.cleanupError = error?.slice(0, 2000); await currentStore.persist(); },
        };
        const progress = progressReporter(onUpdate, signal);
        const result = await run({ code: params.code, materials, outputFiles: params.output_files ?? [] }, signal, phase => progress(phase, phaseMessages[phase]), observer);
        if (result.error) throw new ResearchError("PYTHON_ERROR", `计算失败。${result.error}`, "根据异常类型和行号修改代码后重新运行；可用 read_material 复查记录。缺少软件包时请管理员将依赖加入沙箱镜像。");
        store.finishCalculation(material.id);
        return textResult({ calculation: store.calculationSummary(material.id), output_preview: record.logs.slice(0, 4000), output_truncated: record.logs.length > 4000,
          guidance: "已保存文件可用 read_material 读取，完整日志见计算记录；文件失败不代表计算失败，仅处理失败项。已保存文件关联当前研究会话。" });
      } catch (error) {
        const failure = toolFailure("run_python", error, signal);
        if (material && store) {
          const record = material.calculation!;
          if (record.execution === "running") record.execution = signal?.aborted ? "cancelled" : "failed";
          for (const file of record.files) if (file.status === "pending") { file.status = signal?.aborted ? "cancelled" : "failed"; file.reason = failure.message.slice(0, 2000); }
          if (record.cleanup === "pending") record.cleanup = "unconfirmed";
          record.error = [record.error, failure.message].filter(Boolean).join("\n").slice(0, 6000);
          store.finishCalculation(material.id);
          throw new Error(`${failure.message} 计算记录 ${material.id} 可用 read_material 复查；已保存文件保持可用。`);
        }
        throw failure;
      }
    },
  });
}
