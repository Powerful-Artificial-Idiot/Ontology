import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentApi } from "../../services/agent-api/app";
import { createInMemoryAgentApiRuntime } from "../../services/agent-api/runtime";
import { createPersonalKnowledgeApiHandler } from "../../services/personal-knowledge-api/handler";
import { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import { PersonalKnowledgeQueryService } from "../../packages/snapshot-knowledge-repository/src/query";

const fixture = resolve(process.cwd(), "tests/fixtures/personal-knowledge-artifact");
const servers: Server[] = [];

afterEach(async () => Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))));

async function start(options: { active?: boolean; invalidCitations?: boolean; delayMs?: number; rateLimit?: number; timeoutMs?: number } = {}) {
  const runtime = createInMemoryAgentApiRuntime();
  const ingestion = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory: mkdtempSync(resolve(tmpdir(), "personal-public-")), audit: runtime.audit });
  if (options.active !== false) await ingestion.ingestCandidate({ artifactDirectory: fixture });
  const validator = options.invalidCitations || options.delayMs
    ? { validate: async () => {
        if (options.delayMs) await new Promise((done) => setTimeout(done, options.delayMs));
        return options.invalidCitations
          ? { status: "failed" as const, checkedClaimIds: [], issues: [{ claimId: "fixture", code: "missing-citation" as const, message: "fixture" }] }
          : { status: "passed" as const, checkedClaimIds: ["fixture"], issues: [] };
      } }
    : undefined;
  const query = new PersonalKnowledgeQueryService(ingestion, runtime.audit, validator);
  runtime.personalKnowledgeHandler = createPersonalKnowledgeApiHandler({ ingestion, query, security: runtime.security!, audit: runtime.audit, publicQueryRateLimit: options.rateLimit, publicQueryTimeoutMs: options.timeoutMs });
  const server = createServer(createAgentApi(runtime));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  return { baseUrl: `http://127.0.0.1:${address.port}/api/personal-knowledge/public-query`, runtime };
}

function post(baseUrl: string, body: unknown, headers: Record<string, string> = { "Content-Type": "application/json" }) {
  return fetch(baseUrl, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("public Personal Knowledge query API", () => {
  it("answers a governed natural-language query using only the public contract", async () => {
    const { baseUrl, runtime } = await start();
    const response = await post(baseUrl, { query: "What projects relate to Knowledge Engineering?", limit: 5 });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, any>;
    expect(body).toMatchObject({ contractVersion: "1.0.0", status: "answered", snapshot: { schemaVersion: "0.1.0", objectCount: 28, relationCount: 50 } });
    expect(body.citations).toEqual(expect.arrayContaining([expect.objectContaining({ id: "project.manufacturing-graph-explorer", sourceUrl: expect.stringMatching(/^https:\/\//) })]));
    expect(JSON.stringify(body)).not.toMatch(/sourcePath|evidencePack|structuredTrace|auditEvents|\/Users\//);
    const publicAudit = runtime.audit.list().find((event) => event.action === "personal_public_query");
    expect(publicAudit?.metadata).toMatchObject({ category: "find-projects-related-to", outcome: "answered" });
    expect(JSON.stringify(publicAudit)).not.toContain("What projects relate");
  });

  it("fails request validation closed and keeps the domain and operation server-side", async () => {
    const { baseUrl } = await start();
    expect((await fetch(baseUrl)).status).toBe(405);
    expect((await post(baseUrl, { query: "x" })).status).toBe(400);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering", limit: 11 })).status).toBe(400);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering", operation: "cypher", domain: "other" })).status).toBe(400);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering" }, { "Content-Type": "text/plain" })).status).toBe(415);
  });

  it("maps unknown, citation failure, timeout, and unavailable states without internal detail", async () => {
    const known = await start();
    expect(await post(known.baseUrl, { query: "Calculate my private bank balance" }).then((response) => response.json())).toMatchObject({ status: "insufficient_evidence", citations: [] });

    const invalid = await start({ invalidCitations: true });
    expect(await post(invalid.baseUrl, { query: "find content about Knowledge Engineering" }).then((response) => response.json())).toMatchObject({ status: "insufficient_evidence", citations: [] });

    const timeout = await start({ delayMs: 50, timeoutMs: 5 });
    const timeoutResponse = await post(timeout.baseUrl, { query: "find content about Knowledge Engineering" });
    expect(timeoutResponse.status).toBe(503);
    expect(await timeoutResponse.json()).toMatchObject({ status: "unavailable", message: expect.stringMatching(/timed out/i) });

    const unavailable = await start({ active: false });
    expect((await post(unavailable.baseUrl, { query: "find content about Knowledge Engineering" })).status).toBe(503);
  });

  it("enforces rate and body limits", async () => {
    const { baseUrl } = await start({ rateLimit: 2 });
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering" })).status).toBe(200);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering" })).status).toBe(200);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering" })).status).toBe(429);
    expect((await post(baseUrl, { query: "find content about Knowledge Engineering" }, { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.8" })).status).toBe(200);

    const separate = await start();
    const oversized = await fetch(separate.baseUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: `{"query":"${"a".repeat(17_000)}"}` });
    expect(oversized.status).toBe(400);
  });
});
