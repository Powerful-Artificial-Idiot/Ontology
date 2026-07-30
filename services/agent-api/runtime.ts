import { resolve } from "node:path";
import {
  InMemoryAgentRunEventStore,
  InMemoryAgentRunStore,
  DeterministicScenarioSemanticParser,
  DeterministicEvidenceAnswerComposer,
  InMemoryCanonicalDocumentRetriever,
  HybridSemanticParser,
  HybridEvidenceAnswerComposer,
  LlmEvidenceAnswerComposer,
  LlmSemanticParser,
  RepositoryGraphRetriever,
  StrictCitationValidator,
  SystemAgentClock,
  createDeterministicAgentClient,
  type AnswerComposer,
  type AnswerComposerMode,
  type DocumentEvidenceRetriever,
  type SemanticParser,
  type SemanticParserMode,
} from "../../packages/agent-core/src/index";
import { Neo4jKnowledgeRepository, type Neo4jKnowledgeRepositoryOptions } from "../../packages/neo4j-repository/src/index";
import { MockKnowledgeRepository } from "../../src/repositories/MockKnowledgeRepository";
import type { AgentApiRuntime } from "./app";
import {
  FileAgentAuditStore,
  FileAgentRunEventStore,
  FileAgentRunStore,
  FileAgentSessionStore,
  FileAgentStore,
  FileAgentTurnStore,
} from "./persistentStore";
import { AgentTurnRunService } from "./turnRunService";
import { OpenAiResponsesSemanticProvider } from "./openAiSemanticProvider";
import { OpenAiResponsesAnswerProvider } from "./openAiAnswerProvider";
import { createDefaultGovernedDocumentRetriever } from "./governedDocumentEvidence";
import { InMemoryAgentTelemetrySink, LocalJsonlAgentTelemetrySink, RedactingAgentTelemetrySink, type AgentTelemetrySink } from "../../packages/agent-evaluation/src/index";
import { DeepSeekSemanticProvider } from "./deepSeekSemanticProvider";
import { DeepSeekAnswerProvider } from "./deepSeekAnswerProvider";
import { isDeepSeekModel, type DeepSeekModel } from "./deepSeekChatCompletionsClient";
import { AuthorizationAwareCitationValidator, AuthorizedGraphRetriever } from "../../packages/agent-security/src/index";
import { createAgentApiSecurity } from "./security";
import { validateAgentDeploymentConfiguration } from "./deploymentConfig";
import { runtimeDataPath } from "../runtimePaths";
import { createKnowledgeAuthoringRuntime } from "../knowledge-authoring-api/runtime";
import { PublishedKnowledgeOverlayRepository, type InspectableKnowledgeAuthoringPublicationStore } from "../../packages/knowledge-authoring/src/index";
import { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import { PersonalKnowledgeQueryService } from "../../packages/snapshot-knowledge-repository/src/query";
import { createPersonalKnowledgeApiHandler } from "../personal-knowledge-api/handler";
import { GitHubPersonalKnowledgeArtifactClient } from "../../packages/personal-knowledge-artifact-client/src/index";
import { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";

export type AgentKnowledgeRepositoryMode = "mock" | "neo4j";
export type AgentDocumentEvidenceMode = "canonical" | "governed";
export type AgentLlmProviderType = "openai-responses" | "deepseek-chat-completions";

export type ConfiguredAgentApiRuntime = AgentApiRuntime & {
  close(): Promise<void>;
};

export function createInMemoryAgentApiRuntime(): AgentApiRuntime {
  const clock = new SystemAgentClock();
  const repository = new MockKnowledgeRepository();
  const security = createAgentApiSecurity({ MKG_AGENT_AUTH_MODE: "disabled" });
  const authoring = createKnowledgeAuthoringRuntime({ repository, security, persistence: "memory", publicationTarget: "mock" });
  const readableRepository = new PublishedKnowledgeOverlayRepository(repository, async () => {
    const publication = (await authoring).publication as InspectableKnowledgeAuthoringPublicationStore;
    return publication.listPublished();
  });
  const core = createDeterministicAgentClient(clock, {
    graphRetriever: new AuthorizedGraphRetriever(new RepositoryGraphRetriever(readableRepository), security.authorizer),
    documentRetriever: createDefaultGovernedDocumentRetriever(),
    citationValidator: new AuthorizationAwareCitationValidator(new StrictCitationValidator(), security.authorizer),
  });
  const runs = new InMemoryAgentRunStore();
  const runEvents = new InMemoryAgentRunEventStore();
  const telemetry = new RedactingAgentTelemetrySink(new InMemoryAgentTelemetrySink());
  const runtime: AgentApiRuntime = {
    ...core,
    runs,
    runEvents,
    runService: new AgentTurnRunService({ client: core.client, runs, events: runEvents, telemetry }),
    knowledgeRepositoryType: "mock",
    persistenceType: "in-memory",
    semanticParserMode: "deterministic",
    answerComposerMode: "template",
    documentEvidenceMode: "governed",
    security,
  };
  runtime.authoringHandler = async (request, response, traceId) => (await authoring).handler(request, response, traceId);
  return runtime;
}

export async function createConfiguredAgentApiRuntime(environment: NodeJS.ProcessEnv = process.env): Promise<ConfiguredAgentApiRuntime> {
  const deployment = await validateAgentDeploymentConfiguration(environment);
  const mode = parseRepositoryMode(environment.MKG_AGENT_KNOWLEDGE_MODE);
  const clock = new SystemAgentClock();
  const telemetry = telemetryFromEnvironment(environment, deployment.dataDirectory);
  const security = createAgentApiSecurity(environment);
  const semantic = semanticParserFromEnvironment(environment, telemetry);
  const answer = answerComposerFromEnvironment(environment, telemetry);
  const documentMode = parseDocumentEvidenceMode(environment.MKG_AGENT_DOCUMENT_MODE);
  let documentRetriever: DocumentEvidenceRetriever;
  if (documentMode === "governed") {
    const governed = createDefaultGovernedDocumentRetriever(environment);
    const ingestion = await governed.getIngestionResult();
    if (ingestion.rejectedDocumentIds.length || ingestion.issues.length) {
      throw new Error(`Governed document registry validation failed: ${JSON.stringify(ingestion.issues)}`);
    }
    documentRetriever = governed;
  } else {
    documentRetriever = new InMemoryCanonicalDocumentRetriever();
  }
  const repository = mode === "neo4j"
    ? new Neo4jKnowledgeRepository(neo4jOptionsFromEnvironment(environment))
    : new MockKnowledgeRepository();
  if (repository instanceof Neo4jKnowledgeRepository) {
    try {
      await repository.verifyConnectivity();
    } catch (error) {
      await repository.close();
      throw new Error(`Neo4j repository connectivity check failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  const persistenceMode = environment.MKG_AGENT_STORE_MODE === "memory" ? "in-memory" : "file";
  const persistentStore = persistenceMode === "file"
    ? new FileAgentStore(runtimeDataPath(environment, "agent-store.json", environment.MKG_AGENT_STORE_PATH))
    : undefined;
  await persistentStore?.initialize();
  const sessions = persistentStore ? new FileAgentSessionStore(persistentStore) : undefined;
  const turns = persistentStore ? new FileAgentTurnStore(persistentStore) : undefined;
  const audit = persistentStore ? new FileAgentAuditStore(persistentStore) : undefined;
  const authoring = await createKnowledgeAuthoringRuntime({ repository, security, environment, persistence: persistenceMode === "file" ? "file" : "memory", publicationTarget: mode });
  const readableRepository = mode === "mock"
    ? new PublishedKnowledgeOverlayRepository(repository, () => (authoring.publication as InspectableKnowledgeAuthoringPublicationStore).listPublished())
    : repository;
  const core = createDeterministicAgentClient(
    clock,
    {
      graphRetriever: new AuthorizedGraphRetriever(new RepositoryGraphRetriever(readableRepository), security.authorizer),
      documentRetriever,
      semanticParser: semantic.parser,
      answerComposer: answer.composer,
      citationValidator: new AuthorizationAwareCitationValidator(new StrictCitationValidator(), security.authorizer),
    },
    { sessions, turns, audit },
  );
  const runs = persistentStore ? new FileAgentRunStore(persistentStore) : new InMemoryAgentRunStore();
  const runEvents = persistentStore ? new FileAgentRunEventStore(persistentStore) : new InMemoryAgentRunEventStore();
  const personalKnowledge = await PersonalKnowledgeSnapshotIngestionService.create({
    runtimeDirectory: resolve(environment.MKG_PERSONAL_KNOWLEDGE_RUNTIME_DIR ?? resolve(deployment.dataDirectory, "personal-knowledge")),
    audit: core.audit,
  });
  const personalArtifactDirectory = environment.MKG_PERSONAL_KNOWLEDGE_ARTIFACT_DIR;
  const personalSnapshotPath = environment.MKG_PERSONAL_KNOWLEDGE_SNAPSHOT_PATH;
  if (personalArtifactDirectory) await personalKnowledge.ingestCandidate({ artifactDirectory: personalArtifactDirectory });
  else if (personalSnapshotPath) await personalKnowledge.ingestCandidate({ snapshotPath: personalSnapshotPath });
  const personalQuery = new PersonalKnowledgeQueryService(personalKnowledge, core.audit);
  const remoteConfiguration = [environment.PERSONAL_KNOWLEDGE_GITHUB_TOKEN, environment.PERSONAL_KNOWLEDGE_GITHUB_OWNER, environment.PERSONAL_KNOWLEDGE_GITHUB_REPOSITORY, environment.PERSONAL_KNOWLEDGE_WORKFLOW];
  if (remoteConfiguration.some(Boolean) && !remoteConfiguration.every(Boolean)) throw new Error("Personal Knowledge GitHub synchronization configuration is incomplete.");
  if (remoteConfiguration.every(Boolean) && security.profile === "production" && !environment.PERSONAL_KNOWLEDGE_ADMIN_TOKEN) throw new Error("PERSONAL_KNOWLEDGE_ADMIN_TOKEN is required when production remote synchronization is configured.");
  const personalSynchronization = remoteConfiguration.every(Boolean)
    ? new PersonalKnowledgeSynchronizationService({
        runtimeDirectory: resolve(environment.MKG_PERSONAL_KNOWLEDGE_RUNTIME_DIR ?? resolve(deployment.dataDirectory, "personal-knowledge")),
        ingestion: personalKnowledge,
        client: new GitHubPersonalKnowledgeArtifactClient({
          token: environment.PERSONAL_KNOWLEDGE_GITHUB_TOKEN!,
          owner: environment.PERSONAL_KNOWLEDGE_GITHUB_OWNER!,
          repository: environment.PERSONAL_KNOWLEDGE_GITHUB_REPOSITORY!,
          workflow: environment.PERSONAL_KNOWLEDGE_WORKFLOW!,
        }),
        audit: core.audit,
      })
    : undefined;
  const usesLlm = semantic.mode !== "deterministic" || answer.mode !== "template";
  const timeoutMs = parsePositiveInteger(environment.MKG_AGENT_RUN_TIMEOUT_MS, usesLlm ? 60_000 : 10_000);
  return {
    ...core,
    runs,
    runEvents,
    runService: new AgentTurnRunService({ client: core.client, runs, events: runEvents, timeoutMs, telemetry }),
    timeoutMs,
    knowledgeRepositoryType: mode,
    persistenceType: persistenceMode,
    semanticParserMode: semantic.mode,
    answerComposerMode: answer.mode,
    documentEvidenceMode: documentMode,
    llmProviderType: semantic.providerType ?? answer.providerType,
    readiness: {
      dataDirectoryWritable: deployment.status.dataDirectoryWritable,
      neo4jReachable: mode === "neo4j",
      documentsVerified: documentMode === "governed",
      authenticationConfigured: deployment.status.authenticationConfigured,
      runtimePackagesAvailable: true,
    },
    security,
    authoringHandler: authoring.handler,
    personalKnowledge,
    personalKnowledgeHandler: createPersonalKnowledgeApiHandler({
      ingestion: personalKnowledge,
      query: personalQuery,
      security,
      audit: core.audit,
      synchronization: personalSynchronization,
      adminToken: environment.PERSONAL_KNOWLEDGE_ADMIN_TOKEN,
      publicQueryTimeoutMs: parsePositiveInteger(environment.MKG_PERSONAL_KNOWLEDGE_PUBLIC_QUERY_TIMEOUT_MS, 5_000),
      publicQueryRateLimit: parsePositiveInteger(environment.MKG_PERSONAL_KNOWLEDGE_PUBLIC_QUERY_RATE_LIMIT, 20),
    }),
    close: async () => {
      await authoring.close();
      if (repository instanceof Neo4jKnowledgeRepository) await repository.close();
    },
  };
}

export function answerComposerFromEnvironment(environment: NodeJS.ProcessEnv = process.env, telemetry?: AgentTelemetrySink): { mode: AnswerComposerMode; composer: AnswerComposer; providerType?: AgentLlmProviderType } {
  const mode = parseAnswerComposerMode(environment.MKG_AGENT_ANSWER_COMPOSER_MODE);
  const template = new DeterministicEvidenceAnswerComposer();
  if (mode === "template") return { mode, composer: template };
  const provider = environment.MKG_LLM_PROVIDER ?? "openai";
  const timeoutMs = parsePositiveInteger(environment.MKG_LLM_ANSWER_TIMEOUT_MS ?? environment.MKG_LLM_TIMEOUT_MS, 30_000);
  if (provider === "openai") {
    const apiKey = environment.MKG_OPENAI_API_KEY;
    const model = environment.MKG_LLM_ANSWER_MODEL ?? environment.MKG_LLM_MODEL;
    if (!apiKey) throw new Error("MKG_OPENAI_API_KEY is required when the answer composer mode uses an LLM.");
    if (!model) throw new Error("MKG_LLM_ANSWER_MODEL or MKG_LLM_MODEL is required when the answer composer mode uses an LLM.");
    const llm = new LlmEvidenceAnswerComposer(new OpenAiResponsesAnswerProvider({ apiKey, model, baseUrl: environment.MKG_OPENAI_BASE_URL, timeoutMs, telemetry }));
    return { mode, composer: mode === "hybrid" ? new HybridEvidenceAnswerComposer(template, llm) : llm, providerType: "openai-responses" };
  }
  if (provider === "deepseek") {
    const apiKey = environment.MKG_DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error("MKG_DEEPSEEK_API_KEY is required when the answer composer uses DeepSeek.");
    const model = deepSeekModel(environment.MKG_DEEPSEEK_ANSWER_MODEL ?? environment.MKG_DEEPSEEK_MODEL ?? "deepseek-v4-flash");
    const llm = new LlmEvidenceAnswerComposer(new DeepSeekAnswerProvider({ apiKey, model, baseUrl: environment.MKG_DEEPSEEK_BASE_URL, timeoutMs, telemetry }));
    return { mode, composer: mode === "hybrid" ? new HybridEvidenceAnswerComposer(template, llm) : llm, providerType: "deepseek-chat-completions" };
  }
  throw new Error(`Unsupported MKG_LLM_PROVIDER ${provider}. Use openai or deepseek.`);
}

export function semanticParserFromEnvironment(environment: NodeJS.ProcessEnv = process.env, telemetry?: AgentTelemetrySink): { mode: SemanticParserMode; parser: SemanticParser; providerType?: AgentLlmProviderType } {
  const mode = parseSemanticParserMode(environment.MKG_AGENT_SEMANTIC_PARSER_MODE);
  const deterministic = new DeterministicScenarioSemanticParser();
  if (mode === "deterministic") return { mode, parser: deterministic };
  const provider = environment.MKG_LLM_PROVIDER ?? "openai";
  const timeoutMs = parsePositiveInteger(environment.MKG_LLM_TIMEOUT_MS, 20_000);
  if (provider === "openai") {
    const apiKey = environment.MKG_OPENAI_API_KEY;
    const model = environment.MKG_LLM_MODEL;
    if (!apiKey) throw new Error("MKG_OPENAI_API_KEY is required when the semantic parser mode uses an LLM.");
    if (!model) throw new Error("MKG_LLM_MODEL is required when the semantic parser mode uses an LLM.");
    const llm = new LlmSemanticParser(new OpenAiResponsesSemanticProvider({ apiKey, model, baseUrl: environment.MKG_OPENAI_BASE_URL, timeoutMs, telemetry }));
    return { mode, parser: mode === "hybrid" ? new HybridSemanticParser(deterministic, llm) : llm, providerType: "openai-responses" };
  }
  if (provider === "deepseek") {
    const apiKey = environment.MKG_DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error("MKG_DEEPSEEK_API_KEY is required when the semantic parser uses DeepSeek.");
    const model = deepSeekModel(environment.MKG_DEEPSEEK_MODEL ?? "deepseek-v4-flash");
    const llm = new LlmSemanticParser(new DeepSeekSemanticProvider({ apiKey, model, baseUrl: environment.MKG_DEEPSEEK_BASE_URL, timeoutMs, telemetry }));
    return { mode, parser: mode === "hybrid" ? new HybridSemanticParser(deterministic, llm) : llm, providerType: "deepseek-chat-completions" };
  }
  throw new Error(`Unsupported MKG_LLM_PROVIDER ${provider}. Use openai or deepseek.`);
}

function deepSeekModel(value: string): DeepSeekModel {
  if (!isDeepSeekModel(value)) throw new Error(`Unsupported DeepSeek model ${value}. Use deepseek-v4-flash or deepseek-v4-pro.`);
  return value;
}

function telemetryFromEnvironment(environment: NodeJS.ProcessEnv, dataDirectory: string): AgentTelemetrySink {
  if (environment.MKG_AGENT_TELEMETRY_MODE === "off") return { record() {} };
  return new RedactingAgentTelemetrySink(new LocalJsonlAgentTelemetrySink(resolve(environment.MKG_AGENT_TELEMETRY_PATH ?? resolve(dataDirectory, "agent-telemetry.jsonl"))));
}

export function neo4jOptionsFromEnvironment(environment: NodeJS.ProcessEnv = process.env): Neo4jKnowledgeRepositoryOptions {
  const password = environment.MKG_NEO4J_PASSWORD;
  if (!password) throw new Error("MKG_NEO4J_PASSWORD is required when MKG_AGENT_KNOWLEDGE_MODE=neo4j.");
  return {
    uri: environment.MKG_NEO4J_URI ?? "bolt://127.0.0.1:7687",
    username: environment.MKG_NEO4J_USERNAME ?? "neo4j",
    password,
    database: environment.MKG_NEO4J_DATABASE ?? "neo4j",
  };
}

function parseRepositoryMode(value?: string): AgentKnowledgeRepositoryMode {
  if (!value || value === "mock") return "mock";
  if (value === "neo4j") return "neo4j";
  throw new Error(`Unsupported MKG_AGENT_KNOWLEDGE_MODE ${value}. Use mock or neo4j.`);
}

function parseDocumentEvidenceMode(value?: string): AgentDocumentEvidenceMode {
  if (!value || value === "governed") return "governed";
  if (value === "canonical") return "canonical";
  throw new Error(`Unsupported MKG_AGENT_DOCUMENT_MODE ${value}. Use governed or canonical.`);
}

function parseSemanticParserMode(value?: string): SemanticParserMode {
  if (!value || value === "deterministic") return "deterministic";
  if (value === "llm" || value === "hybrid") return value;
  throw new Error(`Unsupported MKG_AGENT_SEMANTIC_PARSER_MODE ${value}. Use deterministic, llm, or hybrid.`);
}

function parseAnswerComposerMode(value?: string): AnswerComposerMode {
  if (!value || value === "template") return "template";
  if (value === "llm" || value === "hybrid") return value;
  throw new Error(`Unsupported MKG_AGENT_ANSWER_COMPOSER_MODE ${value}. Use template, llm, or hybrid.`);
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Expected a positive integer but received ${value}.`);
  return parsed;
}
