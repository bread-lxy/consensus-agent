import { describe, expect, it, vi } from "vitest";
import { evolutionApi } from "./evolution-api";
import { testCandidate, testRun } from "./test/evolution-fixtures";

function respond(body: unknown, status = 200) {
  const fetch = vi.fn().mockImplementation(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
describe("evolution API", () => {
  it("sends an exact revision hash and independent run for approval", async () => {
    const fetch = respond({ revision: testCandidate });
    await evolutionApi.approve(testCandidate, testRun.id);
    const [path, options] = fetch.mock.calls[0] as [string, RequestInit];
    expect(path).toContain(
      `/api/evolution/revisions/${testCandidate.id}/approve`,
    );
    expect(options.method).toBe("POST");
    expect(JSON.parse(String(options.body))).toEqual({
      runId: testRun.id,
      contentHash: testCandidate.contentHash,
    });
  });
  it("keeps activation and rollback explicit and hash-bound", async () => {
    const fetch = respond({ revision: testCandidate });
    await evolutionApi.activate(testCandidate);
    expect(fetch.mock.calls[0]?.[0]).toContain(
      `/revisions/${testCandidate.id}/activate`,
    );
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
      contentHash: testCandidate.contentHash,
    });
    await evolutionApi.rollback(testCandidate);
    expect(fetch.mock.calls[1]?.[0]).toContain("/api/evolution/rollback");
    expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({
      revisionId: testCandidate.id,
      contentHash: testCandidate.contentHash,
    });
  });
  it("validates server run responses and preserves server errors", async () => {
    respond({ run: { ...testRun, status: "invented-success" } });
    await expect(evolutionApi.confirm(testRun.id)).rejects.toThrow();
    respond({ error: "独立确认评测尚未通过" }, 409);
    await expect(evolutionApi.activate(testCandidate)).rejects.toThrow(
      "独立确认评测尚未通过",
    );
  });
  it("uses the common request transport for pause, resume and cancel", async () => {
    const fetch = respond({ run: testRun });
    await evolutionApi.pause(testRun.id);
    await evolutionApi.resume(testRun.id);
    await evolutionApi.cancel(testRun.id);
    expect(
      fetch.mock.calls.map(([path]) => String(path).split("/").at(-1)),
    ).toEqual(["pause", "resume", "cancel"]);
    expect(
      fetch.mock.calls.every(([, options]) => options.method === "POST"),
    ).toBe(true);
  });
});
