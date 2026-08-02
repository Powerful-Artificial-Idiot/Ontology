import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import yazl from "yazl";
import { extractZipSafely, GitHubPersonalKnowledgeArtifactClient } from "../../packages/personal-knowledge-artifact-client/src/index";
import { loadPersonalKnowledgeArtifact } from "../../packages/snapshot-knowledge-repository/src/artifact";

const fixture = resolve(process.cwd(), "tests/fixtures/personal-knowledge-artifact");
const commit = "b4e8c6eaad5d44250b315c6a167fc5dd8171b367";

async function zipFixture(options?: { symlink?: boolean }): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  const paths = [
    "generated/checksums.txt",
    "generated/knowledge-snapshot.json",
    "generated/knowledge-snapshot.manifest.json",
    "schemas/personal-knowledge-snapshot/0.1.0.schema.json",
  ];
  paths.forEach((path) => zip.addFile(resolve(fixture, path), path));
  if (options?.symlink) zip.addBuffer(Buffer.from("target"), "unsafe-link", { mode: 0o120777 });
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream as Readable) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function zipEntries(entries: Array<{ name: string; content?: string; mode?: number; compress?: boolean }>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) zip.addBuffer(Buffer.from(entry.content ?? "fixture"), entry.name, { mode: entry.mode, compress: entry.compress });
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream as Readable) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function githubFetch(archive: Buffer, overrides: { status?: number; artifacts?: unknown[]; runs?: unknown[]; run?: unknown; contentType?: string; capture?: Array<Record<string, string>> } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    overrides.capture?.push(headers);
    if (url === "https://objects.example/artifact.zip") return new Response(archive, { status: overrides.status ?? 200, headers: { "Content-Type": overrides.contentType ?? "application/zip", "Content-Length": String(archive.length) } });
    if (url.endsWith("/actions/artifacts/91/zip")) return new Response(null, { status: 302, headers: { Location: "https://objects.example/artifact.zip" } });
    if (url.includes("/actions/runs/71/artifacts")) return Response.json({ artifacts: overrides.artifacts ?? [{ id: 91, name: `personal-knowledge-snapshot-${commit.slice(0, 12)}`, size_in_bytes: archive.length, expired: false, created_at: "2026-07-30T15:16:00Z", archive_download_url: "https://api.github.com/repos/owner/repo/actions/artifacts/91/zip" }] });
    if (url.endsWith("/actions/runs/71")) return Response.json(overrides.run ?? { id: 71, head_sha: commit, status: "completed", conclusion: "success", path: ".github/workflows/knowledge-snapshot.yml" });
    if (url.includes("/actions/workflows/knowledge-snapshot.yml/runs")) return Response.json({ workflow_runs: overrides.runs ?? [{ id: 71, head_sha: commit, status: "completed", conclusion: "success" }] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

function client(fetchImpl: typeof fetch, maximumArchiveBytes?: number) {
  return new GitHubPersonalKnowledgeArtifactClient({ token: "test-token-not-a-secret", owner: "owner", repository: "repo", workflow: "knowledge-snapshot.yml", fetch: fetchImpl, timeoutMs: 50, maximumArchiveBytes });
}

async function expectArchiveError(archive: Buffer, code: string, limits?: { total?: number; entry?: number; ratio?: number }): Promise<void> {
  const root = mkdtempSync(resolve(tmpdir(), "artifact-attack-"));
  const archivePath = resolve(root, "attack.zip");
  const destination = resolve(root, "extracted");
  writeFileSync(archivePath, archive);
  await expect(extractZipSafely(archivePath, destination, limits?.total, limits?.entry, limits?.ratio)).rejects.toMatchObject({ code });
  expect(existsSync(destination)).toBe(false);
}

function replaceZipEntryName(archive: Buffer, from: string, to: string): Buffer {
  const source = Buffer.from(from);
  const target = Buffer.from(to);
  if (source.length !== target.length) throw new Error("ZIP test entry names must have equal byte length.");
  const result = Buffer.from(archive);
  for (let offset = 0; offset <= result.length - source.length; offset += 1) if (result.subarray(offset, offset + source.length).equals(source)) target.copy(result, offset);
  return result;
}

function replaceZipCompressionMethod(archive: Buffer, method: number): Buffer {
  const result = Buffer.from(archive);
  for (let offset = 0; offset <= result.length - 12; offset += 1) {
    const signature = result.readUInt32LE(offset);
    if (signature === 0x04034b50) result.writeUInt16LE(method, offset + 8);
    if (signature === 0x02014b50) result.writeUInt16LE(method, offset + 10);
  }
  return result;
}

describe("GitHub Personal Knowledge artifact client", () => {
  it("resolves an immutable private artifact, downloads it, and strips authorization on the signed redirect", async () => {
    const archive = await zipFixture();
    const capture: Array<Record<string, string>> = [];
    const service = client(githubFetch(archive, { capture }));
    const resolved = await service.resolve({ commitSha: commit });
    const downloaded = await service.download(resolved);
    try {
      expect(resolved).toMatchObject({ workflowRunId: 71, artifactId: 91, sourceCommit: commit });
      expect(downloaded.identity.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(loadPersonalKnowledgeArtifact({ artifactDirectory: downloaded.artifactDirectory }).snapshot.objects).toHaveLength(28);
      expect(capture.some((headers) => headers.authorization?.startsWith("Bearer "))).toBe(true);
      expect(capture.at(-1)?.authorization).toBeUndefined();
    } finally {
      downloaded.cleanup();
    }
  });

  it("fails closed for missing authentication, ambiguous runs, missing artifacts, rate limits, and size limits", async () => {
    expect(() => new GitHubPersonalKnowledgeArtifactClient({ token: "", owner: "owner", repository: "repo", workflow: "workflow" })).toThrow("token is required");
    const archive = await zipFixture();
    await expect(client(githubFetch(archive, { runs: [{ id: 1, head_sha: commit, status: "completed", conclusion: "success" }, { id: 2, head_sha: commit, status: "completed", conclusion: "success" }] })).resolve({ commitSha: commit })).rejects.toMatchObject({ code: "WORKFLOW_RUN_AMBIGUOUS" });
    await expect(client(githubFetch(archive, { artifacts: [] })).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "ARTIFACT_NOT_FOUND" });
    await expect(client(githubFetch(archive, { run: { id: 71, head_sha: commit, status: "completed", conclusion: "success", path: ".github/workflows/untrusted.yml" } })).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "WORKFLOW_NOT_ALLOWED" });
    await expect(client(githubFetch(archive, { artifacts: [{ id: 91, name: "untrusted-artifact", size_in_bytes: archive.length, expired: false, created_at: "2026-07-30T15:16:00Z", archive_download_url: "https://api.github.com/repos/owner/repo/actions/artifacts/91/zip" }] })).resolve({ workflowRunId: 71, artifactId: 91 })).rejects.toMatchObject({ code: "ARTIFACT_NOT_FOUND" });
    const rateLimited = (() => Promise.resolve(new Response(null, { status: 429, headers: { "Retry-After": "60" } }))) as typeof fetch;
    await expect(client(rateLimited).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", retryAfterSeconds: 60 });
    await expect(client(githubFetch(archive), archive.length - 1).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
  });

  it("strips authorization on a different origin and rejects production HTTP loopback redirects", async () => {
    const archive = await zipFixture();
    const capture: Array<{ url: string; authorization?: string }> = [];
    const portRedirect = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      capture.push({ url, authorization: new Headers(init?.headers).get("authorization") ?? undefined });
      if (url === "https://api.github.com:444/artifact.zip") return new Response(archive, { status: 200, headers: { "Content-Type": "application/zip", "Content-Length": String(archive.length) } });
      if (url.endsWith("/actions/artifacts/91/zip")) return new Response(null, { status: 302, headers: { Location: "https://api.github.com:444/artifact.zip" } });
      return githubFetch(archive)(input, init);
    }) as typeof fetch;
    const service = client(portRedirect);
    const downloaded = await service.download(await service.resolve({ workflowRunId: 71 }));
    downloaded.cleanup();
    expect(capture.find((request) => request.url.includes(":444"))?.authorization).toBeUndefined();

    const insecureRedirect = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/actions/artifacts/91/zip")) return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/private" } });
      return githubFetch(archive)(input, init);
    }) as typeof fetch;
    const insecure = client(insecureRedirect);
    await expect(insecure.download(await insecure.resolve({ workflowRunId: 71 }))).rejects.toMatchObject({ code: "INSECURE_REDIRECT" });
  });

  it("maps unauthorized access and request timeout without exposing response bodies", async () => {
    const unauthorized = (() => Promise.resolve(new Response("sensitive provider body", { status: 401 }))) as typeof fetch;
    await expect(client(unauthorized).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_UNAUTHORIZED", message: "GitHub rejected artifact access." });
    const timeout = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }))) as typeof fetch;
    await expect(client(timeout).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_TIMEOUT" });
  });

  it("times out a stalled archive body and rejects a declared length mismatch", async () => {
    const archive = await zipFixture();
    const stalled = githubFetch(archive);
    const stalledFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://objects.example/artifact.zip") {
        const body = new ReadableStream<Uint8Array>({ start(controller) { init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true }); } });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/zip" } });
      }
      return stalled(input, init);
    }) as typeof fetch;
    const temporaryRoot = mkdtempSync(resolve(tmpdir(), "artifact-download-root-"));
    const service = new GitHubPersonalKnowledgeArtifactClient({ token: "test-token-not-a-secret", owner: "owner", repository: "repo", workflow: "knowledge-snapshot.yml", fetch: stalledFetch, timeoutMs: 50, temporaryRoot });
    await expect(service.download(await service.resolve({ workflowRunId: 71 }))).rejects.toMatchObject({ code: "GITHUB_TIMEOUT" });
    expect(readdirSync(temporaryRoot)).toEqual([]);

    const mismatchFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://objects.example/artifact.zip") return new Response(archive, { status: 200, headers: { "Content-Type": "application/zip", "Content-Length": String(archive.length + 1) } });
      return githubFetch(archive)(input, init);
    }) as typeof fetch;
    const mismatch = client(mismatchFetch);
    await expect(mismatch.download(await mismatch.resolve({ workflowRunId: 71 }))).rejects.toMatchObject({ code: "CONTENT_LENGTH_MISMATCH" });
  });

  it("rejects invalid archives, unsafe paths, and symbolic links", async () => {
    const destination = mkdtempSync(resolve(tmpdir(), "artifact-extract-"));
    const invalid = resolve(destination, "invalid.zip");
    writeFileSync(invalid, "not a zip");
    await expect(extractZipSafely(invalid, resolve(destination, "invalid"))).rejects.toBeTruthy();

    const symlinkArchive = resolve(destination, "symlink.zip");
    writeFileSync(symlinkArchive, await zipFixture({ symlink: true }));
    await expect(extractZipSafely(symlinkArchive, resolve(destination, "symlink"))).rejects.toMatchObject({ code: "ZIP_SYMLINK" });

    const safeZip = await zipFixture();
    const replaced = Buffer.from(safeZip);
    const original = Buffer.from("generated/checksums.txt");
    const malicious = Buffer.from("../escape/checksums.txt");
    expect(original.length).toBe(malicious.length);
    for (let offset = 0; offset <= replaced.length - original.length; offset += 1) if (replaced.subarray(offset, offset + original.length).equals(original)) malicious.copy(replaced, offset);
    const slipArchive = resolve(destination, "slip.zip");
    writeFileSync(slipArchive, replaced);
    await expect(extractZipSafely(slipArchive, resolve(destination, "slip"))).rejects.toMatchObject({ code: "ZIP_SLIP" });
  });

  it("rejects duplicate, portable-colliding, encoded traversal, and special-file entries before writing", async () => {
    await expectArchiveError(await zipEntries([{ name: "same.txt" }, { name: "same.txt" }]), "ZIP_DUPLICATE_ENTRY");
    await expectArchiveError(await zipEntries([{ name: "Case.txt" }, { name: "case.txt" }]), "ZIP_CASE_COLLISION");
    await expectArchiveError(await zipEntries([{ name: "%2e%2e%2fescape.txt" }]), "ZIP_SLIP");
    await expectArchiveError(await zipEntries([{ name: "special", mode: 0o010644 }]), "ZIP_SPECIAL_FILE");
    const safePath = await zipEntries([{ name: "aa/escape.txt" }]);
    await expectArchiveError(replaceZipEntryName(safePath, "aa/escape.txt", "/a/escape.txt"), "ZIP_SLIP");
    await expectArchiveError(replaceZipEntryName(safePath, "aa/escape.txt", "C:/escape.txt"), "ZIP_SLIP");
    await expectArchiveError(replaceZipEntryName(safePath, "aa/escape.txt", "..\\escape.txt"), "ZIP_SLIP");
    await expectArchiveError(replaceZipCompressionMethod(await zipEntries([{ name: "method.txt", compress: false }]), 99), "ZIP_COMPRESSION_UNSUPPORTED");
  });

  it("enforces single-entry, total expanded-size, compression-ratio, and entry-count limits", async () => {
    await expectArchiveError(await zipEntries([{ name: "large.txt", content: "0123456789" }]), "ZIP_ENTRY_TOO_LARGE", { total: 100, entry: 5, ratio: 200 });
    await expectArchiveError(await zipEntries([{ name: "one.txt", content: "1234567890", compress: false }, { name: "two.txt", content: "1234567890", compress: false }]), "ZIP_EXPANDED_TOO_LARGE", { total: 15, entry: 10, ratio: 200 });
    await expectArchiveError(await zipEntries([{ name: "ratio.txt", content: "a".repeat(20_000) }]), "ZIP_COMPRESSION_RATIO", { total: 30_000, entry: 30_000, ratio: 2 });
    await expectArchiveError(await zipEntries(Array.from({ length: 101 }, (_, index) => ({ name: `entry-${index}.txt`, compress: false }))), "ZIP_ENTRY_LIMIT");
  });

  it("rejects undeclared and nested files from an otherwise valid artifact", () => {
    const root = mkdtempSync(resolve(tmpdir(), "artifact-extra-"));
    cpSync(fixture, root, { recursive: true });
    writeFileSync(resolve(root, "undeclared.txt"), "not governed");
    expect(() => loadPersonalKnowledgeArtifact({ artifactDirectory: root })).toThrow("file set");

    const nested = mkdtempSync(resolve(tmpdir(), "artifact-nested-"));
    cpSync(fixture, nested, { recursive: true });
    mkdirSync(resolve(nested, "generated", "nested"), { recursive: true });
    writeFileSync(resolve(nested, "generated", "nested", "archive.zip"), "nested archive");
    expect(() => loadPersonalKnowledgeArtifact({ artifactDirectory: nested })).toThrow("file set");
  });
});
