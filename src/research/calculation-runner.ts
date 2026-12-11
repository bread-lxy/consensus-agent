import type { ResearchConfig } from "./config.js";
import { createPythonRunner, type SandboxDependencies } from "./python.js";
import { createRenderPythonRunner } from "./render-python.js";

/** 部署配置决定执行位置；工具参数、材料和 Pi 事件保持同一份契约。 */
export function createCalculationRunner(config: NonNullable<ResearchConfig["sandbox"]>, dependencies?: SandboxDependencies, maximumFileBytes?: number) {
  return config.provider === "render"
    ? createRenderPythonRunner(config, maximumFileBytes)
    : createPythonRunner(config, dependencies, maximumFileBytes);
}
