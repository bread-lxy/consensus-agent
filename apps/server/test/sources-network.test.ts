import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; options: Record<string, unknown> }>,
  scenario: "ok",
}));
vi.mock("node:https", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:https")>();
  return {
    ...original,
    request: (
      input: URL,
      options: Record<string, unknown>,
      callback: (response: Readable) => void,
    ) => {
      network.calls.push({ url: input.href, options });
      const request = new EventEmitter() as EventEmitter & { end: () => void };
      request.end = () =>
        queueMicrotask(() => {
          let body = Buffer.from("public source");
          let statusCode = 200;
          let headers: Record<string, string> = {
            "content-type": "text/plain",
          };
          if (input.hostname === "1.1.1.1") {
            const address =
              network.scenario === "private-dns" ? "10.1.2.3" : "93.184.215.14";
            body = Buffer.from(
              JSON.stringify({
                Status: 0,
                Answer:
                  input.searchParams.get("type") === "A"
                    ? [{ type: 1, name: "public.example", data: address }]
                    : [],
              }),
            );
            headers = { "content-type": "application/dns-json" };
          } else if (network.scenario === "redirect-private") {
            statusCode = 302;
            headers.location = "http://127.0.0.1/private";
          } else if (network.scenario === "oversize") {
            headers["content-length"] = "20000";
          } else if (network.scenario === "compressed-oversize") {
            body = gzipSync(Buffer.alloc(20000, "x"));
            headers["content-encoding"] = "gzip";
          }
          const response = Object.assign(Readable.from([body]), {
            statusCode,
            headers,
          });
          callback(response);
        });
      return request;
    },
  };
});

import {
  downloadPublicSource,
  parsePublicDnsAnswers,
  proxyUrlFromEnvironment,
} from "../src/sources/http.js";

beforeEach(() => {
  network.calls.length = 0;
  network.scenario = "ok";
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7897");
});
afterEach(() => vi.unstubAllEnvs());
const options = () => ({
  signal: new AbortController().signal,
  maxBytes: 1000,
});

describe("trusted proxy transport without weakening SSRF checks", () => {
  it("uses fixed public DoH and CONNECTs a checked IP while preserving Host and SNI", async () => {
    const result = await downloadPublicSource(
      "https://public.example/article",
      options(),
    );
    expect(result.url).toBe("https://public.example/article");
    expect(result.bytes.toString()).toBe("public source");
    const dns = network.calls.filter(
      (call) => new URL(call.url).hostname === "1.1.1.1",
    );
    expect(dns).toHaveLength(2);
    expect(
      dns.every((call) => call.options.servername === "cloudflare-dns.com"),
    ).toBe(true);
    const source = network.calls.at(-1)!;
    expect(source.url).toBe("https://93.184.215.14/article");
    expect(source.options).toMatchObject({
      servername: "public.example",
      headers: { host: "public.example" },
    });
  });
  it("rejects private DoH answers before making a source connection", async () => {
    network.scenario = "private-dns";
    await expect(
      downloadPublicSource("https://public.example/article", options()),
    ).rejects.toMatchObject({ code: "UNSAFE_ADDRESS" });
    expect(
      network.calls.every((call) => new URL(call.url).hostname === "1.1.1.1"),
    ).toBe(true);
  });
  it("rejects a redirect to the local machine", async () => {
    network.scenario = "redirect-private";
    await expect(
      downloadPublicSource("https://public.example/article", options()),
    ).rejects.toMatchObject({ code: "UNSAFE_ADDRESS" });
    expect(
      network.calls.some((call) => new URL(call.url).hostname === "127.0.0.1"),
    ).toBe(false);
  });
  it.each(["oversize", "compressed-oversize"])(
    "bounds %s responses",
    async (scenario) => {
      network.scenario = scenario;
      await expect(
        downloadPublicSource("https://public.example/article", options()),
      ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
    },
  );
  it("rejects mixed public/private answers and unsupported proxy protocols", () => {
    expect(() =>
      parsePublicDnsAnswers(
        {
          Status: 0,
          Answer: [
            { type: 1, data: "93.184.215.14" },
            { type: 1, data: "127.0.0.1" },
          ],
        },
        4,
      ),
    ).toThrow();
    expect(() =>
      proxyUrlFromEnvironment({ HTTPS_PROXY: "socks5://localhost:1080" }),
    ).toThrow();
  });
});

