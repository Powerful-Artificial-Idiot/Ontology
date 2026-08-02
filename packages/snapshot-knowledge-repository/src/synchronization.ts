import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentAuditEvent } from "../../knowledge-contracts/src/index";
import type { AgentAuditSink } from "../../agent-core/src/index";
import type { DownloadedPersonalKnowledgeArtifact, GitHubPersonalKnowledgeArtifactClient, PersonalKnowledgeArtifactSelector } from "../../personal-knowledge-artifact-client/src/index";
import { loadPersonalKnowledgeArtifact } from "./artifact";
import { PersonalKnowledgeSnapshotIngestionService, type ActivePersonalKnowledgeSnapshotInfo } from "./ingestion";
import { validatePersonalKnowledgeSmokeQuery } from "./query";

export type PersonalKnowledgeSyncState = {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureCode?: string;
  inProgress: boolean;
  operationId?: string;
};

export type PersonalKnowledgeSyncResult = {
  operationId: string;
  dryRun: boolean;
  skipped: boolean;
  downloadedBytes: number;
  archiveSha256: string;
  validation: "passed";
  promotion: "promoted" | "dry-run" | "skipped-duplicate";
  activeBefore: ActivePersonalKnowledgeSnapshotInfo | null;
  activeAfter: ActivePersonalKnowledgeSnapshotInfo | null;
  artifact: DownloadedPersonalKnowledgeArtifact["identity"];
};

export class PersonalKnowledgeSynchronizationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PersonalKnowledgeSynchronizationError";
  }
}

export class PersonalKnowledgeSynchronizationService {
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly now: () => Date;
  private readonly staleLockMs: number;
  private state: PersonalKnowledgeSyncState;

  constructor(
    private readonly options: {
      runtimeDirectory: string;
      ingestion: PersonalKnowledgeSnapshotIngestionService;
      client: Pick<GitHubPersonalKnowledgeArtifactClient, "resolve" | "download">;
      audit: AgentAuditSink;
      now?: () => Date;
      staleLockMs?: number;
      isProcessAlive?: (processId: number) => boolean;
    },
  ) {
    mkdirSync(options.runtimeDirectory, { recursive: true });
    this.statePath = resolve(options.runtimeDirectory, "sync-state.json");
    this.lockPath = resolve(options.runtimeDirectory, "sync.lock");
    this.now = options.now ?? (() => new Date());
    this.staleLockMs = options.staleLockMs ?? 60 * 60 * 1000;
    if (this.staleLockMs < 60_000) throw new Error("Personal Knowledge stale lock threshold must be at least one minute.");
    this.state = this.readState();
    this.state.inProgress = existsSync(this.lockPath) && !this.isStaleLock();
  }

  getStatus(): PersonalKnowledgeSyncState {
    return { ...this.state, inProgress: existsSync(this.lockPath) && !this.isStaleLock() };
  }

  async synchronize(selector: PersonalKnowledgeArtifactSelector, dryRun = false): Promise<PersonalKnowledgeSyncResult> {
    return this.withLock("sync", async (operationId) => {
      const activeBefore = this.options.ingestion.getActiveSnapshotInfo();
      this.updateState({ inProgress: true, operationId, lastAttemptAt: this.now().toISOString(), lastFailureCode: undefined });
      await this.audit("snapshot_sync_started", "completed", operationId, { dryRun });
      let download: DownloadedPersonalKnowledgeArtifact | undefined;
      try {
        const resolved = await this.options.client.resolve(selector);
        await this.audit("remote_artifact_resolved", "completed", operationId, {
          workflowRunId: resolved.workflowRunId,
          artifactId: resolved.artifactId,
          sourceCommit: resolved.sourceCommit,
        });
        if (!dryRun && activeBefore?.sourceCommit === resolved.sourceCommit) {
          this.updateState({ inProgress: false, operationId: undefined, lastSuccessAt: this.now().toISOString() });
          await this.audit("snapshot_sync_skipped", "completed", operationId, { reason: "duplicate-source-commit", sourceCommit: resolved.sourceCommit });
          return {
            operationId,
            dryRun,
            skipped: true,
            downloadedBytes: 0,
            archiveSha256: activeBefore.artifact?.archiveSha256 ?? "",
            validation: "passed",
            promotion: "skipped-duplicate",
            activeBefore,
            activeAfter: activeBefore,
            artifact: activeBefore.artifact ?? { ...resolved, archiveSha256: "" },
          };
        }
        download = await this.options.client.download(resolved);
        await this.audit("remote_artifact_downloaded", "completed", operationId, { artifactId: download.identity.artifactId, downloadedBytes: download.downloadedBytes, archiveSha256: download.identity.archiveSha256 });
        const candidate = loadPersonalKnowledgeArtifact({ artifactDirectory: download.artifactDirectory });
        if (candidate.snapshot.sourceCommit !== download.identity.sourceCommit || candidate.manifest.sourceCommit !== download.identity.sourceCommit) throw new PersonalKnowledgeSynchronizationError("SOURCE_COMMIT_MISMATCH", "Artifact content source commit does not match the immutable workflow identity.");
        try {
          await validatePersonalKnowledgeSmokeQuery(candidate.repository);
        } catch {
          throw new PersonalKnowledgeSynchronizationError("SMOKE_QUERY_FAILED", "Candidate repository smoke query or citation validation failed.");
        }
        if (dryRun) {
          this.updateState({ inProgress: false, operationId: undefined, lastSuccessAt: this.now().toISOString() });
          await this.audit("snapshot_sync_dry_run_completed", "completed", operationId, { contentHash: candidate.snapshot.contentHash });
          return { operationId, dryRun, skipped: false, downloadedBytes: download.downloadedBytes, archiveSha256: download.identity.archiveSha256, validation: "passed", promotion: "dry-run", activeBefore, activeAfter: activeBefore, artifact: download.identity };
        }
        const activeAfter = await this.options.ingestion.ingestCandidate({ artifactDirectory: download.artifactDirectory }, download.identity);
        this.updateState({ inProgress: false, operationId: undefined, lastSuccessAt: this.now().toISOString() });
        await this.postCommitAudit("snapshot_sync_completed", operationId, { contentHash: activeAfter.contentHash, sourceCommit: download.identity.sourceCommit });
        return { operationId, dryRun, skipped: false, downloadedBytes: download.downloadedBytes, archiveSha256: download.identity.archiveSha256, validation: "passed", promotion: "promoted", activeBefore, activeAfter, artifact: download.identity };
      } catch (error) {
        const code = synchronizationErrorCode(error);
        this.updateState({ inProgress: false, operationId: undefined, lastFailureCode: code });
        await this.audit("snapshot_sync_failed", "failed", operationId, { failureCode: code });
        throw error;
      } finally {
        download?.cleanup();
      }
    });
  }

