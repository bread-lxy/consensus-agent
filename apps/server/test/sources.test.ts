import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { DownloadResult } from "../src/sources/http.js";
import {
  fetchSource,
  isPublicAddress,
  parseSourceDocument,
  resolvePublicTarget,
  validateSourceUrl,
} from "../src/sources/index.js";

// These tests start real Node child processes. Keep the parser deadline below
// the test deadline so a hung child fails explicitly and is terminated first.
const parserTestOptions = { timeout: 25_000 };
function parseFixture(
  source: DownloadResult,
  options: NonNullable<Parameters<typeof parseSourceDocument>[1]> = {},
) {
  return parseSourceDocument(source, { timeoutMs: 10_000, ...options });
}
function document(bytes: string, contentType = "text/html"): DownloadResult {
  return {
    url: "https://example.com/research",
    bytes: Buffer.from(bytes),
    contentType,
    headers: {},
    redirectChain: [],
  };
}
describe("public source boundaries", () => {
  it.each([
    "http://127.0.0.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://[::1]",
    "http://[::ffff:127.0.0.1]",
    "http://169.254.169.254",
    "http://10.0.0.1",
    "https://localhost",
    "https://service.internal",
    "file:///D:/private",
    "https://user:password@example.com",
    "https://example.com:8080",
  ])("rejects unsafe URL %s", (url) => {
    expect(() => validateSourceUrl(url)).toThrow();
  });
  it.each([
    "0.0.0.0",
    "100.64.0.1",
    "172.16.1.1",
    "192.168.1.1",
    "192.0.2.1",
    "224.0.0.1",
    "::",
    "::1",
    "fe80::1",
    "fc00::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "::ffff:10.0.0.1",
  ])("rejects non-public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
  it("rejects a hostname when any resolved address is private", async () => {
    await expect(
      resolvePublicTarget("https://example.com", async () => [
        { address: "93.184.215.14", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ]),
    ).rejects.toMatchObject({ code: "UNSAFE_ADDRESS" });
    await expect(
      resolvePublicTarget("https://example.com", async () => [
        { address: "93.184.215.14", family: 4 },
      ]),
    ).resolves.toMatchObject({
      addresses: [{ address: "93.184.215.14", family: 4 }],
    });
  });
  it("rejects cancelled reads before making a network request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchSource("https://example.com", {
        dataDir:
          process.platform === "win32"
            ? "D:/AgentData/consensus-agent/tests"
            : tmpdir(),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });
});

describe("document extraction in a bounded worker", parserTestOptions, () => {
  it("extracts publication metadata and article text without executing page scripts", async () => {
    const source = document(
      '<!doctype html><html><head><title>Public Research</title><meta property="og:site_name" content="Research Institute"><meta property="article:published_time" content="2026-10-20T12:00:00Z"></head><body><article><h1>Public Research</h1><p>' +
        "Production capacity rose while inventories declined across the observed companies. ".repeat(
          15,
        ) +
        '</p></article><script>throw new Error("must never execute")</script></body></html>',
    );
    const parsed = await parseFixture(source);
    expect(parsed).toMatchObject({
      title: "Public Research",
      publisher: "Research Institute",
      publishedAt: "2026-10-20T12:00:00.000Z",
      kind: "web",
    });
    expect(parsed.content).toContain("Production capacity rose");
    expect(parsed.content).not.toContain("must never execute");
  });
  it("does not label a generic time element as a publication date", async () => {
    const parsed = await parseFixture(
      document(
        "<html><body><article><h1>Research</h1><time datetime='2030-01-01'>Future event</time><p>" +
          "An announced event is distinct from the document publication date. ".repeat(
            12,
          ) +
          "</p></article></body></html>",
      ),
    );
    expect(parsed.publishedAt).toBeNull();
  });
  it("rejects invalid PDF data and empty text", async () => {
    await expect(
      parseFixture(document("not a pdf", "application/pdf")),
    ).rejects.toMatchObject({ code: "INVALID_PDF" });
    await expect(
      parseFixture(document(" \n ", "text/plain")),
    ).rejects.toMatchObject({ code: "EMPTY_CONTENT" });
  });
  it("terminates parsing when its deadline expires", async () => {
    await expect(
      parseFixture(document("text", "text/plain"), { timeoutMs: 1 }),
    ).rejects.toMatchObject({ code: "SOURCE_TIMEOUT" });
  });
});

describe("publication metadata provenance", parserTestOptions, () => {
  it("extracts datePublished from JSON-LD arrays and @graph while retaining raw field paths", async () => {
    const html =
      '<html><head><script type="application/ld+json">' +
      JSON.stringify([
        {
          "@graph": [
            { "@type": "NewsArticle", datePublished: "2026-11-01T09:00:00Z" },
          ],
        },
      ]) +
      "</script></head><body><article><h1>Research report</h1><p>" +
      "The report contains public evidence with a declared publication date. ".repeat(
        12,
      ) +
      "</p></article></body></html>";
    const result = await parseFixture(document(html));
    expect(result.publishedAt).toBe("2026-11-01T09:00:00.000Z");
    expect(result.metadata.publicationDateField).toBe(
      "jsonld[0][0].@graph[0].datePublished",
    );
    expect(result.metadata.publicationDateRaw).toBe("2026-11-01T09:00:00Z");
  });
  it("keeps conflicting dates visible rather than treating them as agreement", async () => {
    const html =
      '<html><head><meta name="pubdate" content="2026-11-01"><meta name="DC.date.issued" content="2026-11-02"></head><body><article><h1>Research report</h1><p>' +
      "The report contains independently recorded publication metadata. ".repeat(
        12,
      ) +
      "</p></article></body></html>";
    const result = await parseFixture(document(html));
    expect(result.metadata.publicationDateConflict).toBe(true);
    expect(result.publishedAt).toBeNull();
    expect(result.metadata.publicationDateCandidates).toHaveLength(2);
  });
});

describe("public structured data", parserTestOptions, () => {
  it("validates JSON while preserving large integer and decimal literals exactly", async () => {
    const raw =
      '{"amount":900719925474099312345,"price":1.230000000000000001,"date":"2026-01-01"}';
    const result = await parseFixture(document(raw, "application/json"));
    expect(result.kind).toBe("data");
    expect(result.content).toBe(raw);
    expect(result.publishedAt).toBeNull();
    await expect(
      parseFixture(document("{broken", "application/json")),
    ).rejects.toMatchObject({ code: "INVALID_JSON" });
  });
  it("parses quoted CSV delimiters and newlines without numeric conversion", async () => {
    const csv =
      'company,amount,note\r\n"Acme, Inc.",900719925474099312345,"first line\nsecond line"\r\n';
    const result = await parseFixture(document(csv, "text/csv"));
    expect(result.kind).toBe("data");
    expect(JSON.parse(result.content)).toEqual([
      ["company", "amount", "note"],
      ["Acme, Inc.", "900719925474099312345", "first line\nsecond line"],
    ]);
    expect(result.metadata).toMatchObject({
      recordCount: 2,
      columnCount: 3,
      valuesRemainStrings: true,
    });
    expect(result.publishedAt).toBeNull();
  });
  it("rejects malformed CSV rather than silently discarding inconsistent records", async () => {
    await expect(
      parseFixture(document("a,b\n1,2,3", "text/csv")),
    ).rejects.toThrow();
  });
});

