import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryAgentAuditSink } from "../../packages/agent-core/src/index";
import type { DownloadedPersonalKnowledgeArtifact, ResolvedPersonalKnowledgeArtifact } from "../../packages/personal-knowledge-artifact-client/src/index";
import { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";

const fixture = resolve(process.cwd(), "tests/fixtures/personal-knowledge-artifact");
const sourceCommit = "31084951cbcfd675842fa4d017121de489e171c4";

function mockClient(options: { onDownload?: () => void; sourceCommit?: string } = {}) {
  let downloads = 0;
  const resolved: ResolvedPersonalKnowledgeArtifact = {
    owner: "Powerful-Artificial-Idiot",
    repository: "MyWay",
    workflowRunId: 71,
    artifactId: 91,
    artifactName: `personal-knowledge-snapshot-${sourceCommit.slice(0, 12)}`,
    sourceCommit: options.sourceCommit ?? sourceCommit,
    createdAt: "2026-07-30T15:16:00Z",
    archiveDownloadUrl: "https://api.github.com/artifacts/91/zip",
    archiveSizeInBytes: 9000,
  };
  return {
    get downloads() { return downloads; },
    resolve: async () => resolved,
    download: async (): Promise<DownloadedPersonalKnowledgeArtifact> => {
      downloads += 1;
      options.onDownload?.();
      return { identity: { ...resolved, archiveSha256: "a".repeat(64) }, artifactDirectory: fixture, downloadedBytes: 9000, cleanup() {} };
    },
  };
}

async function setup(runtimeDirectory = mkdtempSync(resolve(tmpdir(), "personal-sync-"))) {
  const audit = new InMemoryAgentAuditSink();
  const ingestion = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory, audit });
  return { runtimeDirectory, audit, ingestion };
}

describe("controlled Personal Knowledge synchronization", () => {
  it("validates dry runs without promotion, then promotes and skips a duplicate source commit", async () => {
    const context = await setup();
    const client = mockClient();
    const sync = new PersonalKnowledgeSynchronizationService({ ...context, client });
    const dryRun = await sync.synchronize({ commitSha: sourceCommit }, true);
    expect(dryRun).toMatchObject({ promotion: "dry-run", activeBefore: null, activeAfter: null });
    expect(context.ingestion.getActiveSnapshotInfo()).toBeNull();
    const promoted = await sync.synchronize({ commitSha: sourceCommit });
    expect(promoted).toMatchObject({ promotion: "promoted", validation: "passed" });
    const duplicate = await sync.synchronize({ commitSha: sourceCommit });
    expect(duplicate.promotion).toBe("skipped-duplicate");
    expect(client.downloads).toBe(2);
    expect(JSON.stringify(context.audit.list())).not.toContain("test-token");
  });

  it("restores an active snapshot after service restart", async () => {
    const context = await setup();
    const sync = new PersonalKnowledgeSynchronizationService({ ...context, client: mockClient() });
    await sync.synchronize({ commitSha: sourceCommit });
    const restored = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory: context.runtimeDirectory, audit: context.audit });
    expect(restored.getActiveSnapshotInfo()).toMatchObject({ sourceCommit, artifact: { workflowRunId: 71, artifactId: 91 } });
  });

  it("rejects source identity mismatch without replacing active", async () => {
    const context = await setup();
    const sync = new PersonalKnowledgeSynchronizationService({ ...context, client: mockClient({ sourceCommit: "f".repeat(40) }) });
    await expect(sync.synchronize({ commitSha: "f".repeat(40) })).rejects.toMatchObject({ code: "SOURCE_COMMIT_MISMATCH" });
    expect(context.ingestion.getActiveSnapshotInfo()).toBeNull();
    expect(sync.getStatus().lastFailureCode).toBe("SOURCE_COMMIT_MISMATCH");
  });

  it("rejects concurrent sync and rollback using a filesystem lock", async () => {
    const context = await setup();
    writeFileSync(resolve(context.runtimeDirectory, "sync.lock"), JSON.stringify({ operationId: "active", operation: "sync", startedAt: new Date().toISOString(), processId: 1 }));
    const sync = new PersonalKnowledgeSynchronizationService({ ...context, client: mockClient() });
    await expect(sync.synchronize({ commitSha: sourceCommit })).rejects.toMatchObject({ code: "SYNC_IN_PROGRESS" });
    await expect(sync.rollback()).rejects.toMatchObject({ code: "SYNC_IN_PROGRESS" });
  });

  it("recovers a lock only after the explicit stale threshold", async () => {
    const context = await setup();
    writeFileSync(resolve(context.runtimeDirectory, "sync.lock"), JSON.stringify({ operationId: "stale", operation: "sync", startedAt: "2026-07-30T00:00:00.000Z", processId: 1 }));
    const now = () => new Date("2026-07-30T02:00:00.000Z");
    const sync = new PersonalKnowledgeSynchronizationService({ ...context, client: mockClient(), now, staleLockMs: 60 * 60 * 1000, isProcessAlive: () => false });
    expect((await sync.synchronize({ commitSha: sourceCommit }, true)).promotion).toBe("dry-run");
    expect(context.audit.list().map((event) => event.action)).toContain("snapshot_sync_stale_lock_recovered");
  });

  it("does not recover an old lock while its owning process is still alive", async () => {
    const context = await setup();
    writeFileSync(resolve(context.runtimeDirectory, "sync.lock"), JSON.stringify({ operationId: "active-old", operation: "sync", startedAt: "2026-07-30T00:00:00.000Z", processId: 42 }));
    const sync = new PersonalKnowledgeSynchronizationService({
      ...context,
      client: mockClient(),
      now: () => new Date("2026-07-30T02:00:00.000Z"),
      staleLockMs: 60 * 60 * 1000,
      isProcessAlive: (processId) => processId === 42,
    });
    await expect(sync.synchronize({ commitSha: sourceCommit }, true)).rejects.toMatchObject({ code: "SYNC_IN_PROGRESS" });
    expect(readFileSync(resolve(context.runtimeDirectory, "sync.lock"), "utf8")).toContain("active-old");
  });

  it("falls back to a validated previous snapshot when active storage is damaged", async () => {
    const context = await setup();
    await context.ingestion.ingestCandidate({ artifactDirectory: fixture });
    const current = context.ingestion.getActiveSnapshotInfo()!;
    const pointer = readFileSync(resolve(context.runtimeDirectory, "active.json"), "utf8");
    writeFileSync(resolve(context.runtimeDirectory, "previous", "validated.json"), pointer);
    writeFileSync(resolve(context.runtimeDirectory, "active.json"), "{invalid json");
    const restored = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory: context.runtimeDirectory, audit: context.audit });
    expect(restored.getActiveSnapshotInfo()?.contentHash).toBe(current.contentHash);
  });
});
