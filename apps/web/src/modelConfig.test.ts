import { describe, expect, it } from "vitest";
import { modelEndpoint } from "./modelConfig";

describe("model endpoint preview", () => {
  it.each([
    [
      "https://gateway.example/custom",
      "openai_compatible",
      false,
      "https://gateway.example/custom/chat/completions",
    ],
    [
      "https://gateway.example/complete?version=2",
      "openai_compatible",
      true,
      "https://gateway.example/complete?version=2",
    ],
    [
      "https://gateway.example/anthropic",
      "anthropic_messages",
      false,
      "https://gateway.example/anthropic/messages",
    ],
    [
      "https://api.anthropic.com",
      "anthropic_messages",
      false,
      "https://api.anthropic.com/v1/messages",
    ],
    [
      "https://gateway.example/v2/messages",
      "anthropic_messages",
      false,
      "https://gateway.example/v2/messages",
    ],
  ] as const)(
    "uses the exact configured path for %s",
    (baseUrl, protocol, fullUrl, expected) => {
      expect(modelEndpoint({ baseUrl, protocol, fullUrl })).toBe(expected);
    },
  );
});
