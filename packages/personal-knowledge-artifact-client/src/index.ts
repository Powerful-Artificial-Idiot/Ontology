import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";

export type PersonalKnowledgeArtifactIdentity = {
  owner: string;
  repository: string;
  workflowRunId: number;
  artifactId: number;
  artifactName: string;
  sourceCommit: string;
  createdAt: string;
  archiveSha256: string;
};

export type PersonalKnowledgeArtifactSelector = {
  commitSha?: string;
  workflowRunId?: number;
  artifactId?: number;
};

export type ResolvedPersonalKnowledgeArtifact = Omit<PersonalKnowledgeArtifactIdentity, "archiveSha256"> & {
  archiveDownloadUrl: string;
  archiveSizeInBytes: number;
};

export type DownloadedPersonalKnowledgeArtifact = {
  identity: PersonalKnowledgeArtifactIdentity;
  artifactDirectory: string;
  downloadedBytes: number;
  cleanup(): void;
};

export type PersonalKnowledgeArtifactClientOptions = {
  token: string;
  owner: string;
  repository: string;
  workflow: string;
  fetch?: typeof globalThis.fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  maximumArchiveBytes?: number;
  maximumExtractedBytes?: number;
  maximumEntryBytes?: number;
  maximumCompressionRatio?: number;
  temporaryRoot?: string;
};

type GitHubWorkflowRun = { id: number; head_sha: string; conclusion: string | null; status: string; path?: string };
type GitHubArtifact = { id: number; name: string; size_in_bytes: number; expired: boolean; created_at: string; archive_download_url: string; workflow_run?: { id: number; head_sha: string } };

export class PersonalKnowledgeArtifactClientError extends Error {
  constructor(readonly code: string, message: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "PersonalKnowledgeArtifactClientError";
  }
}

export class GitHubPersonalKnowledgeArtifactClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly maximumArchiveBytes: number;
  private readonly maximumExtractedBytes: number;
  private readonly maximumEntryBytes: number;
  private readonly maximumCompressionRatio: number;

  constructor(private readonly options: PersonalKnowledgeArtifactClientOptions) {
    if (!options.token.trim()) throw new PersonalKnowledgeArtifactClientError("GITHUB_TOKEN_MISSING", "A GitHub artifact read token is required.");
    if (!/^[A-Za-z0-9_.-]+$/.test(options.owner) || !/^[A-Za-z0-9_.-]+$/.test(options.repository)) throw new Error("GitHub owner and repository must be configured identifiers.");
    if (!options.workflow.trim()) throw new Error("An allowlisted GitHub workflow is required.");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.apiBaseUrl = options.apiBaseUrl ?? "https://api.github.com";
    if (!this.apiBaseUrl.startsWith("https://") && !this.apiBaseUrl.startsWith("http://127.0.0.1")) throw new Error("GitHub API base URL must use HTTPS.");
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maximumArchiveBytes = boundedSize(options.maximumArchiveBytes ?? 25 * 1024 * 1024, 25 * 1024 * 1024, "archive");
    this.maximumExtractedBytes = boundedSize(options.maximumExtractedBytes ?? 50 * 1024 * 1024, 100 * 1024 * 1024, "extracted artifact");
    this.maximumEntryBytes = boundedSize(options.maximumEntryBytes ?? 10 * 1024 * 1024, this.maximumExtractedBytes, "artifact entry");
    this.maximumCompressionRatio = boundedRatio(options.maximumCompressionRatio ?? 200);
  }

  async resolve(selector: PersonalKnowledgeArtifactSelector, signal?: AbortSignal): Promise<ResolvedPersonalKnowledgeArtifact> {
    validateSelector(selector);
    let run: GitHubWorkflowRun;
    if (selector.workflowRunId) {
      run = await this.json<GitHubWorkflowRun>(this.api(`/actions/runs/${selector.workflowRunId}`), signal);
      if (run.status !== "completed" || run.conclusion !== "success") throw new PersonalKnowledgeArtifactClientError("WORKFLOW_RUN_NOT_SUCCESSFUL", "The selected workflow run is not a successful completed run.");
      if (!run.path || !workflowPathMatches(run.path, this.options.workflow)) throw new PersonalKnowledgeArtifactClientError("WORKFLOW_NOT_ALLOWED", "The selected workflow run does not belong to the configured workflow.");
      if (selector.commitSha && run.head_sha !== selector.commitSha) throw new PersonalKnowledgeArtifactClientError("SOURCE_COMMIT_MISMATCH", "Workflow run source commit does not match the requested commit.");
    } else {
      const commit = selector.commitSha!;
      const response = await this.json<{ workflow_runs: GitHubWorkflowRun[] }>(`${this.api(`/actions/workflows/${encodeURIComponent(this.options.workflow)}/runs`)}?head_sha=${commit}&status=success&per_page=100`, signal);
      const matches = response.workflow_runs.filter((candidate) => candidate.head_sha === commit && candidate.status === "completed" && candidate.conclusion === "success");
      if (matches.length === 0) throw new PersonalKnowledgeArtifactClientError("WORKFLOW_RUN_NOT_FOUND", "No successful workflow run matches the requested commit.");
      if (matches.length > 1) throw new PersonalKnowledgeArtifactClientError("WORKFLOW_RUN_AMBIGUOUS", "Multiple successful workflow runs match the commit; specify a workflow run ID.");
      run = matches[0];
    }
    const response = await this.json<{ artifacts: GitHubArtifact[] }>(this.api(`/actions/runs/${run.id}/artifacts?per_page=100`), signal);
    const expectedName = `personal-knowledge-snapshot-${run.head_sha.slice(0, 12)}`;
    const candidates = selector.artifactId
      ? response.artifacts.filter((artifact) => artifact.id === selector.artifactId && artifact.name === expectedName)
      : response.artifacts.filter((artifact) => artifact.name === expectedName && !artifact.expired);
    if (candidates.length === 0) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_NOT_FOUND", "No governed snapshot artifact matches the immutable selector.");
    if (candidates.length > 1) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_AMBIGUOUS", "Multiple snapshot artifacts match; specify an artifact ID.");
    const artifact = candidates[0];
    if (artifact.expired) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_EXPIRED", "The selected artifact has expired.");
    if (artifact.size_in_bytes > this.maximumArchiveBytes) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_TOO_LARGE", "The selected artifact exceeds the configured archive size limit.");
    return {
      owner: this.options.owner,
      repository: this.options.repository,
      workflowRunId: run.id,
      artifactId: artifact.id,
      artifactName: artifact.name,
      sourceCommit: run.head_sha,
      createdAt: artifact.created_at,
      archiveDownloadUrl: artifact.archive_download_url,
      archiveSizeInBytes: artifact.size_in_bytes,
    };
  }

  async download(resolved: ResolvedPersonalKnowledgeArtifact, signal?: AbortSignal): Promise<DownloadedPersonalKnowledgeArtifact> {
    const root = mkdtempSync(resolve(this.options.temporaryRoot ?? tmpdir(), "personal-knowledge-artifact-"));
    const archivePath = resolve(root, "artifact.zip");
    const artifactDirectory = resolve(root, "extracted");
    const downloadController = new AbortController();
    const timeout = setTimeout(() => downloadController.abort(new Error("request timeout")), this.timeoutMs);
    const abort = () => downloadController.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    mkdirSync(artifactDirectory, { recursive: true });
    try {
      const response = await this.requestFollowingRedirects(resolved.archiveDownloadUrl, downloadController.signal);
      const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/zip" && contentType !== "application/octet-stream") throw new PersonalKnowledgeArtifactClientError("INVALID_CONTENT_TYPE", "GitHub artifact response is not a ZIP archive.");
      const declaredLengthHeader = response.headers.get("content-length");
      const declaredLength = declaredLengthHeader === null ? undefined : Number(declaredLengthHeader);
      if (declaredLength !== undefined && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) throw new PersonalKnowledgeArtifactClientError("INVALID_CONTENT_LENGTH", "Artifact response contains an invalid Content-Length header.");
      if (declaredLength !== undefined && declaredLength > this.maximumArchiveBytes) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_TOO_LARGE", "Downloaded artifact exceeds the configured archive size limit.");
      if (!response.body) throw new PersonalKnowledgeArtifactClientError("EMPTY_ARCHIVE", "GitHub artifact response has no body.");
      await writeLimitedBody(response.body, archivePath, this.maximumArchiveBytes, downloadController.signal);
      const downloadedBytes = statSync(archivePath).size;
      if (declaredLength !== undefined && downloadedBytes !== declaredLength) throw new PersonalKnowledgeArtifactClientError("CONTENT_LENGTH_MISMATCH", "Artifact response length does not match Content-Length.");
      await extractZipSafely(archivePath, artifactDirectory, this.maximumExtractedBytes, this.maximumEntryBytes, this.maximumCompressionRatio);
      const archiveSha256 = await hashFile(archivePath);
      return {
        identity: { ...withoutDownloadFields(resolved), archiveSha256 },
        artifactDirectory,
        downloadedBytes,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
      };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      if (downloadController.signal.aborted && !signal?.aborted && !(error instanceof PersonalKnowledgeArtifactClientError)) throw new PersonalKnowledgeArtifactClientError("GITHUB_TIMEOUT", "GitHub artifact request timed out.");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  private api(path: string): string {
    return `${this.apiBaseUrl}/repos/${encodeURIComponent(this.options.owner)}/${encodeURIComponent(this.options.repository)}${path}`;
  }

  private async json<T>(url: string, signal?: AbortSignal): Promise<T> {
    const response = await this.request(url, signal, true);
    return await response.json() as T;
  }

  private async requestFollowingRedirects(url: string, signal?: AbortSignal): Promise<Response> {
    let current = url;
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      this.validateDownloadUrl(current);
      const apiRequest = new URL(current).origin === new URL(this.apiBaseUrl).origin;
      const response = await this.request(current, signal, apiRequest, "manual");
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) throw new PersonalKnowledgeArtifactClientError("INVALID_REDIRECT", "Artifact redirect has no location.");
      const target = new URL(location, current);
      this.validateDownloadUrl(target.toString());
      current = target.toString();
    }
    throw new PersonalKnowledgeArtifactClientError("TOO_MANY_REDIRECTS", "Artifact download exceeded the redirect limit.");
  }

  private validateDownloadUrl(value: string): void {
    const target = new URL(value);
    const localTestTransport = new URL(this.apiBaseUrl).protocol === "http:" && target.protocol === "http:" && target.hostname === "127.0.0.1";
    if (target.protocol !== "https:" && !localTestTransport) throw new PersonalKnowledgeArtifactClientError("INSECURE_REDIRECT", "Artifact download URLs must use HTTPS.");
  }

  private async request(url: string, signal: AbortSignal | undefined, includeAuthorization: boolean, redirect: RequestRedirect = "follow"): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("request timeout")), this.timeoutMs);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect,
        signal: controller.signal,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "manufacturing-graph-explorer-personal-knowledge-sync/0.1",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(includeAuthorization ? { Authorization: `Bearer ${this.options.token}` } : {}),
        },
      });
      if (response.status === 401 || response.status === 403) {
        const retryAfter = Number(response.headers.get("retry-after") ?? 0) || undefined;
        throw new PersonalKnowledgeArtifactClientError(response.status === 401 ? "GITHUB_UNAUTHORIZED" : "GITHUB_FORBIDDEN", "GitHub rejected artifact access.", retryAfter);
      }
      if (response.status === 429) throw new PersonalKnowledgeArtifactClientError("GITHUB_RATE_LIMITED", "GitHub artifact access is rate limited.", Number(response.headers.get("retry-after") ?? 0) || undefined);
      if (!response.ok && ![301, 302, 303, 307, 308].includes(response.status)) throw new PersonalKnowledgeArtifactClientError("GITHUB_REQUEST_FAILED", `GitHub artifact request failed with status ${response.status}.`);
      return response;
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) throw new PersonalKnowledgeArtifactClientError("GITHUB_TIMEOUT", "GitHub artifact request timed out.");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
}

