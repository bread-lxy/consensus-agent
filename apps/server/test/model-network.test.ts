import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  addresses: [{ address: "8.8.8.8", family: 4 }],
  status: 200,
  headers: { "content-type": "application/json" } as Record<string, string>,
  send: vi.fn(),
}));

vi.mock("node:https", () => ({
  request: (
    target: URL,
    options: Record<string, unknown>,
    callback: (response: unknown) => void,
  ) => {
    network.send(target, options);
    const req = new EventEmitter();
    Object.assign(req, {
      end: () => {
        const response = Object.assign(new PassThrough(), {
          statusCode: network.status,
          statusMessage: "Fixture",
          headers: network.headers,
        });
        queueMicrotask(() => {
          callback(response);
          response.end('{"ok":true}');
        });
      },
    });
    return req;
  },
}));

vi.mock("../src/sources/http.js", async (original) => {
  const actual = await original<typeof import("../src/sources/http.js")>();
  return {
    ...actual,
    resolvePublicTarget: (
      input: string | URL,
      _lookup: unknown,
      signal?: AbortSignal,
    ) =>
      actual.resolvePublicTarget(input, async () => network.addresses, signal),
  };
});

import {
  createModelFetch,
  validateModelUrl,
} from "../src/runtime/model-network.js";

beforeEach(() => {
  network.addresses = [{ address: "8.8.8.8", family: 4 }];
  network.status = 200;
  network.headers = { "content-type": "application/json" };
  network.send.mockClear();
});

describe("credentialed model transport", () => {
  it("pins the checked address while preserving TLS host and URL path", async () => {
    const beforeRequest = vi.fn(async () => {
      expect(network.send).not.toHaveBeenCalled();
    });
    const response = await createModelFetch({ beforeRequest })(
      "https://model.example.com/custom/infer?region=cn",
      {
        method: "POST",
        headers: { authorization: "Bearer test-only-key" },
        body: "{}",
      },
    );
    expect(await response.json()).toEqual({ ok: true });
    const [target, options] = network.send.mock.calls[0]!;
    expect(target.href).toBe("https://8.8.8.8/custom/infer?region=cn");
    expect(options.servername).toBe("model.example.com");
    expect(options.headers.host).toBe("model.example.com");
    expect(beforeRequest).toHaveBeenCalledOnce();
  });

  it.each([
    "http://models.example.com/v1",
    "https://localhost/v1",
    "https://127.0.0.1/v1",
    "https://user:password@models.example.com/v1",
  ])("rejects unsafe model URL %s", (url) => {
    expect(() => validateModelUrl(url)).toThrow();
    expect(network.send).not.toHaveBeenCalled();
  });

  it("rejects mixed public/private DNS results before accounting or HTTP", async () => {
    network.addresses.push({ address: "169.254.169.254", family: 4 });
    const beforeRequest = vi.fn(async () => undefined);
    await expect(
      createModelFetch({ beforeRequest })("https://model.example.com/v1"),
    ).rejects.toThrow("非公开地址");
    expect(beforeRequest).not.toHaveBeenCalled();
    expect(network.send).not.toHaveBeenCalled();
  });

  it("rejects redirects without following them or forwarding credentials", async () => {
    network.status = 307;
    network.headers.location = "https://another.example.com/infer";
    await expect(
      createModelFetch()("https://model.example.com/v1", {
        method: "POST",
        headers: { authorization: "Bearer test-only-key" },
        body: "{}",
      }),
    ).rejects.toThrow("重定向");
    expect(network.send).toHaveBeenCalledOnce();
  });
});
