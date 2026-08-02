import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgentAuditEvent } from "../../knowledge-contracts/src/index";
import type { AgentAuditSink } from "../../agent-core/src/index";
import { SnapshotKnowledgeRepository } from "./index";
import {
  CHECKSUMS_PATH,
  loadPersonalKnowledgeArtifact,
  MANIFEST_PATH,
  SCHEMA_PATH,
  SNAPSHOT_PATH,
  type PersonalKnowledgeArtifactSource,
} from "./artifact";
import { validatePersonalKnowledgeSmokeQuery } from "./query";

export type ActivePersonalKnowledgeSnapshotInfo = {
  schemaVersion: string;
  sourceCommit?: string;
  contentHash: string;
  objectCount: number;
  relationCount: number;
  loadedAt: string;
  artifact?: SnapshotArtifactIdentity;
};

export type SnapshotArtifactIdentity = {
  owner: string;
  repository: string;
  workflowRunId: number;
  artifactId: number;
  artifactName: string;
  sourceCommit: string;
  createdAt: string;
  archiveSha256: string;
};

type ActivePointer = ActivePersonalKnowledgeSnapshotInfo & { versionDirectory: string };

export type PersonalKnowledgeIngestionOptions = {
  runtimeDirectory: string;
  audit: AgentAuditSink;
  now?: () => Date;
  additionalSmokeQuery?: (repository: SnapshotKnowledgeRepository) => void | Promise<void>;
  writeActivePointer?: (path: string, value: ActivePointer) => void;
};

export class PersonalKnowledgeSnapshotIngestionService {
  private active: { info: ActivePersonalKnowledgeSnapshotInfo; repository: SnapshotKnowledgeRepository } | null = null;
  private readonly now: () => Date;

  private constructor(private readonly options: PersonalKnowledgeIngestionOptions) {
    this.now = options.now ?? (() => new Date());
  }

  static async create(options: PersonalKnowledgeIngestionOptions): Promise<PersonalKnowledgeSnapshotIngestionService> {
    const service = new PersonalKnowledgeSnapshotIngestionService(options);
    ["candidates", "versions", "previous"].forEach((name) => mkdirSync(resolve(options.runtimeDirectory, name), { recursive: true }));
    for (const name of readdirSync(resolve(options.runtimeDirectory, "candidates"))) rmSync(resolve(options.runtimeDirectory, "candidates", name), { recursive: true, force: true });
    await service.restoreActiveWithRecovery();
    return service;
  }

  getActiveSnapshotInfo(): ActivePersonalKnowledgeSnapshotInfo | null {
    return this.active ? { ...this.active.info } : null;
  }

  getActiveRepository(): SnapshotKnowledgeRepository | null {
    return this.active?.repository ?? null;
  }

  listPreviousSnapshots(): ActivePersonalKnowledgeSnapshotInfo[] {
    return readdirSync(resolve(this.options.runtimeDirectory, "previous"))
      .filter((name) => name.endsWith(".json"))
      .sort().reverse()
      .map((name) => {
        const pointer = JSON.parse(readFileSync(resolve(this.options.runtimeDirectory, "previous", name), "utf8")) as ActivePointer;
        validatePointer(pointer);
        return pointer;
      })
      .map(({ versionDirectory: _versionDirectory, ...info }) => info);
  }

  async ingestCandidate(source: PersonalKnowledgeArtifactSource, artifactIdentity?: SnapshotArtifactIdentity): Promise<ActivePersonalKnowledgeSnapshotInfo> {
    const traceId = `personal-snapshot.${randomUUID()}`;
    await this.audit("snapshot_candidate_received", "completed", traceId);
    try {
      const artifact = loadPersonalKnowledgeArtifact(source);
      await this.audit("snapshot_validation_passed", "completed", traceId, { contentHash: artifact.snapshot.contentHash });
      await this.defaultSmokeQuery(artifact.repository);
      await this.options.additionalSmokeQuery?.(artifact.repository);
      const versionDirectory = resolve(this.options.runtimeDirectory, "versions", artifact.snapshot.contentHash);
      if (!existsSync(versionDirectory)) this.persistVersion(versionDirectory, artifact.rootDirectory);
      const persistedArtifact = loadPersonalKnowledgeArtifact({ artifactDirectory: versionDirectory });
      if (persistedArtifact.snapshot.contentHash !== artifact.snapshot.contentHash) throw new Error("Persisted Personal Knowledge version does not match the validated candidate.");
      await this.defaultSmokeQuery(persistedArtifact.repository);
      await this.options.additionalSmokeQuery?.(persistedArtifact.repository);
      const loadedAt = this.now().toISOString();
      const pointer: ActivePointer = {
        schemaVersion: artifact.snapshot.schemaVersion,
        sourceCommit: artifact.snapshot.sourceCommit,
        contentHash: artifact.snapshot.contentHash,
        objectCount: artifact.snapshot.objects.length,
        relationCount: artifact.snapshot.relations.length,
        loadedAt,
        artifact: artifactIdentity,
        versionDirectory: artifact.snapshot.contentHash,
      };
      const previous = this.readActivePointer();
      if (previous && previous.contentHash !== pointer.contentHash) this.persistPrevious(previous);
      this.writePointer(pointer);
      this.active = { info: withoutDirectory(pointer), repository: persistedArtifact.repository };
      await this.postCommitAudit("snapshot_promoted", traceId, { contentHash: pointer.contentHash });
      return { ...this.active.info };
    } catch (error) {
      await this.audit("snapshot_validation_failed", "failed", traceId, { reason: safeReason(error) });
      await this.audit("snapshot_rejected", "failed", traceId, { reason: safeReason(error) });
      throw error;
    }
  }

