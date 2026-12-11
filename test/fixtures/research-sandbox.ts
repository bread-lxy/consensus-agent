import type { SandboxCreateOptions } from "@alibaba-group/opensandbox";
import type { SandboxDependencies } from "../../src/research/python.js";

export function sandboxFixture() {
  let killed = 0, closed = 0;
  let createOptions: SandboxCreateOptions | undefined;
  const written: { path: string; data?: unknown }[] = [];
  const outputs = new Map<string, Uint8Array>();
  type Handle = Awaited<ReturnType<NonNullable<SandboxDependencies["create"]>>>;
  const sandbox = {
    files: {
      createDirectories: async () => {},
      writeFiles: async (entries: { path: string; data?: unknown }[]) => { written.push(...entries); },
      getFileInfo: async (paths: string[]) => Object.fromEntries(paths.filter(path => outputs.has(path)).map(path => [path, { path, type: "file", size: outputs.get(path)!.length }])),
      readBytes: async (path: string) => outputs.get(path)!,
    },
    kill: async () => { killed++; },
    close: async () => { closed++; },
  } as Handle;
  const dependencies: SandboxDependencies = {
    create: async options => { createOptions = options; return sandbox; },
    interpreter: async () => ({ codes: { run: async (_code, options) => {
      await options?.handlers?.onStdout?.({ text: "mean=110", timestamp: 1 });
      return { logs: { stdout: [], stderr: [] }, result: [], complete: { timestamp: 1, executionTimeMs: 1 } };
    } } }),
  };
  return { dependencies, sandbox, written, outputs, getOptions: () => createOptions!, killed: () => killed, closed: () => closed };
}
