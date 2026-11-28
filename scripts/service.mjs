import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const startupName = "Consensus Agent.lnk";
const startupPath = () =>
  join(
    process.env.APPDATA ?? "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    startupName,
  );

function execute(file, args, { quiet = false, timeout = 180_000 } = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(file, args, {
      cwd: projectRoot,
      windowsHide: true,
      stdio: quiet ? "ignore" : "inherit",
      timeout,
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolveResult()
        : reject(new Error(file + " exited with code " + code)),
    );
  });
}

async function healthy() {
  try {
    const response = await fetch(
      "http://127.0.0.1:" + (process.env.PORT ?? "4311") + "/api/health",
      {
        signal: AbortSignal.timeout(3000),
      },
    );
    return response.ok && (await response.json()).status === "ok";
  } catch {
    return false;
  }
}

async function dockerReady() {
  try {
    await execute("docker", ["info", "--format", "{{.ServerVersion}}"], {
      quiet: true,
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

function launchHidden(file, args) {
  const child = spawn(file, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.once("error", (error) => console.error(error.message));
  child.unref();
}

export async function manageService(command, { dataDir, envPath }) {
  if (process.platform !== "win32")
    throw new Error(
      "These startup commands manage the Windows desktop installation.",
    );
  const script = join(projectRoot, "scripts", "windows-startup.ps1");
  const argumentsFor = (action) => [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
    "-Action",
    action,
    "-NodeExecutable",
    process.execPath,
    "-ProjectRoot",
    projectRoot,
    "-DataDirectory",
    dataDir,
  ];
  if (command === "install-startup" || command === "uninstall-startup") {
    await execute(
      "powershell.exe",
      argumentsFor(command === "install-startup" ? "install" : "uninstall"),
    );
    if (command === "uninstall-startup") return;
    command = "start";
  }
  if (command === "start") {
    if (!existsSync(join(projectRoot, "apps/server/dist/index.js")))
      throw new Error(
        "Build the application with pnpm build before starting it.",
      );
    launchHidden("powershell.exe", argumentsFor("run"));
    console.log(
      "Background service requested. Use pnpm ops status to check readiness.",
    );
    return;
  }
  if (command === "status") {
    let serverPid = null;
    try {
      serverPid =
        Number(
          (
            await readFile(join(dataDir, "runtime", "server.pid"), "utf8")
          ).trim(),
        ) || null;
    } catch {
      /* A first startup has not created a PID file yet. */
    }
    console.log(
      JSON.stringify({
        startupInstalled: existsSync(startupPath()),
        apiReady: await healthy(),
        dockerReady: await dockerReady(),
        serverPid,
        dataDir,
        startup: "Windows user sign-in",
      }),
    );
    return;
  }
  if (command !== "supervise") throw new Error("Unknown service operation");
  const runtime = join(dataDir, "runtime");
  await mkdir(join(runtime, "tmp"), { recursive: true });
  console.log(
    new Date().toISOString(),
    "Starting Consensus background supervisor",
  );
  async function ensureDatabase() {
    try {
      const user = new URL(process.env.DATABASE_URL).username;
      await execute(
        "docker",
        [
          "exec",
          "consensus-agent-db",
          "pg_isready",
          "-U",
          decodeURIComponent(user),
        ],
        { quiet: true, timeout: 5000 },
      );
      return;
    } catch {
      /* Restore only this application's database container. */
    }
    if (!(await dockerReady())) {
      const desktop = join(
        process.env.ProgramFiles ?? "C:/Program Files",
        "Docker",
        "Docker",
        "Docker Desktop.exe",
      );
      if (!existsSync(desktop))
        throw new Error("Docker Desktop is not installed");
      launchHidden(desktop, []);
      let ready = false;
      for (let attempt = 0; attempt < 36; attempt++) {
        await delay(5000);
        if (await dockerReady()) {
          ready = true;
          break;
        }
      }
      if (!ready) throw new Error("Docker Desktop is still starting");
    }
    await execute("docker", [
      "compose",
      "--env-file",
      envPath,
      "-f",
      join(projectRoot, "compose.yaml"),
      "up",
      "-d",
      "--wait",
      "db",
    ]);
  }
  for (;;) {
    try {
      await ensureDatabase();
      // A service started manually is left running. This supervisor takes over after it exits.
      while (await healthy()) {
        await ensureDatabase();
        await delay(15_000);
      }
      const stdout = openSync(join(runtime, "server.stdout.log"), "a");
      const stderr = openSync(join(runtime, "server.stderr.log"), "a");
      const child = spawn(
        process.execPath,
        [join(projectRoot, "apps/server/dist/index.js")],
        {
          cwd: projectRoot,
          windowsHide: true,
          stdio: ["ignore", stdout, stderr],
          env: {
            ...process.env,
            CONSENSUS_ENV_FILE: envPath,
            TMP: join(runtime, "tmp"),
            TEMP: join(runtime, "tmp"),
          },
        },
      );
      let exited = false;
      const exitPromise = new Promise((done) => {
        const finish = (error, code) => {
          exited = true;
          console.log(
            new Date().toISOString(),
            "Agent exited",
            error?.message ?? code,
          );
          done();
        };
        child.once("error", (error) => finish(error));
        child.once("exit", (code) => finish(undefined, code));
      });
      closeSync(stdout);
      closeSync(stderr);
      if (child.pid)
        await writeFile(join(runtime, "server.pid"), String(child.pid));
      while (!exited) {
        await Promise.race([exitPromise, delay(15_000)]);
        if (!exited) await ensureDatabase();
      }
    } catch (error) {
      console.error(
        new Date().toISOString(),
        error instanceof Error ? error.message : String(error),
      );
    }
    await delay(15_000);
  }
}
