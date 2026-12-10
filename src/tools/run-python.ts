import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ResearchError, toolFailure } from "../research/errors.js";
import type { PythonInput, PythonOutput, PythonPhase } from "../research/python.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

import { progressReporter } from "./progress.js";

const phaseMessages: Record<PythonPhase, string> = {
  preparing: "正在准备计算", uploading: "正在传入研究材料", running: "正在执行计算",
  collecting: "正在读取计算结果", cleaning_up: "正在结束计算",
};

export function createRunPythonTool(workspace: WorkspaceAccess, run: (input: PythonInput, signal?: AbortSignal, onProgress?: (phase: PythonPhase) => void) => Promise<PythonOutput>) {
  return defineTool({
    name: "run_python", label: "执行研究计算", executionMode: "sequential",
    description: "在每次新建的隔离 Python 沙箱中清理数据、计算统计、比较情景或检验假设。code 必须完整，不能依赖上一次调用的变量；使用 print 输出可复核的数字，并说明单位、期间、缺失值及假设。material_ids 指定输入材料：/work/input/manifest.json 记录对应路径，m3.txt 为提取正文，m3.original 为原始文件（存在时），CSV 应优先读取 original。沙箱禁止访问网络，不包含主机文件或模型密钥；需要的数据先用 read_source 获取。结果文件写入 /work/output，并在 output_files 指定文件名；支持 txt/csv/json/md/png，每个最多 4 MiB、最多 4 个。返回计算记录 material_id 和文件材料 ID；图表可用 read_material 查看。计算流程时限 120 秒，另有最多 20 秒清理时间；运行后请求删除沙箱；代码错误会返回原因和修正指引，输入、代码及已返回的错误输出会留存供复查。",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160, pattern: "\\S", description: "本次计算要检查的问题。" }),
      code: Type.String({ minLength: 1, maxLength: 30_000, pattern: "\\S", description: "完整 Python 代码；用 print 输出结果或写入声明的输出文件，不依赖其他调用的状态。" }),
      material_ids: Type.Optional(Type.Array(materialId, { maxItems: 10, uniqueItems: true, description: "需要传入沙箱的当前会话材料 ID，省略为空。" })),
      output_files: Type.Optional(Type.Array(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,70}\\.(txt|csv|json|md|png)$", description: "相对于 /work/output 的文件名，例如 scenario.csv；不接受目录路径。" }), { maxItems: 4, uniqueItems: true })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, onUpdate, ctx) {
      try {
        signal?.throwIfAborted();
        const store = workspace(ctx);
        const materials = (params.material_ids ?? []).map(id => store.get(id));
        const progress = progressReporter(onUpdate, signal);
        const result = await run({ code: params.code, materials, outputFiles: params.output_files ?? [] }, signal, phase => progress(phase, phaseMessages[phase]));
        signal?.throwIfAborted();
        const record = store.add({ kind: "calculation", title: params.title, references: params.material_ids,
          text: JSON.stringify({ code: params.code, inputs: materials.map(material => store.describe(material)), stdout_stderr: result.text, error: result.error ?? null, output_files: result.files.map(file => file.name) }, null, 2) });
        if (result.error) throw new ResearchError("PYTHON_ERROR", `计算失败，记录 ${record.id}。${result.error}`, "根据异常类型和行号修改代码后重新运行；可用 read_material 复查记录。缺少软件包时请管理员将依赖加入沙箱镜像。");
        const files = result.files.map(file => {
          const image = file.name.endsWith(".png");
          const material = store.add({ kind: "artifact", title: file.name, original: file.bytes,
            text: image ? `计算 ${record.id} 生成的图表：${file.name}` : new TextDecoder().decode(file.bytes),
            mediaType: image ? "image/png" : "text/plain", references: [record.id] });
          return store.describe(material);
        });
        return textResult({ calculation: store.read(record.id), output_files: files });
      } catch (error) { throw toolFailure("run_python", error, signal); }
    },
  });
}
