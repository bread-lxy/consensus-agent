import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
  CloudEvolutionRunner,
  EvolutionSigner,
} from "../src/evolution/cloud.js";
import { diagnoseExecution } from "../src/evolution/diagnostics.js";
import { executeWorker } from "../src/evolution/execution.js";

const exec = promisify(execFile);
const image = process.env.EVOLUTION_CLOUD_TEST_IMAGE;

it.skipIf(!image)(
  "runs the production diagnostics through the real isolated cloud worker",
  async () => {
    const name = "consensus-cloud-check-" + randomUUID();
    const url = "http://127.0.0.1:18743";
    const signer = new EvolutionSigner("disposable-ci-software-fixture");
    // The fixture supplies only its public key. Signature validation, protocol
    // parsing, artifact validation and the Linux jail all remain real.
    const program = `import time
from aiohttp import web
from server import create_app, RUNNER, decode, Ed25519PublicKey
app = create_app('https://research.example.org', '${url}')
app[RUNNER].key = Ed25519PublicKey.from_public_bytes(decode('${signer.publicKey.key}'))
app[RUNNER].key_time = time.monotonic() + 120
web.run_app(app, host='127.0.0.1', port=18743)
`;
    try {
      await exec("docker", [
        "run",
        "--detach",
        "--name",
        name,
        "--network",
        "host",
        "--memory",
        "512m",
        "--cpus",
        "0.1",
        "--security-opt",
        "seccomp=unconfined",
        "--security-opt",
        "apparmor=unconfined",
        "--entrypoint",
        "python",
        image!,
        "-c",
        program,
      ]);
      await vi.waitFor(
        async () => {
          const response = await fetch(url + "/health", {
            signal: AbortSignal.timeout(2000),
          });
          expect(await response.json()).toMatchObject({
            status: "ready",
            isolated: true,
          });
        },
        { timeout: 30000, interval: 500 },
      );
      const cloud = new CloudEvolutionRunner(url, signer);
      const handler = vi.fn(async () => {
        throw new Error("Functional checks must not invoke models or tools");
      });
      const result = await diagnoseExecution((input) =>
        executeWorker(
          { image: "unused", cloud },
          input,
          handler,
          undefined,
          80000,
        ),
      );
      expect(result).toMatchObject({
        modelRequests: 0,
        checks: { research: true, modification: true, inheritance: true },
      });
      expect(handler).not.toHaveBeenCalled();
      expect(await cloud.status()).toMatchObject({ available: true });
    } catch (error) {
      const logs = await exec("docker", ["logs", name]).catch(() => undefined);
      if (logs) console.error(logs.stdout, logs.stderr);
      throw error;
    } finally {
      await exec("docker", ["rm", "--force", name]).catch(() => undefined);
    }
  },
  270000,
);
