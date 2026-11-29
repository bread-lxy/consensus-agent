import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  bytes: Buffer.from(
    "<html><head><title>Public filing</title></head><body><article><h1>Public filing</h1><p>" +
      "Revenue and inventory figures are reported for a specified accounting period. ".repeat(
        12,
      ) +
      "</p></article></body></html>",
  ),
}));
vi.mock("../src/sources/http.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/sources/http.js")>();
  return {
    ...original,
    downloadPublicSource: vi.fn(async () => ({
      url: "https://example.com/filing",
      bytes: fixture.bytes,
      contentType: "text/html",
      redirectChain: [],
      headers: { etag: "public-version-1" },
    })),
  };
});

import { downloadPublicSource } from "../src/sources/http.js";
import { fetchSource } from "../src/sources/index.js";

const testRoot = resolve(
  process.platform === "win32"
    ? "D:/AgentData/consensus-agent/tests"
    : tmpdir(),
);
const directories: string[] = [];
const activeReads: {
  controller: AbortController;
  promise: Promise<unknown>;
}[] = [];
afterEach(async () => {
  const reads = activeReads.splice(0);
  for (const read of reads) read.controller.abort();
  await Promise.allSettled(reads.map((read) => read.promise));
  for (const directory of directories.splice(0)) {
    if (dirname(resolve(directory)) !== testRoot)
      throw new Error("Refusing unsafe test cleanup");
    await rm(directory, { recursive: true, force: true });
  }
});
describe("source storage and integrity", () => {
  it("keeps text and raw-document hashes distinct and stores complete original bytes", {
    timeout: 20_000,
  }, async () => {
    const directory = join(testRoot, "source-" + randomUUID());
    directories.push(directory);
    const controller = new AbortController();
    const read = fetchSource("https://example.com/filing", {
      dataDir: directory,
      signal: controller.signal,
      timeoutMs: 15_000,
    });
    activeReads.push({ controller, promise: read });
    const source = await read;
    expect(vi.mocked(downloadPublicSource)).toHaveBeenCalledOnce();
    expect(source.contentHash).toBe(
      createHash("sha256").update(source.content, "utf8").digest("hex"),
    );
    expect(source.metadata.rawHash).toBe(
      createHash("sha256").update(fixture.bytes).digest("hex"),
    );
    expect(source.contentHash).not.toBe(source.metadata.rawHash);
    expect(await readFile(source.rawPath)).toEqual(fixture.bytes);
    expect(source.rawPath.startsWith(join(directory, "sources"))).toBe(true);
    expect(
      (await readdir(dirname(source.rawPath))).some((file) =>
        file.endsWith(".tmp"),
      ),
    ).toBe(false);
  });
});

