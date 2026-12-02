import { parseArgs } from "node:util";
import {
  DEFAULT_CONNECTOR_CONFIG,
  pairConnector,
  readConnectorConfig,
  runConnector,
} from "./client.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: "string" },
    config: { type: "string", default: DEFAULT_CONNECTOR_CONFIG },
    executable: { type: "string" },
    name: { type: "string" },
    "code-stdin": { type: "boolean" },
    replace: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});
async function readCode(): Promise<string> {
  let code = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    code += chunk;
    if (code.length > 4096) throw new Error("连接码输入过长。");
  }
  return code.trim();
}
async function main() {
  if (values.help || !positionals.length) {
    console.log(
      "Usage:\n  codex-connector pair --server https://your-research-service --code-stdin [--config D:/path/config.json] [--executable PATH] [--replace]\n  codex-connector run [--config D:/path/config.json]\n\nPair reads the one-time code from stdin. It never reads or exports ChatGPT credentials.",
    );
    return;
  }
  const [command, ...extra] = positionals;
  if (extra.length) throw new Error("存在未识别的命令参数。");
  if (command === "pair") {
    if (!values.server || !values["code-stdin"])
      throw new Error(
        "配对需要 --server 和 --code-stdin，请通过标准输入提供网页连接码。",
      );
    const result = await pairConnector({
      server: values.server,
      code: await readCode(),
      name: values.name,
      executable: values.executable,
      configPath: values.config,
      replace: values.replace,
    });
    console.log(
      JSON.stringify({
        paired: true,
        connectorId: result.id,
        configPath: result.configPath,
      }),
    );
    return;
  }
  if (command !== "run") throw new Error("未知命令，请使用 pair 或 run。");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runConnector(await readConnectorConfig(values.config), {
      signal: controller.signal,
      onStatus: (status) =>
        console.log(
          JSON.stringify({ timestamp: new Date().toISOString(), ...status }),
        ),
    });
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "本机研究连接程序发生错误。",
  );
  process.exitCode = 1;
});
