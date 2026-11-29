import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { manageService } from "./service.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    file: { type: "string" },
    database: { type: "string" },
    "data-dir": {
      type: "string",
      default:
        process.platform === "win32"
          ? "D:/AgentData/consensus-agent"
          : "/var/lib/consensus-agent",
    },
  },
});
const command = positionals[0];
const dataDir = resolve(values["data-dir"]);
if (process.platform === "win32" && !/^D:[\\/]/i.test(dataDir))
  throw new Error("Use a data directory on D:");
const envPath = process.env.CONSENSUS_ENV_FILE ?? join(dataDir, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
const databaseUrl = new URL(
  process.env.DATABASE_URL ??
    "postgresql://consensus@127.0.0.1:55432/consensus",
);
if (
  !["127.0.0.1", "localhost"].includes(databaseUrl.hostname) ||
  databaseUrl.port !== "55432"
)
  throw new Error(
    "This helper manages the local Compose database; use pg_dump for a remote database",
  );
const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1));
const databaseUser = decodeURIComponent(databaseUrl.username);
if (!databaseName || !databaseUser)
  throw new Error("DATABASE_URL must identify the database and user");
function run(args, { input, output } = {}) {
  return new Promise((done, reject) => {
    const child = spawn("docker", args, {
      windowsHide: true,
      stdio: [
        input ? "pipe" : "ignore",
        output ? "pipe" : "inherit",
        "inherit",
      ],
    });
    child.once("error", reject);
    const streams = [];
    if (input) streams.push(pipeline(input, child.stdin));
    if (output) streams.push(pipeline(child.stdout, output));
    child.once("close", (code) => {
      void Promise.all(streams).then(
        () =>
          code === 0 ? done() : reject(new Error("docker exited: " + code)),
        reject,
      );
    });
  });
}
if (
  [
    "start",
    "status",
    "install-startup",
    "uninstall-startup",
    "supervise",
  ].includes(command)
) {
  await manageService(command, { dataDir, envPath });
} else if (command === "backup") {
  const directory = join(dataDir, "backups");
  await mkdir(directory, { recursive: true });
  const file = join(
    directory,
    "consensus-" + new Date().toISOString().replaceAll(":", "-") + ".dump",
  );
  await run(
    [
      "exec",
      "consensus-agent-db",
      "pg_dump",
      "-U",
      databaseUser,
      "-d",
      databaseName,
      "--format=custom",
    ],
    { output: createWriteStream(file + ".partial", { flags: "wx" }) },
  );
  await rename(file + ".partial", file);
  console.log(
    JSON.stringify({
      database: databaseName,
      file,
      bytes: (await stat(file)).size,
    }),
  );
} else if (command === "restore") {
  if (!values.file || !values.database)
    throw new Error(
      "Usage: restore --file ABSOLUTE_DUMP --database NEW_DATABASE",
    );
  if (
    !/^[a-z][a-z0-9_]{2,50}$/.test(values.database) ||
    ["postgres", "consensus", "template0", "template1"].includes(
      values.database,
    )
  )
    throw new Error("Restore requires a separate new database name");
  const file = resolve(values.file);
  await stat(file);
  await run([
    "exec",
    "consensus-agent-db",
    "createdb",
    "-U",
    databaseUser,
    values.database,
  ]);
  await run(
    [
      "exec",
      "-i",
      "consensus-agent-db",
      "pg_restore",
      "-U",
      databaseUser,
      "--exit-on-error",
      "--no-owner",
      "--no-privileges",
      "-d",
      values.database,
    ],
    { input: createReadStream(file) },
  );
  console.log(JSON.stringify({ restoredDatabase: values.database }));
} else if (command === "doctor") {
  await run([
    "inspect",
    "consensus-agent-db",
    "--format",
    "{{.State.Status}} {{.State.Health.Status}}",
  ]);
  const response = await fetch("http://127.0.0.1:4311/api/health");
  console.log(JSON.stringify({ api: await response.json(), dataDir }));
} else
  throw new Error(
    "Commands: start | status | install-startup | uninstall-startup | doctor | backup | restore --file PATH --database NEW_DATABASE",
  );

