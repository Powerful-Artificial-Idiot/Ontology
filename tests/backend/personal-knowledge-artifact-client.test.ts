import { mkdtempSync, writeFileSync } from "node:fs";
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

function githubFetch(archive: Buffer, overrides: { status?: number; artifacts?: unknown[]; runs?: unknown[]; contentType?: string; capture?: Array<Record<string, string>> } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    overrides.capture?.push(headers);
    if (url === "https://objects.example/artifact.zip") return new Response(archive, { status: overrides.status ?? 200, headers: { "Content-Type": overrides.contentType ?? "application/zip", "Content-Length": String(archive.length) } });
    if (url.endsWith("/actions/artifacts/91/zip")) return new Response(null, { status: 302, headers: { Location: "https://objects.example/artifact.zip" } });
    if (url.includes("/actions/runs/71/artifacts")) return Response.json({ artifacts: overrides.artifacts ?? [{ id: 91, name: `personal-knowledge-snapshot-${commit.slice(0, 12)}`, size_in_bytes: archive.length, expired: false, created_at: "2026-07-30T15:16:00Z", archive_download_url: "https://api.github.com/repos/owner/repo/actions/artifacts/91/zip" }] });
    if (url.endsWith("/actions/runs/71")) return Response.json({ id: 71, head_sha: commit, status: "completed", conclusion: "success" });
    if (url.includes("/actions/workflows/knowledge-snapshot.yml/runs")) return Response.json({ workflow_runs: overrides.runs ?? [{ id: 71, head_sha: commit, status: "completed", conclusion: "success" }] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

function client(fetchImpl: typeof fetch, maximumArchiveBytes?: number) {
  return new GitHubPersonalKnowledgeArtifactClient({ token: "test-token-not-a-secret", owner: "owner", repository: "repo", workflow: "knowledge-snapshot.yml", fetch: fetchImpl, timeoutMs: 50, maximumArchiveBytes });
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
    const rateLimited = (() => Promise.resolve(new Response(null, { status: 429, headers: { "Retry-After": "60" } }))) as typeof fetch;
    await expect(client(rateLimited).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", retryAfterSeconds: 60 });
    await expect(client(githubFetch(archive), archive.length - 1).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
  });

  it("maps unauthorized access and request timeout without exposing response bodies", async () => {
    const unauthorized = (() => Promise.resolve(new Response("sensitive provider body", { status: 401 }))) as typeof fetch;
    await expect(client(unauthorized).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_UNAUTHORIZED", message: "GitHub rejected artifact access." });
    const timeout = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }))) as typeof fetch;
    await expect(client(timeout).resolve({ workflowRunId: 71 })).rejects.toMatchObject({ code: "GITHUB_TIMEOUT" });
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
});
