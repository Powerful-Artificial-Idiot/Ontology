import process from "node:process";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { setTimeout, clearTimeout } from "node:timers";

const scriptPath = fileURLToPath(import.meta.url);

// A separate process gives startup a hard deadline even if a driver call stalls.
export function runBoundedProcess(command, args, { timeoutMs, signal } = {}) {
  return new Promise((resolveResult, reject) => {
    if (signal?.aborted) return reject(new Error("STARTUP_CANCELLED"));
    const child = spawn(command, args, { stdio: "ignore" });
    let timedOut = false;
    let cancelled = false;
    const cancel = () => { cancelled = true; child.kill("SIGKILL"); };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    child.once("error", () => { cleanup(); reject(new Error("PROBE_PROCESS_FAILED")); });
    child.once("close", (code) => {
      cleanup();
      if (cancelled) reject(new Error("STARTUP_CANCELLED"));
      else resolveResult(timedOut ? 124 : code ?? 1);
    });
    if (signal?.aborted) cancel();
  });
}

export async function waitForNeo4j({
  signal,
  budgetMs = 180_000,
  attemptMs = 10_000,
  retryMs = 3_000,
  probe = (options) => runBoundedProcess(process.execPath, [scriptPath, "--probe"], options),
  onAttempt = () => {},
} = {}) {
  const deadline = performance.now() + budgetMs;
  let attempts = 0;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw new Error("STARTUP_CANCELLED");
    const code = await probe({ signal, timeoutMs: Math.max(1, Math.min(attemptMs, deadline - performance.now())) });
    attempts += 1;
    if (signal?.aborted) throw new Error("STARTUP_CANCELLED");
    if (code === 0) return { attempts };
    if (code === 78) throw new Error("NEO4J_CONFIGURATION_OR_AUTHENTICATION_FAILED");
    onAttempt({ attempts });
    const remaining = deadline - performance.now();
    if (remaining > 0) {
      try { await delay(Math.min(retryMs, remaining), undefined, { signal }); }
      catch { throw new Error("STARTUP_CANCELLED"); }
    }
  }
  throw new Error("NEO4J_STARTUP_DEADLINE_EXCEEDED");
}

export function startupMode(environment) {
  const mode = environment.MKG_AGENT_KNOWLEDGE_MODE;
  if (mode === "mock") return "skip";
  if (!mode && environment.NODE_ENV !== "production") return "skip";
  if (mode !== "neo4j") throw new Error("NEO4J_STARTUP_MODE_INVALID");
  if (!environment.MKG_NEO4J_PASSWORD || !environment.MKG_NEO4J_URI || !environment.MKG_NEO4J_USERNAME) {
    throw new Error("NEO4J_STARTUP_CONFIGURATION_MISSING");
  }
  return "check";
}

async function authenticatedProbe() {
  let driver;
  let session;
  try {
    if (startupMode(process.env) !== "check") return 78;
    // Resolve from the deployed application, not from a global installation.
    const require = createRequire(resolve(process.cwd(), "package.json"));
    const neo4j = require("neo4j-driver");
    driver = neo4j.driver(process.env.MKG_NEO4J_URI,
      neo4j.auth.basic(process.env.MKG_NEO4J_USERNAME, process.env.MKG_NEO4J_PASSWORD), {
        connectionTimeout: 4_000,
        connectionAcquisitionTimeout: 4_000,
        maxTransactionRetryTime: 0,
        maxConnectionPoolSize: 1,
      });
    session = driver.session({ database: process.env.MKG_NEO4J_DATABASE ?? "neo4j", defaultAccessMode: neo4j.session.READ });
    const result = await session.run("RETURN 1 AS ready", {}, { timeout: 4_000 });
    return result.records.length === 1 && String(result.records[0].get("ready")) === "1" ? 0 : 1;
  } catch (error) {
    // Never log provider messages, connection strings or credentials.
    return error?.code?.startsWith("Neo.ClientError.Security.")
      || error?.code === "MODULE_NOT_FOUND"
      || error?.name === "TypeError" ? 78 : 1;
  } finally {
    await session?.close().catch(() => {});
    await driver?.close().catch(() => {});
  }
}

async function main() {
  if (process.argv[2] === "--probe") {
    process.exitCode = await authenticatedProbe();
    return;
  }
  if (process.argv.length !== 2) throw new Error("STARTUP_ARGUMENTS_INVALID");
  if (startupMode(process.env) === "skip") {
    process.stdout.write("Neo4j startup check: not required in mock mode.\n");
    return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    process.stdout.write("Waiting for authenticated Neo4j readiness (budget: 180s).\n");
    const result = await waitForNeo4j({
      signal: controller.signal,
      onAttempt: ({ attempts }) => process.stdout.write(`Neo4j not ready; attempt ${attempts}.\n`),
    });
    process.stdout.write(`Neo4j authenticated readiness passed after ${result.attempts} attempt(s).\n`);
  } finally {
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    const allowed = new Set([
      "STARTUP_CANCELLED", "PROBE_PROCESS_FAILED", "NEO4J_CONFIGURATION_OR_AUTHENTICATION_FAILED",
      "NEO4J_STARTUP_DEADLINE_EXCEEDED", "NEO4J_STARTUP_MODE_INVALID",
      "NEO4J_STARTUP_CONFIGURATION_MISSING", "STARTUP_ARGUMENTS_INVALID",
    ]);
    process.stderr.write(`Neo4j startup check failed: ${allowed.has(error?.message) ? error.message : "STARTUP_FAILED"}.\n`);
    process.exitCode = 1;
  });
}