  async rollbackToPrevious(): Promise<ActivePersonalKnowledgeSnapshotInfo> {
    const traceId = `personal-rollback.${randomUUID()}`;
    await this.audit("snapshot_rollback_started", "completed", traceId);
    const files = readdirSync(resolve(this.options.runtimeDirectory, "previous")).filter((name) => name.endsWith(".json")).sort().reverse();
    if (!files.length) throw new Error("No validated previous Personal Knowledge Snapshot is available.");
    const previousPath = resolve(this.options.runtimeDirectory, "previous", files[0]);
    const target = JSON.parse(readFileSync(previousPath, "utf8")) as ActivePointer;
    validatePointer(target);
    try {
      const versionRoot = resolve(this.options.runtimeDirectory, "versions", target.versionDirectory);
      const artifact = loadPersonalKnowledgeArtifact({ artifactDirectory: versionRoot });
      await this.defaultSmokeQuery(artifact.repository);
      await this.options.additionalSmokeQuery?.(artifact.repository);
      const current = this.readActivePointer();
      if (current) this.persistPrevious(current);
      const pointer = { ...target, loadedAt: this.now().toISOString() };
      this.writePointer(pointer);
      this.active = { info: withoutDirectory(pointer), repository: artifact.repository };
      unlinkSync(previousPath);
      await this.postCommitAudit("snapshot_rollback_completed", traceId, { contentHash: pointer.contentHash });
      return { ...this.active.info };
    } catch (error) {
      await this.audit("snapshot_rejected", "failed", traceId, { reason: safeReason(error) });
      throw error;
    }
  }

  private async restoreActiveWithRecovery(): Promise<void> {
    let pointer: ActivePointer | null = null;
    try {
      pointer = this.readActivePointer();
      if (!pointer) return;
      const artifact = await this.loadVersion(pointer);
      this.active = { info: withoutDirectory(pointer), repository: artifact };
      return;
    } catch (error) {
      await this.audit("snapshot_recovery_started", "failed", `personal-recovery.${randomUUID()}`, { reason: safeReason(error) });
    }
    const previousFiles = readdirSync(resolve(this.options.runtimeDirectory, "previous")).filter((name) => name.endsWith(".json")).sort().reverse();
    for (const name of previousFiles) {
      try {
        const previous = JSON.parse(readFileSync(resolve(this.options.runtimeDirectory, "previous", name), "utf8")) as ActivePointer;
        validatePointer(previous);
        const repository = await this.loadVersion(previous);
        const recovered = { ...previous, loadedAt: this.now().toISOString() };
        this.writePointer(recovered);
        this.active = { info: withoutDirectory(recovered), repository };
        await this.audit("snapshot_recovery_completed", "completed", `personal-recovery.${randomUUID()}`, { contentHash: recovered.contentHash });
        return;
      } catch {
        continue;
      }
    }
    this.active = null;
    await this.audit("snapshot_recovery_failed", "failed", `personal-recovery.${randomUUID()}`, { previousCandidates: previousFiles.length });
  }

  private async loadVersion(pointer: ActivePointer): Promise<SnapshotKnowledgeRepository> {
    const artifact = loadPersonalKnowledgeArtifact({ artifactDirectory: resolve(this.options.runtimeDirectory, "versions", pointer.versionDirectory) });
    await this.defaultSmokeQuery(artifact.repository);
    await this.options.additionalSmokeQuery?.(artifact.repository);
    if (artifact.snapshot.contentHash !== pointer.contentHash) throw new Error("Active Personal Knowledge pointer content hash mismatch.");
    return artifact.repository;
  }

