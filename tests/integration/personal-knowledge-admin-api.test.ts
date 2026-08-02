import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentApi } from "../../services/agent-api/app";
import { createInMemoryAgentApiRuntime } from "../../services/agent-api/runtime";
import { createPersonalKnowledgeApiHandler } from "../../services/personal-knowledge-api/handler";
import type { DownloadedPersonalKnowledgeArtifact, ResolvedPersonalKnowledgeArtifact } from "../../packages/personal-knowledge-artifact-client/src/index";
import { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import { PersonalKnowledgeQueryService } from "../../packages/snapshot-knowledge-repository/src/query";
import { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";

const fixture = resolve(process.cwd(), "tests/fixtures/personal-knowledge-artifact");
const sourceCommit = "31084951cbcfd675842fa4d017121de489e171c4";
const servers: Server[] = [];

afterEach(async () => Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))));

async function start(adminToken?: string) {
  const runtime = createInMemoryAgentApiRuntime();
  const runtimeDirectory = mkdtempSync(resolve(tmpdir(), "personal-admin-"));
  const ingestion = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory, audit: runtime.audit });
  const resolved: ResolvedPersonalKnowledgeArtifact = { owner: "owner", repository: "repo", workflowRunId: 71, artifactId: 91, artifactName: `personal-knowledge-snapshot-${sourceCommit.slice(0, 12)}`, sourceCommit, createdAt: "2026-07-30T15:16:00Z", archiveDownloadUrl: "https://api.github.com/artifact", archiveSizeInBytes: 9000 };
  const client = {
    resolve: async () => resolved,
    download: async (): Promise<DownloadedPersonalKnowledgeArtifact> => ({ identity: { ...resolved, archiveSha256: "a".repeat(64) }, artifactDirectory: fixture, downloadedBytes: 9000, cleanup() {} }),
  };
  const synchronization = new PersonalKnowledgeSynchronizationService({ runtimeDirectory, ingestion, client, audit: runtime.audit });
  const query = new PersonalKnowledgeQueryService(ingestion, runtime.audit);
  runtime.personalKnowledgeHandler = createPersonalKnowledgeApiHandler({ ingestion, query, synchronization, adminToken, security: runtime.security!, audit: runtime.audit });
  const server = createServer(createAgentApi(runtime));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  return `http://127.0.0.1:${address.port}/api/personal-knowledge`;
}

describe("Personal Knowledge administration API", () => {
  it("rejects weak configured administration tokens at startup", async () => {
    await expect(start("short-token")).rejects.toThrow("at least 24 characters");
  });

  it("fails closed when administration is not configured and rejects invalid tokens", async () => {
    const unavailable = await start();
    expect((await fetch(`${unavailable}/admin/history`)).status).toBe(503);
    const configured = await start("admin-token-at-least-16-chars");
    expect((await fetch(`${configured}/admin/history`, { headers: { Authorization: "Bearer wrong-token" } })).status).toBe(401);
    expect((await fetch(`${configured}/admin/history`, { headers: { Authorization: "Basic admin-token-at-least-16-chars" } })).status).toBe(401);
    expect((await fetch(`${configured}/admin/history`)).status).toBe(401);
  });

  it("allows an authenticated dry-run with strict immutable request fields", async () => {
    const baseUrl = await start("admin-token-at-least-16-chars");
    const headers = { Authorization: "Bearer admin-token-at-least-16-chars", "Content-Type": "application/json" };
    const invalid = await fetch(`${baseUrl}/admin/sync`, { method: "POST", headers, body: JSON.stringify({ commitSha: sourceCommit, filesystemPath: "/tmp/unsafe" }) });
    expect(invalid.status).toBe(400);
    const response = await fetch(`${baseUrl}/admin/sync`, { method: "POST", headers, body: JSON.stringify({ commitSha: sourceCommit, dryRun: true }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dryRun: true, promotion: "dry-run", activeBefore: null, activeAfter: null });
    const history = await fetch(`${baseUrl}/admin/history`, { headers });
    expect(history.status).toBe(200);

    const invalidJson = await fetch(`${baseUrl}/admin/sync`, { method: "POST", headers, body: "{" });
    expect(invalidJson.status).toBe(400);
    const oversized = await fetch(`${baseUrl}/admin/sync`, { method: "POST", headers, body: JSON.stringify({ commitSha: sourceCommit, padding: "x".repeat(17_000) }) });
    expect(oversized.status).toBe(400);
    const separateBaseUrl = await start("admin-token-at-least-16-chars");
    const missingMediaType = await fetch(`${separateBaseUrl}/admin/sync`, { method: "POST", headers: { Authorization: headers.Authorization }, body: JSON.stringify({ commitSha: sourceCommit }) });
    expect(missingMediaType.status).toBe(415);
    const rollbackFields = await fetch(`${separateBaseUrl}/admin/rollback`, { method: "POST", headers, body: JSON.stringify({ path: "/tmp/unsafe" }) });
    expect(rollbackFields.status).toBe(400);
  });

  it("rate limits administration attempts", async () => {
    const baseUrl = await start("admin-token-at-least-16-chars");
    const statuses: number[] = [];
    for (let index = 0; index < 6; index += 1) statuses.push((await fetch(`${baseUrl}/admin/history`, { headers: { Authorization: "Bearer invalid" } })).status);
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
  });
});
