import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runBoundedProcess, startupMode, waitForNeo4j } from "../../deploy/scripts/wait-for-neo4j.mjs";

describe("bounded Neo4j startup readiness", () => {
  it("waits for a recovering database without restarting the application", async () => {
    const probe = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(124).mockResolvedValue(0);
    await expect(waitForNeo4j({ probe, retryMs: 1, budgetMs: 500 })).resolves.toEqual({ attempts: 3 });
  });

  it("fails closed at the deadline instead of selecting mock mode", async () => {
    await expect(waitForNeo4j({ probe: async () => 1, retryMs: 2, budgetMs: 20 }))
      .rejects.toThrow("NEO4J_STARTUP_DEADLINE_EXCEEDED");
  });

  it("does not retry a permanent authentication/configuration failure", async () => {
    const probe = vi.fn().mockResolvedValue(78);
    await expect(waitForNeo4j({ probe })).rejects.toThrow("NEO4J_CONFIGURATION_OR_AUTHENTICATION_FAILED");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("cancels the retry delay promptly", async () => {
    const controller = new AbortController();
    const result = waitForNeo4j({ signal: controller.signal, probe: async () => 1, retryMs: 10_000 });
    setTimeout(() => controller.abort(), 20);
    await expect(result).rejects.toThrow("STARTUP_CANCELLED");
  });

  it("reaps a stalled probe process on timeout", async () => {
    await expect(runBoundedProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 80 }))
      .resolves.toBe(124);
  });

  it("reaps an active probe on cancellation", async () => {
    const controller = new AbortController();
    const result = runBoundedProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(result).rejects.toThrow("STARTUP_CANCELLED");
  });

  it("never runs a probe when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const probe = vi.fn();
    await expect(waitForNeo4j({ signal: controller.signal, probe })).rejects.toThrow("STARTUP_CANCELLED");
    expect(probe).not.toHaveBeenCalled();
  });

  it("requires explicit valid production configuration and preserves explicit mock mode", () => {
    expect(startupMode({ MKG_AGENT_KNOWLEDGE_MODE: "mock" })).toBe("skip");
    expect(() => startupMode({ NODE_ENV: "production" })).toThrow("NEO4J_STARTUP_MODE_INVALID");
    expect(() => startupMode({ MKG_AGENT_KNOWLEDGE_MODE: "neo4j" })).toThrow("NEO4J_STARTUP_CONFIGURATION_MISSING");
    expect(startupMode({ MKG_AGENT_KNOWLEDGE_MODE: "neo4j", MKG_NEO4J_URI: "bolt://127.0.0.1:7687", MKG_NEO4J_USERNAME: "neo4j", MKG_NEO4J_PASSWORD: "test-only" })).toBe("check");
  });

  it("executes through a release symlink and never prints configuration secrets", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "neo4j-startup-"));
    const link = resolve(directory, "wait.mjs");
    symlinkSync(resolve("deploy/scripts/wait-for-neo4j.mjs"), link);
    try {
      const result = spawnSync(process.execPath, [link], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, NODE_ENV: "production", MKG_NEO4J_PASSWORD: "private-test-value" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("NEO4J_STARTUP_MODE_INVALID");
      expect(result.stdout + result.stderr).not.toContain("private-test-value");
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
});
