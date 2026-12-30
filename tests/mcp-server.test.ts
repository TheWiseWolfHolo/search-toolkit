import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const mcpServerScript = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SEARCH_TOOLKIT_")) delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runMcpOnce(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpServerScript, ...args], {
      env: cleanEnv(envOverrides),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mcp-server timed out (args=${args.join(" ")})\nstdout=${stdout}\nstderr=${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test("mcp-server handles --version, -v, --help, -h, and exits 2 on invalid flags or --profile", async () => {
  const ver = await runMcpOnce(["--version"]);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  const verShort = await runMcpOnce(["-v"]);
  assert.equal(verShort.code, 0);
  assert.equal(verShort.stdout.trim(), ver.stdout.trim());

  const help = await runMcpOnce(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /search-toolkit-mcp/);
  assert.match(help.stdout, /--profile full\|curated\|lean/);

  const helpShort = await runMcpOnce(["-h"]);
  assert.equal(helpShort.code, 0);
  assert.equal(helpShort.stdout, help.stdout);

  const unknown = await runMcpOnce(["--unknown-flag"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown option: --unknown-flag/);

  const badProfile = await runMcpOnce(["--profile=bogus"]);
  assert.equal(badProfile.code, 2);
  assert.match(badProfile.stderr, /--profile must be "full", "curated", or "lean"/);

  const missingVal = await runMcpOnce(["--config"]);
  assert.equal(missingVal.code, 2);
  assert.match(missingVal.stderr, /--config requires a value/);
});

test("mcp-server respects --profile and gracefully drains an in-flight tool call across stdin EOF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-mcp-eof-"));
  const configPath = join(dir, "providers.json");

  let requestEntered!: () => void;
  const requestEnteredPromise = new Promise<void>((resolve) => { requestEntered = resolve; });
  let releaseUpstream!: () => void;
  const releaseUpstreamPromise = new Promise<void>((resolve) => { releaseUpstream = resolve; });

  const mockSerper = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.once("end", () => {
      requestEntered();
      void releaseUpstreamPromise.then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          organic: [{ title: "Drained Result", link: "https://drained.example/ok", snippet: "Finished after stdin EOF" }],
        }));
      });
    });
  });
  await new Promise<void>((resolve) => mockSerper.listen(0, "127.0.0.1", resolve));
  const port = (mockSerper.address() as AddressInfo).port;

  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      serper: {
        enabled: true,
        auto: ["search"],
        keys: ["k-mcp-test-1234"],
        integration: { kind: "rest", adapter: "serper", baseUrl: `http://127.0.0.1:${port}/search` },
      },
    },
  }));

  const child = spawn(process.execPath, [mcpServerScript, "--config", configPath, "--profile=lean"], {
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const messages: Array<Record<string, unknown>> = [];
  let stdoutBuf = "";
  let stderr = "";
  const waiters: Array<() => void> = [];
  const waitForId = (id: number, timeoutMs = 10_000): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const check = () => {
        const found = messages.find((msg) => msg.id === id);
        if (found) {
          clearTimeout(timer);
          resolve(found);
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for JSON-RPC id=${id}; seen=${JSON.stringify(messages)}; stderr=${stderr}`));
      }, timeoutMs);
      if (check()) return;
      waiters.push(() => { check(); });
    });

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      messages.push(JSON.parse(trimmed) as Record<string, unknown>);
    }
    for (const notify of waiters.slice()) notify();
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });

  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

  try {
    const send = (payload: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    };

    // 1. Initialize and verify --profile=lean exposes the 7 unified/gateway tools.
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mcp-eof-test", version: "1.0.0" },
      },
    });
    const initResp = await waitForId(1);
    assert.ok(initResp.result, `initialize failed: ${JSON.stringify(initResp)}`);
    send({ method: "notifications/initialized" });

    send({ id: 2, method: "tools/list", params: {} });
    const listResp = await waitForId(2) as { result?: { tools?: Array<{ name: string }> } };
    const toolNames = (listResp.result?.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "fetch_auto", "provider_call", "provider_tools", "search_auto",
      "search_images", "search_pool_status", "search_rotation_probe",
    ]);

    // 2. Start an in-flight search_auto call, wait until upstream receives it, then close stdin (EOF).
    send({ id: 3, method: "tools/call", params: { name: "search_auto", arguments: { query: "drain check" } } });
    await Promise.race([
      requestEnteredPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("upstream request did not arrive")), 10_000)),
    ]);

    // Close stdin while the tool call is still in-flight; server must NOT exit early.
    child.stdin.end();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(child.exitCode, null, "mcp-server must stay alive until the in-flight call finishes");

    // Release upstream -> tool call completes, response flushes, and process exits 0.
    releaseUpstream();
    const callResp = await waitForId(3) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
    assert.equal(callResp.result?.isError, undefined);
    const body = (callResp.result?.content ?? []).map((block) => block.text ?? "").join("\n");
    assert.match(body, /Drained Result/);

    const exitCode = await Promise.race([
      exited,
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    assert.equal(exitCode, 0, `expected exit 0 after stdin EOF drain, got ${String(exitCode)}; stderr=${stderr}`);
  } finally {
    releaseUpstream();
    if (child.exitCode === null) child.kill();
    await new Promise<void>((resolve) => mockSerper.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp-server logs redacted startup toolkit warnings to stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-mcp-warn-"));
  const configPath = join(dir, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    unknownConfigFieldForWarning: true,
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k-test-1234"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));

  const child = spawn(process.execPath, [mcpServerScript, "--config", configPath], {
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  try {
    // Wait until initialization completes and stdin EOF exits cleanly.
    const initReply = new Promise<void>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for initialize; stderr=${stderr}`)), 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes('"id":1')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "warn-test", version: "1.0.0" } },
    })}\n`);
    await initReply;
    assert.match(stderr, /Search Toolkit warning:.*unknownConfigFieldForWarning/);
    child.stdin.end();
    const exitCode = await Promise.race([
      exited,
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