  private defaultSmokeQuery(repository: SnapshotKnowledgeRepository): Promise<void> {
    return validatePersonalKnowledgeSmokeQuery(repository);
  }

  private persistVersion(versionDirectory: string, sourceRoot: string): void {
    const temporary = resolve(this.options.runtimeDirectory, "candidates", `${randomUUID()}.tmp`);
    try {
      for (const path of [SNAPSHOT_PATH, MANIFEST_PATH, CHECKSUMS_PATH, SCHEMA_PATH]) {
        const target = resolve(temporary, path);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(resolve(sourceRoot, path), target);
      }
      renameSync(temporary, versionDirectory);
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  private readActivePointer(): ActivePointer | null {
    const path = resolve(this.options.runtimeDirectory, "active.json");
    if (!existsSync(path)) return null;
    const pointer = JSON.parse(readFileSync(path, "utf8")) as ActivePointer;
    validatePointer(pointer);
    return pointer;
  }

  private writePointer(pointer: ActivePointer): void {
    const path = resolve(this.options.runtimeDirectory, "active.json");
    if (this.options.writeActivePointer) return this.options.writeActivePointer(path, pointer);
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  }

  private persistPrevious(pointer: ActivePointer): void {
    const name = `${this.now().toISOString().replace(/:/g, "-")}-${pointer.contentHash}.json`;
    const path = resolve(this.options.runtimeDirectory, "previous", name);
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  }

  private async audit(action: string, outcome: AgentAuditEvent["outcome"], traceId: string, metadata: AgentAuditEvent["metadata"] = {}): Promise<void> {
    await this.options.audit.append({
      id: `audit.personal.${randomUUID()}`,
      traceId,
      actorId: "personal-knowledge-ingestion",
      action,
      resourceIds: ["domain.personal-knowledge"],
      outcome,
      occurredAt: this.now().toISOString(),
      metadata,
    });
  }

  private async postCommitAudit(action: string, traceId: string, metadata: AgentAuditEvent["metadata"]): Promise<void> {
    try {
      await this.audit(action, "completed", traceId, metadata);
    } catch (error) {
      await this.audit("snapshot_post_commit_audit_degraded", "failed", traceId, { action, reason: safeReason(error) }).catch(() => undefined);
    }
  }
}

function withoutDirectory(pointer: ActivePointer): ActivePersonalKnowledgeSnapshotInfo {
  return {
    schemaVersion: pointer.schemaVersion,
    sourceCommit: pointer.sourceCommit,
    contentHash: pointer.contentHash,
    objectCount: pointer.objectCount,
    relationCount: pointer.relationCount,
    loadedAt: pointer.loadedAt,
    artifact: pointer.artifact ? { ...pointer.artifact } : undefined,
  };
}

function safeReason(error: unknown): string {
  return (error instanceof Error ? error.message : "unknown error")
    .replace(/\/(?:Users|home|opt|var|private|tmp)(?:\/[^\s:]+)+/gu, "[path]")
    .replace(/[A-Za-z]:\\[^\s]+/gu, "[path]")
    .slice(0, 240);
}

function validatePointer(pointer: ActivePointer): void {
  if (!/^[a-f0-9]{64}$/u.test(pointer.contentHash) || pointer.versionDirectory !== pointer.contentHash) throw new Error("Personal Knowledge pointer version identity is invalid.");
  if (!/^\d+\.\d+\.\d+$/u.test(pointer.schemaVersion) || !Number.isSafeInteger(pointer.objectCount) || pointer.objectCount < 0 || !Number.isSafeInteger(pointer.relationCount) || pointer.relationCount < 0) throw new Error("Personal Knowledge pointer metadata is invalid.");
  if (pointer.sourceCommit !== undefined && !/^[a-f0-9]{40}$/u.test(pointer.sourceCommit)) throw new Error("Personal Knowledge pointer source commit is invalid.");
  if (pointer.artifact && (pointer.artifact.sourceCommit !== pointer.sourceCommit || !Number.isSafeInteger(pointer.artifact.workflowRunId) || pointer.artifact.workflowRunId < 1 || !Number.isSafeInteger(pointer.artifact.artifactId) || pointer.artifact.artifactId < 1 || !/^[a-f0-9]{64}$/u.test(pointer.artifact.archiveSha256))) throw new Error("Personal Knowledge pointer artifact identity is invalid.");
}
