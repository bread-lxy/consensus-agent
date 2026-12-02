import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);
const ops = fileURLToPath(new URL("../../../scripts/ops.mjs", import.meta.url));
const startup = fileURLToPath(
  new URL("../../../scripts/windows-startup.ps1", import.meta.url),
);

describe("cloud deployment has no local background startup", () => {
  it.each(["start", "install-startup", "supervise"])(
    "rejects the legacy %s command before reading database configuration",
    async (command) => {
      await expect(
        execute(process.execPath, [ops, command], {
          env: { ...process.env, DATABASE_URL: "invalid-configuration" },
          timeout: 5000,
          windowsHide: true,
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Consensus runs in the cloud"),
      });
    },
  );

  it.skipIf(process.platform !== "win32").each(["install", "run"])(
    "rejects direct Windows %s execution without starting a process",
    async (action) => {
      await expect(
        execute(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-File",
            startup,
            "-Action",
            action,
          ],
          { windowsHide: true, timeout: 5000 },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Consensus runs in the cloud"),
      });
    },
  );
});
