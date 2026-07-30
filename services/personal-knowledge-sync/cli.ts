import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgentAuditEvent } from "../../packages/knowledge-contracts/src/index";
import type { AgentAuditSink } from "../../packages/agent-core/src/index";
import { GitHubPersonalKnowledgeArtifactClient, type PersonalKnowledgeArtifactSelector } from "../../packages/personal-knowledge-artifact-client/src/index";
import { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";

const args = process.argv.slice(2);
const selector: PersonalKnowledgeArtifactSelector = {
  commitSha: option("--commit"),
  workflowRunId: integerOption("--run-id"),
  artifactId: integerOption("--artifact-id"),
};
const dryRun = args.includes("--dry-run");
const runtimeDirectory = resolve(process.env.MKG_PERSONAL_KNOWLEDGE_RUNTIME_DIR ?? ".data/personal-knowledge");
const audit = createJsonlAuditSink(resolve(runtimeDirectory, "audit/events.jsonl"));
const ingestion = await PersonalKnowledgeSnapshotIngestionService.create({ runtimeDirectory, audit });
const client = new GitHubPersonalKnowledgeArtifactClient({
  token: required("PERSONAL_KNOWLEDGE_GITHUB_TOKEN"),
  owner: required("PERSONAL_KNOWLEDGE_GITHUB_OWNER"),
  repository: required("PERSONAL_KNOWLEDGE_GITHUB_REPOSITORY"),
  workflow: required("PERSONAL_KNOWLEDGE_WORKFLOW"),
});
const synchronization = new PersonalKnowledgeSynchronizationService({ runtimeDirectory, ingestion, client, audit });
const result = await synchronization.synchronize(selector, dryRun);
console.log(JSON.stringify({
  resolvedRepository: `${result.artifact.owner}/${result.artifact.repository}`,
  sourceCommit: result.artifact.sourceCommit,
  workflowRunId: result.artifact.workflowRunId,
  artifactId: result.artifact.artifactId,
  artifactName: result.artifact.artifactName,
  downloadedBytes: result.downloadedBytes,
  archiveSha256: result.archiveSha256,
  validation: result.validation,
  promotion: result.promotion,
  activeSnapshotBefore: result.activeBefore,
  activeSnapshotAfter: result.activeAfter,
}, null, 2));

function option(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}

function integerOption(name: string): number | undefined {
  const value = option(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} requires a positive integer.`);
  return parsed;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function createJsonlAuditSink(path: string): AgentAuditSink {
  mkdirSync(dirname(path), { recursive: true });
  return {
    async append(event: AgentAuditEvent): Promise<void> {
      appendFileSync(path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
    },
  };
}