  async rollback(): Promise<ActivePersonalKnowledgeSnapshotInfo> {
    return this.withLock("rollback", async (operationId) => {
      await this.audit("snapshot_sync_rollback_started", "completed", operationId);
      const result = await this.options.ingestion.rollbackToPrevious();
      await this.postCommitAudit("snapshot_sync_rollback_completed", operationId, { contentHash: result.contentHash });
      return result;
    });
  }

  private async withLock<T>(operation: "sync" | "rollback", callback: (operationId: string) => Promise<T>): Promise<T> {
    const operationId = `personal-${operation}.${randomUUID()}`;
    await this.recoverStaleLock();
    let descriptor: number;
    try {
      descriptor = openSync(this.lockPath, "wx", 0o600);
      writeFileSync(descriptor, `${JSON.stringify({ operationId, operation, startedAt: this.now().toISOString(), processId: process.pid })}\n`);
      closeSync(descriptor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PersonalKnowledgeSynchronizationError("SYNC_IN_PROGRESS", "A Personal Knowledge synchronization or rollback is already in progress.");
      throw error;
    }
    try {
      return await callback(operationId);
    } finally {
      if (existsSync(this.lockPath)) unlinkSync(this.lockPath);
      if (this.state.inProgress) this.updateState({ inProgress: false, operationId: undefined });
    }
  }

  private async recoverStaleLock(): Promise<void> {
    if (!existsSync(this.lockPath) || !this.isStaleLock()) return;
    const staleName = resolve(this.options.runtimeDirectory, `sync.lock.stale.${this.now().toISOString().replace(/[:.]/g, "-")}.${randomUUID()}`);
    renameSync(this.lockPath, staleName);
    await this.audit("snapshot_sync_stale_lock_recovered", "completed", `personal-lock.${randomUUID()}`, { staleThresholdMs: this.staleLockMs });
  }

  private isStaleLock(): boolean {
    try {
      const lock = JSON.parse(readFileSync(this.lockPath, "utf8")) as { startedAt?: string; processId?: number };
      const startedAt = Date.parse(lock.startedAt ?? "");
      if (!Number.isFinite(startedAt) || this.now().getTime() - startedAt <= this.staleLockMs) return false;
      if (!Number.isSafeInteger(lock.processId) || Number(lock.processId) < 1) return false;
      return !(this.options.isProcessAlive ?? isProcessAlive)(Number(lock.processId));
    } catch {
      return false;
    }
  }

  private readState(): PersonalKnowledgeSyncState {
    if (!existsSync(this.statePath)) return { inProgress: false };
    try {
      return { ...JSON.parse(readFileSync(this.statePath, "utf8")) as PersonalKnowledgeSyncState, inProgress: false };
    } catch {
      return { inProgress: false, lastFailureCode: "SYNC_STATE_INVALID" };
    }
  }

  private updateState(patch: Partial<PersonalKnowledgeSyncState>): void {
    this.state = { ...this.state, ...patch };
    for (const key of Object.keys(this.state) as Array<keyof PersonalKnowledgeSyncState>) if (this.state[key] === undefined) delete this.state[key];
    const temporary = `${this.statePath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.statePath);
  }

  private async audit(action: string, outcome: AgentAuditEvent["outcome"], traceId: string, metadata: AgentAuditEvent["metadata"] = {}): Promise<void> {
    await this.options.audit.append({ id: `audit.personal-sync.${randomUUID()}`, traceId, actorId: "personal-knowledge-sync", action, resourceIds: ["domain.personal-knowledge"], outcome, occurredAt: this.now().toISOString(), metadata });
  }

  private async postCommitAudit(action: string, traceId: string, metadata: AgentAuditEvent["metadata"]): Promise<void> {
    try {
      await this.audit(action, "completed", traceId, metadata);
    } catch {
      await this.audit("snapshot_sync_post_commit_audit_degraded", "failed", traceId, { action }).catch(() => undefined);
    }
  }
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function synchronizationErrorCode(error: unknown): string {
  if (error instanceof PersonalKnowledgeSynchronizationError) return error.code;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return "SYNC_FAILED";
}
