import { describe, expect, it } from "vitest";
import {
  catalogModelProfile,
  mergeModelProfile,
  modelDiscoveryEndpoint,
  profileFromMetadata,
  withCatalogProfile,
} from "../src/model-catalog.js";

describe("provider model metadata", () => {
  it("uses the versioned native-provider catalog only for missing fields", () => {
    const input = {
      adapter: "openai" as const,
      protocol: "openai_compatible" as const,
      baseUrl: "https://api.openai.com/v1",
    };
    const catalog = catalogModelProfile(input, "gpt-4.1");
    expect(catalog).toMatchObject({
      source: "catalog",
      sourceUrl: "https://models.dev/api.json",
      features: { streaming: "unknown", toolCalling: "supported" },
    });
    expect(catalog?.maxOutputTokens).toBeGreaterThan(0);
    const declared = withCatalogProfile(input, "gpt-4.1", {
      contextWindow: 4096,
      maxOutputTokens: null,
      source: "provider",
      features: { toolCalling: "unsupported" },
    });
    expect(declared).toMatchObject({
      contextWindow: 4096,
      maxOutputTokens: catalog?.maxOutputTokens,
      source: "provider",
      features: { toolCalling: "unsupported" },
    });
    expect(
      mergeModelProfile(declared, { contextWindow: 2048, source: "manual" })
        .contextWindow,
    ).toBe(2048);
    expect(
      catalogModelProfile({ ...input, adapter: "generic" }, "gpt-4.1"),
    ).toBeUndefined();
    expect(
      catalogModelProfile({ ...input, adapter: "anthropic" }, "gpt-4.1"),
    ).toBeUndefined();
  });

  it("keeps unknown abilities unknown for a model-name-only response", () => {
    const entry = profileFromMetadata(
      { id: "unfamiliar-reasoning-pro" },
      "https://example.com/v1/models",
    );
    expect(entry?.profile).toMatchObject({
      contextWindow: null,
      maxOutputTokens: null,
      source: "provider",
      features: {
        streaming: "unknown",
        toolCalling: "unknown",
        reasoning: "unknown",
      },
    });
  });

  it("reads native DeepSeek limits without pretending its tool behavior was tested", () => {
    const entry = profileFromMetadata(
      {
        id: "deepseek-flash",
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        input_modalities: ["text", "image"],
        effort: { supported_levels: ["low", "high", "max"] },
      },
      "https://api.deepseek.com/models",
    );
    expect(entry?.profile).toMatchObject({
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      features: {
        vision: "supported",
        reasoning: "supported",
        toolCalling: "unknown",
      },
    });
  });

  it("reads Moonshot and OpenRouter metadata fields", () => {
    expect(
      profileFromMetadata(
        { id: "kimi", context_length: 256_000, supports_reasoning: true },
        "https://api.moonshot.cn/v1/models",
      )?.profile,
    ).toMatchObject({
      contextWindow: 256_000,
      maxOutputTokens: null,
      features: { reasoning: "supported" },
    });
    expect(
      profileFromMetadata(
        {
          id: "vendor/model:free",
          context_length: 131_072,
          supported_parameters: ["tools", "reasoning"],
          top_provider: { max_completion_tokens: 8192 },
        },
        "https://openrouter.ai/api/v1/models",
      )?.profile,
    ).toMatchObject({
      maxOutputTokens: 8192,
      features: { toolCalling: "supported", reasoning: "supported" },
    });
  });

  it("derives discovery URLs from API roots and full URLs without guessing arbitrary routes", () => {
    expect(
      modelDiscoveryEndpoint({
        baseUrl: "https://example.com/compatible-mode/v1",
        protocol: "openai_compatible",
        fullUrl: false,
      }),
    ).toBe("https://example.com/compatible-mode/v1/models");
    expect(
      modelDiscoveryEndpoint({
        baseUrl: "https://example.com/v1/chat/completions",
        protocol: "openai_compatible",
        fullUrl: true,
      }),
    ).toBe("https://example.com/v1/models");
    expect(
      modelDiscoveryEndpoint({
        baseUrl: "https://api.anthropic.com",
        protocol: "anthropic_messages",
        fullUrl: false,
      }),
    ).toBe("https://api.anthropic.com/v1/models");
    expect(() =>
      modelDiscoveryEndpoint({
        baseUrl: "https://example.com/generate",
        protocol: "openai_compatible",
        fullUrl: true,
      }),
    ).toThrow("手动填写");
  });

  it("refreshes cached provider limits while respecting explicit manual overrides", () => {
    expect(
      mergeModelProfile(
        { maxOutputTokens: 16384, source: "provider" },
        { maxOutputTokens: 8192, source: "provider", thinking: "disabled" },
      ),
    ).toMatchObject({
      maxOutputTokens: 16384,
      thinking: "disabled",
      source: "provider",
    });
    expect(
      mergeModelProfile(
        { maxOutputTokens: 16384, source: "provider" },
        { maxOutputTokens: 2048, source: "manual" },
      ),
    ).toMatchObject({ maxOutputTokens: 2048, source: "manual" });
  });
});
