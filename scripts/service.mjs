import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const startupPath = () =>
  join(
    process.env.APPDATA ?? "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    "Consensus Agent.lnk",
  );

async function healthy() {
  try {
    const response = await fetch(
      "http://127.0.0.1:" + (process.env.PORT ?? "4311") + "/api/health",
      { signal: AbortSignal.timeout(3000) },
    );
    return response.ok && (await response.json()).status === "ok";
  } catch {
    return false;
  }
}

async function dockerReady() {
  try {
    await execute("docker", ["info", "--format", "{{.ServerVersion}}"], {
      windowsHide: true,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

// Keep read-only diagnostics and removal of old installations. Product runtime
// belongs to the cloud; these legacy commands must never launch local services.
export async function manageService(command, { dataDir }) {
  if (command !== "status" && command !== "uninstall-startup")
    throw new Error(
      "Consensus runs in the cloud. Windows autostart and local background supervision have been removed. Use pnpm dev for explicit development only.",
    );
  if (process.platform !== "win32")
    throw new Error("These commands inspect or remove a Windows installation.");
  if (command === "uninstall-startup") {
    await execute(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        fileURLToPath(new URL("./windows-startup.ps1", import.meta.url)),
        "-Action",
        "uninstall",
      ],
      { windowsHide: true, timeout: 10000 },
    );
    console.log("Removed legacy Windows startup shortcuts.");
    return;
  }
  const [apiReady, ready] = await Promise.all([healthy(), dockerReady()]);
  console.log(
    JSON.stringify({
      startupInstalled:
        existsSync(startupPath()) || existsSync(startupPath() + ".disabled"),
      apiReady,
      dockerReady: ready,
      dataDir,
      deployment: "cloud",
    }),
  );
}