export async function extractZipSafely(
  archivePath: string,
  destination: string,
  maximumExtractedBytes = 50 * 1024 * 1024,
  maximumEntryBytes = 10 * 1024 * 1024,
  maximumCompressionRatio = 200,
): Promise<void> {
  await inspectZipSafely(archivePath, maximumExtractedBytes, maximumEntryBytes, maximumCompressionRatio);
  const zip = await openZip(archivePath);
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const fail = (error: unknown) => {
        zip.close();
        if (isUnsafeZipPathError(error)) reject(new PersonalKnowledgeArtifactClientError("ZIP_SLIP", "Artifact archive contains an unsafe path."));
        else reject(error);
      };
      zip.on("error", fail);
      zip.on("end", resolvePromise);
      zip.on("entry", (entry) => {
        try {
          const target = resolve(destination, entry.fileName);
          if (relative(destination, target).startsWith("..") || isAbsolute(entry.fileName)) throw new PersonalKnowledgeArtifactClientError("ZIP_SLIP", "Artifact archive contains an unsafe path.");
          if (entry.fileName.endsWith("/")) {
            mkdirSync(target, { recursive: true });
            zip.readEntry();
            return;
          }
          mkdirSync(dirname(target), { recursive: true });
          zip.openReadStream(entry, (error, stream) => {
            if (error || !stream) return fail(error ?? new Error("ZIP entry stream is unavailable."));
            void pipeline(stream, createWriteStream(target, { flags: "wx", mode: 0o600 })).then(() => zip.readEntry(), fail);
          });
        } catch (error) {
          fail(error);
        }
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

async function inspectZipSafely(archivePath: string, maximumExtractedBytes: number, maximumEntryBytes: number, maximumCompressionRatio: number): Promise<void> {
  const zip = await openZip(archivePath);
  let extractedBytes = 0;
  let entries = 0;
  const entryNames = new Set<string>();
  const portableEntryNames = new Set<string>();
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const fail = (error: unknown) => {
        zip.close();
        if (isUnsafeZipPathError(error)) reject(new PersonalKnowledgeArtifactClientError("ZIP_SLIP", "Artifact archive contains an unsafe path."));
        else reject(error);
      };
      zip.on("error", fail);
      zip.on("end", resolvePromise);
      zip.on("entry", (entry) => {
        try {
          entries += 1;
          if (entries > 100) throw new PersonalKnowledgeArtifactClientError("ZIP_ENTRY_LIMIT", "Artifact archive contains too many entries.");
          validateZipEntry(entry);
          const normalizedName = entry.fileName.normalize("NFC");
          const portableName = normalizedName.toLocaleLowerCase("en-US");
          if (entryNames.has(normalizedName)) throw new PersonalKnowledgeArtifactClientError("ZIP_DUPLICATE_ENTRY", "Artifact archive contains a duplicate entry name.");
          if (portableEntryNames.has(portableName)) throw new PersonalKnowledgeArtifactClientError("ZIP_CASE_COLLISION", "Artifact archive contains entry names that collide on a case-insensitive filesystem.");
          entryNames.add(normalizedName);
          portableEntryNames.add(portableName);
          if (entry.uncompressedSize > maximumEntryBytes) throw new PersonalKnowledgeArtifactClientError("ZIP_ENTRY_TOO_LARGE", "Artifact archive entry exceeds the configured size limit.");
          if (entry.uncompressedSize > 0 && entry.compressedSize === 0) throw new PersonalKnowledgeArtifactClientError("ZIP_COMPRESSION_RATIO", "Artifact archive entry has an unsafe compression ratio.");
          if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > maximumCompressionRatio) throw new PersonalKnowledgeArtifactClientError("ZIP_COMPRESSION_RATIO", "Artifact archive entry has an unsafe compression ratio.");
          extractedBytes += entry.uncompressedSize;
          if (extractedBytes > maximumExtractedBytes) throw new PersonalKnowledgeArtifactClientError("ZIP_EXPANDED_TOO_LARGE", "Expanded artifact exceeds the configured size limit.");
          zip.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

function validateSelector(selector: PersonalKnowledgeArtifactSelector): void {
  if (!selector.commitSha && !selector.workflowRunId && !selector.artifactId) throw new PersonalKnowledgeArtifactClientError("IMMUTABLE_SELECTOR_REQUIRED", "Specify a full commit SHA, workflow run ID, or artifact ID.");
  if (selector.commitSha && !/^[a-f0-9]{40}$/i.test(selector.commitSha)) throw new PersonalKnowledgeArtifactClientError("INVALID_COMMIT_SHA", "Commit SHA must contain 40 hexadecimal characters.");
  for (const value of [selector.workflowRunId, selector.artifactId]) if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new PersonalKnowledgeArtifactClientError("INVALID_ARTIFACT_IDENTITY", "Workflow run and artifact IDs must be positive safe integers.");
  if (selector.artifactId && !selector.workflowRunId) throw new PersonalKnowledgeArtifactClientError("RUN_ID_REQUIRED", "Artifact ID selection also requires a workflow run ID.");
}

function workflowPathMatches(runPath: string, configuredWorkflow: string): boolean {
  const path = runPath.split("@", 1)[0];
  return path === configuredWorkflow || path.endsWith(`/${configuredWorkflow}`);
}

function boundedSize(value: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Configured ${label} size limit must be between 1 and ${maximum} bytes.`);
  return value;
}

function boundedRatio(value: number): number {
  if (!Number.isFinite(value) || value < 1 || value > 1_000) throw new Error("Configured ZIP compression ratio must be between 1 and 1000.");
  return value;
}

function validateZipEntry(entry: Entry): void {
  const name = entry.fileName;
  if (!name || name.includes("\\") || name.includes("\0") || name.split("/").includes("..") || name.startsWith("/") || /^[A-Za-z]:/.test(name) || /%(?:2e|2f|5c)/iu.test(name)) throw new PersonalKnowledgeArtifactClientError("ZIP_SLIP", "Artifact archive contains an unsafe path.");
  const unixType = (entry.externalFileAttributes >>> 16) & 0xf000;
  if (unixType === 0xa000) throw new PersonalKnowledgeArtifactClientError("ZIP_SYMLINK", "Artifact archive may not contain symbolic links.");
  if (![0, 0x4000, 0x8000].includes(unixType)) throw new PersonalKnowledgeArtifactClientError("ZIP_SPECIAL_FILE", "Artifact archive may contain only regular files and directories.");
  if (![0, 8].includes(entry.compressionMethod)) throw new PersonalKnowledgeArtifactClientError("ZIP_COMPRESSION_UNSUPPORTED", "Artifact archive uses an unsupported compression method.");
}

function openZip(path: string): Promise<ZipFile> {
  return new Promise((resolvePromise, reject) => yauzl.open(path, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
    if (isUnsafeZipPathError(error)) return reject(new PersonalKnowledgeArtifactClientError("ZIP_SLIP", "Artifact archive contains an unsafe path."));
    return error || !zip ? reject(error ?? new Error("Invalid ZIP archive.")) : resolvePromise(zip);
  }));
}

function isUnsafeZipPathError(error: unknown): boolean {
  return error instanceof Error && /invalid relative path|absolute path|backslash|invalid characters in filename/iu.test(error.message);
}

async function writeLimitedBody(body: ReadableStream<Uint8Array>, path: string, limit: number, signal?: AbortSignal): Promise<void> {
  const reader = body.getReader();
  const output = createWriteStream(path, { flags: "wx", mode: 0o600 });
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason;
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new PersonalKnowledgeArtifactClientError("ARTIFACT_TOO_LARGE", "Downloaded artifact exceeds the configured archive size limit.");
      if (!output.write(value)) await new Promise<void>((resolveDrain) => output.once("drain", resolveDrain));
    }
    await new Promise<void>((resolveEnd, reject) => output.end((error?: Error | null) => error ? reject(error) : resolveEnd()));
  } catch (error) {
    output.destroy();
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readWithAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) throw signal.reason;
  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolveRead, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void reader.read().then(resolveRead, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

function withoutDownloadFields(resolved: ResolvedPersonalKnowledgeArtifact): Omit<PersonalKnowledgeArtifactIdentity, "archiveSha256"> {
  return {
    owner: resolved.owner,
    repository: resolved.repository,
    workflowRunId: resolved.workflowRunId,
    artifactId: resolved.artifactId,
    artifactName: resolved.artifactName,
    sourceCommit: resolved.sourceCommit,
    createdAt: resolved.createdAt,
  };
}
