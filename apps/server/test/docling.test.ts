import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  result: {} as Record<string, unknown>,
  pending: false,
  child: undefined as unknown,
}));
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    execFile: vi.fn((_file, _args, _options, callback) => callback(null)),
    spawn: vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        pid: 123456,
        stdout: new EventEmitter(),
        kill: vi.fn(() => setImmediate(() => child.emit("close", 1))),
      });
      fixture.child = child;
      if (!fixture.pending)
        setImmediate(() => {
          child.stdout.emit(
            "data",
            Buffer.from(JSON.stringify(fixture.result)),
          );
          child.emit("close", 0);
        });
      return child;
    }),
  };
});

import { execFile, spawn } from "node:child_process";
import { parseWithDocling } from "../src/sources/docling.js";

const root = resolve(".cache/research-tool-tests");
const directories: string[] = [];
function directory() {
  const path = join(root, randomUUID());
  directories.push(path);
  return path;
}
const source = {
  url: "https://example.org/report.pdf",
  bytes: Buffer.from("%PDF-fixture"),
  contentType: "application/pdf",
  headers: {},
  redirectChain: [],
};
beforeEach(() => {
  vi.clearAllMocks();
  fixture.pending = false;
  fixture.result = {
    ok: true,
    content: "营收 😀\n\n|单位|金额|",
    pageCount: 2,
    locators: [
      { kind: "text", ref: "#/texts/1", pages: [1], start: 0, end: 5 },
      {
        kind: "table",
        ref: "#/tables/0",
        pages: [2],
        start: 7,
        end: 14,
        cells: [{ row: 0, column: 1, text: "金额" }],
      },
    ],
  };
});
afterEach(async () => {
  for (const path of directories.splice(0)) {
    if (dirname(resolve(path)) !== root) throw new Error("Unsafe cleanup");
    await rm(path, { recursive: true, force: true });
  }
});
describe("isolated Docling parser", () => {
  it("preserves page/table locators and places all caches inside the data directory", async () => {
    const dataDir = directory();
    const document = await parseWithDocling(source, { dataDir });
    expect(document.metadata.locators).toEqual(fixture.result.locators);
    expect(document.publishedAt).toBeNull();
    const options = vi.mocked(spawn).mock.calls[0]![2] as {
      env: Record<string, string>;
      windowsHide: boolean;
    };
    expect(options.env.DOCLING_CACHE_DIR).toBe(join(dataDir, "docling/cache"));
    for (const variable of [
      "HF_HOME",
      "HF_HUB_CACHE",
      "HUGGINGFACE_HUB_CACHE",
      "HF_DATASETS_CACHE",
      "TORCH_HOME",
      "EASYOCR_MODULE_PATH",
      "TEMP",
      "TMP",
      "TMPDIR",
    ]) {
      expect(options.env[variable]?.startsWith(dataDir)).toBe(true);
    }
    expect(options.windowsHide).toBe(true);
    expect(
      (await readdir(join(dataDir, "docling"))).filter((name) =>
        name.endsWith(".pdf"),
      ),
    ).toEqual([]);
  });
  it("reports missing dependencies and partial extraction instead of inventing text", async () => {
    fixture.result = { ok: false, code: "DOCLING_NOT_INSTALLED" };
    await expect(
      parseWithDocling(source, { dataDir: directory() }),
    ).rejects.toMatchObject({ code: "DOCLING_NOT_INSTALLED" });
    fixture.result = { ok: false, code: "DOCLING_PARTIAL_DOCUMENT" };
    await expect(
      parseWithDocling(source, { dataDir: directory() }),
    ).rejects.toMatchObject({ code: "DOCLING_PARTIAL_DOCUMENT" });
  });
  it("kills the parser on cancellation and removes the temporary PDF", async () => {
    fixture.pending = true;
    const controller = new AbortController();
    const dataDir = directory();
    const outcome = parseWithDocling(source, {
      dataDir,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    controller.abort();
    expect(await outcome).toMatchObject({ code: "ABORTED" });
    if (process.platform === "win32") {
      expect(execFile).toHaveBeenCalledWith(
        expect.stringMatching(/taskkill\.exe$/),
        ["/PID", "123456", "/T", "/F"],
        expect.objectContaining({ windowsHide: true, timeout: 5000 }),
        expect.any(Function),
      );
    } else {
      expect(
        (fixture.child as EventEmitter & { kill: () => void }).kill,
      ).toHaveBeenCalledOnce();
    }
    expect(
      (await readdir(join(dataDir, "docling"))).filter((name) =>
        name.endsWith(".pdf"),
      ),
    ).toEqual([]);
  });
  it("rejects relative storage and malformed worker output", async () => {
    await expect(
      parseWithDocling(source, { dataDir: "relative" }),
    ).rejects.toMatchObject({ code: "INVALID_DATA_PATH" });
    fixture.result = {
      ok: true,
      content: "text",
      locators: [{ kind: "text", pages: [-1] }],
    };
    await expect(
      parseWithDocling(source, { dataDir: directory() }),
    ).rejects.toMatchObject({ code: "PARSE_FAILED" });
  });
});
