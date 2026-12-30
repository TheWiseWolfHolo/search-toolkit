import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { integrationFingerprint, ToolCatalogCache } from "../src/catalog.js";
import { FetchCursorStore } from "../src/fetch-cursors.js";
import { keyFingerprint, RotationStore } from "../src/rotation.js";

const cliScript = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function runCli(
  args: string[],
  options: { stdin?: string; env?: Record<string, string | undefined>; nodeArgs?: string[] } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.SEARCH_TOOLKIT_CONFIG;
    delete env.SEARCH_TOOLKIT_PROFILE;
    delete env.SEARCH_TOOLKIT_CACHE;
    delete env.SEARCH_TOOLKIT_ROUTING_PRESET;
    for (const name of Object.keys(env)) if (name.startsWith("SEARCH_TOOLKIT_HUSHKEY_")) delete env[name];
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }

    const child = spawn(process.execPath, [...(options.nodeArgs ?? []), cliScript, ...args], {
      env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out (args=${args.join(" ")})\nstdout=${stdout}\nstderr=${stderr}`));
    }, 15_000);
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin);
    }
  });
}

interface MockHit {
  method: string;
  path: string;
  apiKey: string;
  body: Record<string, unknown>;
}

async function startMockSerper() {
  const hits: MockHit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      if (raw) {
        try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* ignore */ }
      }
      const apiKey = String(req.headers["x-api-key"] ?? "");
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      hits.push({ method: req.method ?? "GET", path, apiKey, body });

      if (apiKey === "bad-key-401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unauthorized key" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (path === "/account") {
        res.end(JSON.stringify({ balance: 1234 }));
      } else if (path === "/search") {
        res.end(JSON.stringify({
          organic: [{ title: `Mock Result for ${String(body.q ?? "")}`, link: "https://example.com/mock", snippet: "Mock snippet text" }],
        }));
      } else if (path === "/images") {
        res.end(JSON.stringify({
          images: [{ title: "Mock Image", imageUrl: "https://example.com/img.jpg", link: "https://example.com/gallery", source: "Example" }],
        }));
      } else if (path === "/lens") {
        res.end(JSON.stringify({
          organic: [{ title: "Lens Match", link: "https://example.com/match", imageUrl: "https://example.com/thumb.jpg", source: "Example" }],
        }));
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/search`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function assertCliError(result: Awaited<ReturnType<typeof runCli>>, exitCode: number, code: string): void {
  assert.equal(result.code, exitCode, result.stderr);
  assert.equal(result.stdout, "");
  const parsed = JSON.parse(result.stderr);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, code);
  assert.ok(parsed.error.message);
}

function fixture(t: TestContext, providers: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "providers.json");
  const statePath = join(dir, "state.db");
  const doc = { version: 2, statePath, providers, ...extra };
  writeFileSync(path, JSON.stringify(doc));
  return { dir, path, statePath, doc, config: ["--config", path] };
}

function serper(keys: string[], baseUrl?: string) {
  return { enabled: true, auto: ["search", "images"], keys, integration: { kind: "rest", adapter: "serper", baseUrl } };
}

function mockFetch(body: string): string[] {
  return ["--import", `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async (url, init) => { ${body} };`)}`];
}

function addPendingRun(db: DatabaseSync, key: string): void {
  db.exec(`CREATE TABLE monid_runs (
    operation TEXT PRIMARY KEY, key_ref TEXT, tool TEXT, digest TEXT, state TEXT, run_id TEXT,
    reported_micros INTEGER, created_at INTEGER, updated_at INTEGER
  )`);
  db.prepare(`INSERT INTO monid_runs VALUES ('op1', ?, 'monid_tinyfish_search', 'digest', 'RUNNING', 'run1', NULL, 1, 1)`)
    .run(keyFingerprint(key));
}

test("CLI rejects invalid commands, missing values and conflicting flags before loading config", async () => {
  for (const args of [
    ["unknown"], ["search"], ["search", "q", "--bogus"], ["search", "q", "--cross=maybe"],
    ["search", "q", "--limit", "--limit"], ["search", "q", "--limit=2", "--limit=3"],
    ["search", "q", "--cross", "--cross=false"], ["images"], ["fetch"], ["call"], ["probe", "serper"],
    ["call", "serper_search", "{broken"], ["call", "serper_search", "[]"], ["call", "tool", "{}", "--input", "-"],
    ["reset", "--all", "0"], ["reset", "serper", "--all"], ["reset"], ["quota", "--slot", "0"],
    ["tools", "--profile", "other"], ["tools", "--provider", "x", "--describe", "y"],
    ["state", "drop"], ["monid"], ["config", "wrong"], ["doctor", "--config="],
  ]) {
    assertCliError(await runCli([...args, "--json"]), 2, "INVALID_ARGUMENT");
  }
});

test("CLI config validate reports offline errors and strict warnings without resolving or echoing keys", async (t) => {
  const { path, statePath, config, doc } = fixture(t, {
    serper: serper(["env:CLI_NEVER_SET", "file:absent", "hushkey:CLI_OTHER"]),
  }, { secrets: { hushkeyMode: "env" } });
  const command = ["config", "validate", ...config, "--json"];
  const valid = await runCli([...command, "--strict"]);
  assert.equal(valid.code, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), { ok: true, path, errors: [], warnings: [] });
  writeFileSync(path, JSON.stringify({ ...doc, providers: { serper: serper(["plaintext-test-key"]) } }));
  const warning = await runCli(command);
  assert.equal(warning.code, 0, warning.stderr);
  assert.equal(JSON.parse(warning.stdout).warnings.length, 1);
  const strict = await runCli([...command, "--strict"]);
  assert.equal(strict.code, 2);
  assert.equal(JSON.parse(strict.stdout).ok, false);
  assert.match(strict.stdout, /plaintext key/);
  assert.doesNotMatch(strict.stdout + strict.stderr, /plaintext-test-key/);
  writeFileSync(path, JSON.stringify({ ...doc, version: 42, statePath: "", profile: "invalid" }));
  const invalid = await runCli(command);
  assert.equal(invalid.code, 2);
  assert.ok(JSON.parse(invalid.stdout).errors.length >= 3);
  const text = await runCli(["config", "validate", ...config]);
  assert.match(text.stdout, /\[error\].*version/);
  assertCliError(await runCli(["config", ...config, "--json"]), 2, "CONFIG_ERROR");
  writeFileSync(path, '{"providers": "plaintext-test-key"');
  const malformed = await runCli(command);
  assert.equal(malformed.code, 2);
  assert.match(JSON.parse(malformed.stdout).errors[0], /Invalid JSON/);
  assert.doesNotMatch(malformed.stdout + malformed.stderr, /plaintext-test-key/);
  assert.equal(existsSync(statePath), false);
});

test("CLI doctor checks SQLite read-only, automatic coverage, stdio and credential references offline", async (t) => {
  const { path, statePath, config, dir, doc } = fixture(t, {
    serper: serper(["env:CLI_DOCTOR_KEY", "file:provider.key", "hushkey:CLI_INJECTED"]),
    local: { enabled: true, auto: ["fetch"], keys: ["env:CLI_DOCTOR_KEY"],
      integration: { kind: "stdio_mcp", command: process.execPath, args: [], envKey: "API_KEY" } },
    disabled: { ...serper(["file:disabled.key"]), enabled: false },
  }, { profile: "curated", secrets: { hushkeyMode: "env" } });
  const env = { CLI_DOCTOR_KEY: "test-env-material", CLI_INJECTED: "test-injected-key" };
  const args = ["doctor", ...config, "--json"];
  writeFileSync(join(dir, "provider.key"), "test-file-material");
  const absent = await runCli(args, { env });
  assert.equal(absent.code, 0, absent.stderr);
  assert.equal(existsSync(statePath), false);
  assert.match(absent.stdout, /parent directory writable/);
  const db = new DatabaseSync(statePath);
  try {
    addPendingRun(db, "test-injected-key");
  } finally {
    db.close();
  }
  const before = readFileSync(statePath);
  const result = await runCli(args, { env });
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /test-env-material|test-file-material|test-injected-key|disabled\.key/);
  const { ok, checks, summary } = JSON.parse(result.stdout);
  assert.equal(ok, true);
  assert.equal(summary.profile, "curated");
  assert.deepEqual(summary.auto, {
    search: { count: 1, providers: ["serper"] }, images: { count: 1, providers: ["serper"] },
    fetch: { count: 1, providers: ["local"] },
  });
  assert.equal(summary.pendingMonidRuns, 1);
  assert.match(result.stdout, /quick_check ok/);
  assert.ok(checks.some((check: { name: string; status: string }) => check.name === "local.command" && check.status === "ok"));
  assert.deepEqual(readFileSync(statePath), before, "doctor must not migrate or create tables");
  writeFileSync(path, JSON.stringify({ ...doc, providers: { serper: serper(["env:CLI_DOCTOR_KEY", "file:absent.key", "hushkey:CLI_INJECTED"]) },
    secrets: { hushkeyUrl: "http://127.0.0.1:1/mcp", hushkeyTokenFile: join(dir, "missing.token") } }));
  const missing = await runCli(args, { env: { CLI_DOCTOR_KEY: " ", CLI_INJECTED: undefined } });
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /environment variable CLI_DOCTOR_KEY missing/);
  assert.match(missing.stdout, /secret file missing/);
  assert.match(missing.stdout, /HushKey token file missing/);
  assert.equal(JSON.parse(missing.stdout).checks.filter((item: { status: string }) => item.status === "warn").length, 4);
  writeFileSync(statePath, "corrupt db");
  const corrupt = await runCli(args);
  assert.equal(corrupt.code, 2);
  assert.equal(JSON.parse(corrupt.stdout).ok, false);
  const noConfig = await runCli(["doctor", "--config", join(dir, "absent.json")]);
  assert.equal(noConfig.code, 2);
  assert.match(noConfig.stdout, /\[fail\] config/);
});

test("CLI state gc previews without writes, prunes obsolete state and expired cursors, and keeps Monid receipts", async (t) => {
  const { config, statePath } = fixture(t, { serper: serper(["file:missing.key"]) });
  const args = ["state", "gc", ...config, "--json"];
  const absent = await runCli([...args, "--dry-run"]);
  assert.equal(absent.code, 0, absent.stderr);
  assert.equal(existsSync(statePath), false);
  const store = new RotationStore(statePath);
  const db = store.database();
  try {
    addPendingRun(db, "old-key");
    db.exec(`
      INSERT INTO key_state (provider, fp) VALUES ('obsolete', 'a'), ('obsolete', 'b'), ('serper', 'c');
      INSERT INTO plan_allowance (provider, fp, remaining, capacity, observed) VALUES ('obsolete', 'a', 1, 2, 3);
      INSERT INTO provider_cursor (provider) VALUES ('obsolete');
      INSERT INTO billing_account (provider, account, reading) VALUES ('obsolete', 'test', '{}');
      CREATE TABLE tool_catalog (provider TEXT PRIMARY KEY);
      INSERT INTO tool_catalog VALUES ('obsolete');
    `);
    store.recordProviderOutcome("obsolete", true, "search");
    store.recordProviderOutcome("serper", false, "images");
    const cursors = new FetchCursorStore(store.stateDb());
    for (const nextOffset of [1, 2]) {
      cursors.issue({ principalScope: "local", policyDigest: "policy", url: "https://example.org", nextOffset,
        revision: "rev", provider: "serper", tool: "fetch_auto" });
    }
    cursors.close();
    db.exec("UPDATE fetch_cursors SET expires_at = 1 WHERE next_offset = 1");
    const counts = { ok: true, removedProviderRows: 7, removedExpiredCursors: 1, preservedPendingMonidRuns: 1 };
    const preview = await runCli([...args, "--dry-run"]);
    assert.equal(preview.code, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout), { ...counts, dryRun: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM key_state").get()?.n, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM fetch_cursors").get()?.n, 2);
    const cleaned = await runCli(args);
    assert.equal(cleaned.code, 0, cleaned.stderr);
    assert.deepEqual(JSON.parse(cleaned.stdout), { ...counts, dryRun: false });
    assert.deepEqual(db.prepare("SELECT provider FROM key_state").all().map((row) => row.provider), ["serper"]);
    assert.deepEqual(db.prepare("SELECT provider FROM provider_health").all().map((row) => row.provider), ["serper:images"]);
    assert.deepEqual(db.prepare("SELECT next_offset FROM fetch_cursors").all().map((row) => row.next_offset), [2]);
    assert.equal(db.prepare("SELECT state FROM monid_runs").get()?.state, "RUNNING");
    const again = await runCli(args);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).removedProviderRows, 0);
  } finally {
    store.close();
  }
});

test("CLI monid reconcile only checks known runs with matching Monid credentials and persists terminal state", async (t) => {
  const { config, path, doc, statePath } = fixture(t, { serper: serper(["hushkey:CLI_OTHER", "file:absent.key"]) },
    { secrets: { hushkeyMode: "env" } });
  const store = new RotationStore(statePath);
  try {
    const db = store.database();
    addPendingRun(db, "cli-test-monid");
    const args = ["monid", "reconcile", ...config, "--json"];
    const pending = await runCli(args);
    assert.equal(pending.code, 0, pending.stderr);
    assert.equal(JSON.parse(pending.stdout).pending[0].run_id, "run1");
    writeFileSync(path, JSON.stringify({ ...doc, providers: {
      ...doc.providers,
      monid: { enabled: true, auto: [], keys: ["hushkey:CLI_MONID"], integration: { kind: "rest", adapter: "monid" } },
    } }));
    const env = { CLI_MONID: "cli-test-monid", CLI_OTHER: undefined };
    const failed = await runCli(args, { env, nodeArgs: mockFetch('throw new Error("offline");') });
    assert.equal(failed.code, 1, failed.stderr);
    assert.equal(JSON.parse(failed.stdout).errors, 1);
    const done = await runCli(args, { env, nodeArgs: mockFetch(`
      if (url !== "https://api.monid.ai/v1/runs/run1" || init.method !== "GET" ||
          init.headers.Authorization !== "Bearer cli-test-monid") throw new Error("unexpected request");
      return Response.json({ runId: "run1", status: "COMPLETED", tag: "search-op1",
        provider: "tinyfish", endpoint: "/free/search",
        billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
    `) });
    assert.equal(done.code, 0, done.stderr);
    assert.deepEqual(JSON.parse(done.stdout), { reconciled: 1, pending: [], errors: 0 });
    const row = db.prepare("SELECT state, reported_micros FROM monid_runs").get();
    assert.equal(row?.state, "COMPLETED");
    assert.equal(row?.reported_micros, 0);
  } finally {
    store.close();
  }
});

test("CLI reset scopes key and health updates to one provider or all configured providers", async (t) => {
  const { config, statePath } = fixture(t, { serper: serper(["first-key", "second-key"]), other: serper(["third-key"]) });
  const store = new RotationStore(statePath);
  try {
    const db = store.database();
    for (const [name, key] of [["serper", "first-key"], ["serper", "second-key"], ["other", "third-key"], ["old", "old-key"]] as const) {
      db.prepare("INSERT INTO key_state (provider, fp, status) VALUES (?, ?, 'exhausted')").run(name, keyFingerprint(key));
      store.recordProviderOutcome(name, true, "search");
    }
    store.recordProviderOutcome("serper", true);
    const args = ["reset", ...config, "--include-health", "--json"];
    const single = await runCli([...args, "serper", "0"]);
    assert.equal(single.code, 0, single.stderr);
    assert.deepEqual(JSON.parse(single.stdout), { ok: true, provider: "serper", slot: 0, cleared: 1, healthCleared: 2 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM provider_health").get()?.n, 2);
    const all = await runCli([...args, "--all"]);
    assert.equal(all.code, 0, all.stderr);
    assert.equal(JSON.parse(all.stdout).cleared, 2);
    assert.equal(JSON.parse(all.stdout).healthCleared, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM provider_health").get()?.n, 0);
    assert.deepEqual(db.prepare("SELECT provider FROM key_state WHERE status = 'exhausted'").all().map((row) => row.provider), ["old"]);
  } finally {
    store.close();
  }
});

test("CLI search merges domain flags and lets --cross=false override thorough routing", async (t) => {
  const mock = await startMockSerper();
  t.after(() => mock.close());
  const { config } = fixture(t, { serper: serper(["cli-search-key"], mock.baseUrl) }, { routing: { preset: "thorough" } });
  const args = ["search", "examples", ...config, "--language", "de-DE", "--domains", "example.com", "--domains=b.org,c.org",
    "--exclude-domains", "x.org,y.org", "--exclude-domains=z.org", "--no-cache", "--json"];
  const off = await runCli([...args, "--cross=false"]);
  assert.equal(off.code, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).structuredContent.searchAuto.crossCheck, undefined);
  assert.equal(mock.hits[0]?.body.hl, "de");
  assert.equal(mock.hits[0]?.body.q, "examples (site:example.com OR site:b.org OR site:c.org) -site:x.org -site:y.org -site:z.org");
  const preset = await runCli(args);
  assert.equal(preset.code, 0, preset.stderr);
  assert.equal(JSON.parse(preset.stdout).structuredContent.searchAuto.crossCheck.status, "unavailable");
  assert.equal(mock.hits.length, 2);
});

test("CLI quota --slot resolves only the requested slot and preserves its number and label", async (t) => {
  const mock = await startMockSerper();
  t.after(() => mock.close());
  const { config } = fixture(t, {
    serper: {
      ...serper([], mock.baseUrl),
      keys: ["file:missing.key", { key: "hushkey:CLI_SLOT", label: "selected" }, "hushkey:CLI_UNSET"],
    },
    other: serper(["env:CLI_UNSET"]),
  }, { secrets: { hushkeyMode: "env" } });
  const env = { CLI_SLOT: "selected-test-key", CLI_UNSET: undefined };
  const result = await runCli(["quota", "serper", "--slot", "1", ...config, "--json"], { env });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout)[0].slot, 1);
  assert.equal(JSON.parse(result.stdout)[0].label, "selected");
  assert.deepEqual(mock.hits.map((hit) => hit.apiKey), ["selected-test-key"]);
  const unavailable = await runCli(["quota", "serper", "--slot", "2", ...config, "--json"], { env });
  assertCliError(unavailable, 5, "AUTH_OR_SECRET_ERROR");
  assert.equal(mock.hits.length, 1);
});

test("CLI tools exposes full cached provider schemas without refreshing a stale MCP catalog", async (t) => {
  const integration = { kind: "remote_mcp", url: "https://example.org/mcp", auth: { kind: "none" } } as const;
  const { config, statePath } = fixture(t, {
    catalog: { enabled: true, auto: [], keys: [], integration },
  }, { shaping: { maxDescriptionChars: 8, maxParamDescriptionChars: 8 } });
  const description = "A complete cached schema with a long description.";
  const catalog = new ToolCatalogCache(statePath);
  try {
    catalog.set("catalog", integrationFingerprint(integration), [{
      name: "lookup", description, inputSchema: { type: "object", properties: { item: { type: "string", description } } },
    }], 1);
  } finally {
    catalog.close();
  }
  const nodeArgs = mockFetch('console.error("unexpected MCP discovery"); throw new Error("offline");');
  const listed = await runCli(["tools", ...config, "--provider", "catalog", "--json"], { nodeArgs });
  assert.equal(listed.code, 0, listed.stderr);
  assert.doesNotMatch(listed.stderr, /unexpected MCP discovery/);
  const tool = JSON.parse(listed.stdout).tools[0];
  assert.equal(tool.description, description);
  assert.equal(tool.inputSchema.properties.item.description, description);
  const described = await runCli(["tools", ...config, "--describe", tool.name], { nodeArgs });
  assert.equal(described.code, 0, described.stderr);
  assert.doesNotMatch(described.stderr, /unexpected MCP discovery/);
  assert.deepEqual(JSON.parse(described.stdout), tool);
});

test("CLI fetch reads outlines, finds passages and resumes a link-aware cursor across processes", async (t) => {
  const { config } = fixture(t, {
    parallel: { enabled: true, auto: ["fetch"], keys: ["test-key"], integration: { kind: "rest", adapter: "parallel" } },
  });
  const url = "https://example.org/document";
  const text = "# Intro\n" + "start here ".repeat(65) + "\n## Next steps\nneedle " + "other information ".repeat(140)
    + "\n\nLinks:\n- https://example.org/link\n- https://example.org/link\n";
  const nodeArgs = mockFetch(`return Response.json(${JSON.stringify({ results: [{ url, full_content: text }] })});`);
  const args = ["fetch", url, ...config, "--no-cache"];
  const outline = await runCli([...args, "--view", "outline"], { nodeArgs });
  assert.equal(outline.code, 0, outline.stderr);
  assert.match(outline.stdout, /Next steps .*chars, @/);
  const found = await runCli([...args, "--find", "needle"], { nodeArgs });
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, /Match 1\/1.*Next steps/);
  const first = await runCli([...args, "--view", "content", "--include-links", "--max-chars", "600", "--json"], { nodeArgs });
  assert.equal(first.code, 0, first.stderr);
  const { cursor } = JSON.parse(first.stdout).structuredContent.searchAuto.page;
  assert.match(cursor, /^c_[\w-]{22}$/);
  const mismatch = await runCli([...args, "--cursor", cursor, "--json"], { nodeArgs });
  assertCliError(mismatch, 2, "INVALID_ARGUMENT");
  assert.match(mismatch.stderr, /Invalid or expired cursor/);
  const next = await runCli([...args, "--cursor", cursor, "--include-links"], { nodeArgs });
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /needle/);
  assert.doesNotMatch(next.stdout, /# Intro/);
  assert.equal(next.stdout.match(/example\.org\/link/g)?.length, 1);
});

test("CLI maps upstream and credential failures to redacted JSON on stderr", async (t) => {
  for (const [status, exitCode, code] of [
    [500, 1, "UPSTREAM_ERROR"], [429, 3, "RATE_LIMITED"], [402, 3, "QUOTA_EXHAUSTED"],
    [451, 4, "POLICY_BLOCKED"], [401, 5, "AUTH_OR_SECRET_ERROR"],
  ] as const) {
    const { config } = fixture(t, { serper: serper(["private-test-key"]) });
    const result = await runCli(["call", "serper_search", '{"query":"test"}', ...config, "--json"], {
      nodeArgs: mockFetch(`return Response.json({ message: "rejected private-test-key" }, { status: ${status}, headers: { "retry-after": "3" } });`),
    });
    assertCliError(result, exitCode, code);
    assert.doesNotMatch(result.stderr, /private-test-key/);
    if (status === 429) assert.equal(JSON.parse(result.stderr).error.retryAfterSeconds, 3);
  }
  const { config } = fixture(t, { serper: serper(["env:CLI_MISSING_KEY"]) });
  const missing = await runCli(["status", ...config, "--json"], { env: { CLI_MISSING_KEY: undefined } });
  assertCliError(missing, 5, "AUTH_OR_SECRET_ERROR");
});

test("CLI migrate-config warns when the saved backup contains plaintext keys", async (t) => {
  for (const flag of [[], ["--json"]]) {
    const { config } = fixture(t, { serper: { ...serper(["private-test-key"]), automatic: true } }, { version: 1 });
    const written = await runCli(["migrate-config", "--write", ...config, ...flag]);
    assert.equal(written.code, 0, written.stderr);
    assert.doesNotMatch(written.stdout + written.stderr, /private-test-key/);
    if (flag.length) assert.equal(JSON.parse(written.stdout).plaintextBackupWarning, true);
    else assert.match(written.stdout, /\.bak-.*plaintext.*Delete.*verifying/);
  }
});

if (process.platform === "win32") {
  test("CLI migrate-config retries transient Windows rename errors without repeating the backup", async (t) => {
    const { config, path, dir } = fixture(t, {}, { version: 1 });
    const inject = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      const errors = ["EPERM", "EBUSY", "EACCES", "EPERM", "EBUSY"];
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(path)} && errors.length) throw Object.assign(new Error("busy"), { code: errors.shift() });
        rename(from, to);
      };
      syncBuiltinESMExports();
    `;
    const result = await runCli(["migrate-config", "--write", ...config], {
      nodeArgs: ["--import", `data:text/javascript,${encodeURIComponent(inject)}`],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 2);
    assert.equal(readdirSync(dir).filter((file) => file.includes(".bak-")).length, 1);
    assert.equal(readdirSync(dir).filter((file) => file.includes(".tmp-")).length, 0);
  });
}

test("CLI version, help at any position, unknown flag rejection, and -- separator handling", async () => {
  const ver = await runCli(["--version"]);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  const verShort = await runCli(["-v"]);
  assert.equal(verShort.code, 0);
  assert.equal(verShort.stdout.trim(), ver.stdout.trim());

  const cmdHelp = await runCli(["search", "--help"]);
  assert.equal(cmdHelp.code, 0);
  assert.match(cmdHelp.stdout, /search-toolkit search <query>/);

  const helpTopic = await runCli(["help", "quota"]);
  assert.equal(helpTopic.code, 0);
  assert.match(helpTopic.stdout, /search-toolkit quota \[provider\]/);

  const unknownFlag = await runCli(["search", "hello", "--bogus-flag"]);
  assert.equal(unknownFlag.code, 2);
  assert.match(unknownFlag.stderr, /Unknown option --bogus-flag for "search"/);

  const badBool = await runCli(["migrate-config", "--write=maybe"]);
  assert.equal(badBool.code, 2);
  assert.match(badBool.stderr, /--write expects true or false/);

  // Value flags must reject the `--` separator instead of consuming it as a literal value.
  const limitDashDash = await runCli(["search", "hello", "--limit", "--"]);
  assert.equal(limitDashDash.code, 2);
  assert.match(limitDashDash.stderr, /--limit requires a value/);

  const inputDashDash = await runCli(["call", "serper_search", "--input", "--"]);
  assert.equal(inputDashDash.code, 2);
  assert.match(inputDashDash.stderr, /--input requires a value/);
});

test("CLI migrate-config respects --write=false dry-run and works offline with unset env:/file: refs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cli-mig-"));
  const configPath = join(dir, "providers.json");
  const originalDoc = {
    version: 1,
    statePath: join(dir, "state.db"),
    providers: {
      serper: {
        enabled: true,
        automatic: true,
        keys: ["env:TEST_CLI_UNSET_ENABLED_KEY_999", "file:/nonexistent/offline-mig.key"],
        integration: { kind: "rest", adapter: "serper" },
        options: { unusedFlag: true },
      },
      disabled_one: {
        enabled: false,
        automatic: false,
        keys: ["env:TEST_CLI_UNSET_DISABLED_KEY"],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(originalDoc, null, 2));

  try {
    const dryRun = await runCli(["migrate-config", "--config", configPath, "--write=false", "--json"]);
    assert.equal(dryRun.code, 0, dryRun.stderr);
    const dryJson = JSON.parse(dryRun.stdout) as { ok: boolean; dryRun: boolean; changes: string[] };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.ok(dryJson.changes.length >= 1);
    assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as { version: number }).version, 1, "--write=false must not modify file");
    assert.equal(readdirSync(dir).filter((f) => f.includes(".bak-")).length, 0);

    const written = await runCli(["migrate-config", "--config", configPath, "--write", "--json"]);
    assert.equal(written.code, 0, written.stderr);
    const writeJson = JSON.parse(written.stdout) as { ok: boolean; dryRun: boolean; backup?: string };
    assert.equal(writeJson.ok, true);
    assert.equal(writeJson.dryRun, false);
    assert.ok(writeJson.backup);
    assert.equal(readdirSync(dir).filter((f) => f.includes(".bak-")).length, 1);

    const updatedRaw = readFileSync(configPath, "utf8");
    const updated = JSON.parse(updatedRaw) as { version: number; providers: { serper: { keys: string[] } } };
    assert.equal(updated.version, 2);
    assert.deepEqual(updated.providers.serper.keys, ["env:TEST_CLI_UNSET_ENABLED_KEY_999", "file:/nonexistent/offline-mig.key"]);

    const clean = await runCli(["migrate-config", "--config", configPath, "--json"]);
    assert.equal(clean.code, 0, clean.stderr);
    assert.deepEqual((JSON.parse(clean.stdout) as { changes: string[] }).changes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI search, images, call (inline/@file/--input/stdin), tools, config, reset, cache-clear, quota, and probe end-to-end offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cli-e2e-"));
  const mock = await startMockSerper();
  const configPath = join(dir, "providers.json");
  const argsFile = join(dir, "call-args.json");
  writeFileSync(argsFile, JSON.stringify({ query: "from-file", limit: 2 }));
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      serper: {
        enabled: true,
        auto: ["search", "images"],
        strategy: "drain",
        keys: ["good-key-123456", "bad-key-401"],
        integration: { kind: "rest", adapter: "serper", baseUrl: mock.baseUrl },
      },
      bad_serper: {
        enabled: true,
        auto: [],
        keys: ["bad-key-401"],
        integration: { kind: "rest", adapter: "serper", baseUrl: mock.baseUrl },
      },
      disabled_serper: {
        enabled: false,
        auto: [],
        keys: ["file:/nonexistent/private/serper.key"],
        integration: { kind: "rest", adapter: "serper", baseUrl: mock.baseUrl },
      },
      vercel_gateway: {
        enabled: true,
        auto: [],
        keys: ["vck-test-key-123456"],
        integration: { kind: "rest", adapter: "vercel_gateway" },
      },
    },
  }));

  try {
    // -- stops option parsing so query starting with -- works cleanly.
    const searched = await runCli(["search", "--config", configPath, "--no-cache", "--", "--not-a-flag"]);
    assert.equal(searched.code, 0, searched.stderr);
    assert.match(searched.stdout, /Mock Result for --not-a-flag/);

    // images: --query vs --image-url and mutual exclusion error.
    const imgQuery = await runCli(["images", "--config", configPath, "--no-cache", "--query", "alpine peaks"]);
    assert.equal(imgQuery.code, 0, imgQuery.stderr);
    assert.match(imgQuery.stdout, /Mock Image/);
    assert.equal(mock.hits.at(-1)?.path, "/images");

    const imgLens = await runCli(["images", "--config", configPath, "--no-cache", "--image-url", "https://example.com/pic.jpg"]);
    assert.equal(imgLens.code, 0, imgLens.stderr);
    assert.match(imgLens.stdout, /Lens Match/);
    assert.equal(mock.hits.at(-1)?.path, "/lens");

    const imgBoth = await runCli(["images", "--config", configPath, "--query", "a", "--image-url", "https://example.com/pic.jpg"]);
    assert.equal(imgBoth.code, 2);
    assert.match(imgBoth.stderr, /Provide either --query or --image-url, not both/);

    // call: inline JSON, @file, --input file, --input - (stdin).
    const callInline = await runCli(["call", "--config", configPath, "serper_search", '{"query":"inline-q","limit":1}']);
    assert.equal(callInline.code, 0, callInline.stderr);
    assert.match(callInline.stdout, /Mock Result for inline-q/);

    const callAtFile = await runCli(["call", "--config", configPath, "serper_search", `@${argsFile}`]);
    assert.equal(callAtFile.code, 0, callAtFile.stderr);
    assert.match(callAtFile.stdout, /Mock Result for from-file/);

    const callInputFile = await runCli(["call", "--config", configPath, "serper_search", "--input", argsFile]);
    assert.equal(callInputFile.code, 0, callInputFile.stderr);
    assert.match(callInputFile.stdout, /Mock Result for from-file/);

    const callStdin = await runCli(["call", "--config", configPath, "serper_search", "--input", "-"], {
      stdin: JSON.stringify({ query: "from-stdin", limit: 1 }),
    });
    assert.equal(callStdin.code, 0, callStdin.stderr);
    assert.match(callStdin.stdout, /Mock Result for from-stdin/);

    // Toolkit schema validation is a usage error in both output modes.
    const badCallHuman = await runCli(["call", "--config", configPath, "serper_search", "{}"]);
    assert.equal(badCallHuman.code, 2);
    assert.equal(badCallHuman.stdout.trim(), "");
    assert.match(badCallHuman.stderr, /Invalid arguments for serper_search/);

    const badCallJson = await runCli(["call", "--config", configPath, "serper_search", "{}", "--json"]);
    assertCliError(badCallJson, 2, "INVALID_ARGUMENT");
    assert.match(badCallJson.stderr, /Invalid arguments for serper_search/);

    // tools: --profile lean --json, --provider, --describe.
    const leanTools = await runCli(["tools", "--config", configPath, "--profile", "lean", "--json"]);
    assert.equal(leanTools.code, 0, leanTools.stderr);
    const leanParsed = JSON.parse(leanTools.stdout) as { tools: Array<{ name: string }> };
    assert.equal(leanParsed.tools.length, 7);

    const providerTools = await runCli(["tools", "--config", configPath, "--provider", "serper"]);
    assert.equal(providerTools.code, 0, providerTools.stderr);
    assert.match(providerTools.stdout, /serper_search/);
    assert.match(providerTools.stdout, /serper_lens/);

    // tools --provider vercel_gateway --json must filter by provider membership (not `vercel_gateway_` prefix).
    const vgToolsJson = await runCli(["tools", "--config", configPath, "--provider", "vercel_gateway", "--json"]);
    assert.equal(vgToolsJson.code, 0, vgToolsJson.stderr);
    const vgParsed = JSON.parse(vgToolsJson.stdout) as { provider: string; tools: Array<{ name: string }> };
    assert.equal(vgParsed.provider, "vercel_gateway");
    assert.deepEqual(
      vgParsed.tools.map((t) => t.name).sort(),
      ["vercel_deepseek_fetch", "vercel_deepseek_search", "vercel_parallel_fast"],
    );

    const described = await runCli(["tools", "--config", configPath, "--describe", "search_auto"]);
    assert.equal(described.code, 0, described.stderr);
    assert.equal((JSON.parse(described.stdout) as { name: string }).name, "search_auto");
    for (const flags of [[], ["--json"]]) {
      const schema = await runCli(["tools", "--config", configPath, "--profile", "lean", "--describe", "vercel_deepseek_fetch", ...flags]);
      assert.equal(schema.code, 0, schema.stderr);
      const expected = vgParsed.tools.find((tool) => tool.name === "vercel_deepseek_fetch");
      assert.deepEqual(JSON.parse(schema.stdout), expected);
      assert.ok(JSON.parse(schema.stdout).inputSchema.properties);
    }
    const missing = await runCli(["tools", "--config", configPath, "--describe", "missing_tool", "--json"]);
    assertCliError(missing, 2, "INVALID_ARGUMENT");
    assert.match(missing.stderr, /Unknown tool: missing_tool/);

    // config, cache-clear, reset.
    const cfgOut = await runCli(["config", "--config", configPath]);
    assert.equal(cfgOut.code, 0, cfgOut.stderr);
    assert.ok(!cfgOut.stdout.includes("good-key-123456"));
    assert.equal((JSON.parse(cfgOut.stdout) as { providers: { serper: { keyCount: number } } }).providers.serper.keyCount, 2);

    const cacheCleared = await runCli(["cache-clear", "--config", configPath, "--json"]);
    assert.equal(cacheCleared.code, 0, cacheCleared.stderr);
    assert.equal((JSON.parse(cacheCleared.stdout) as { ok: boolean }).ok, true);

    const resetOut = await runCli(["reset", "--config", configPath, "serper", "0", "--json"]);
    assert.equal(resetOut.code, 0, resetOut.stderr);
    assert.equal((JSON.parse(resetOut.stdout) as { ok: boolean }).ok, true);

    const badSlot = await runCli(["reset", "--config", configPath, "serper", "9"]);
    assert.equal(badSlot.code, 2);
    assert.match(badSlot.stderr, /slot must be an integer/);

    const before = mock.hits.length;
    const slotQuota = await runCli(["quota", "--config", configPath, "serper", "--slot", "0", "--force", "--json"]);
    assert.equal(slotQuota.code, 0, slotQuota.stderr);
    assert.deepEqual(JSON.parse(slotQuota.stdout).map((row: { slot: number }) => row.slot), [0]);
    assert.deepEqual(mock.hits.slice(before).map((hit) => hit.apiKey), ["good-key-123456"]);
    const invalidQuota = await runCli(["quota", "--config", configPath, "serper", "--slot", "2", "--json"]);
    assertCliError(invalidQuota, 2, "INVALID_ARGUMENT");
    assert.equal(mock.hits.length, before + 1);

    // Mixed and disabled quota rows still exit 1.
    const quotaFail = await runCli(["quota", "--config", configPath, "bad_serper"]);
    assert.equal(quotaFail.code, 1);
    assert.match(quotaFail.stderr, /HTTP 401/);

    const quotaMixed = await runCli(["quota", "--config", configPath, "serper"]);
    assert.equal(quotaMixed.code, 1);
    assert.match(quotaMixed.stdout, /remaining=1234 credits/);
    assert.match(quotaMixed.stderr, /HTTP 401/);

    const hitsBeforeDisabled = mock.hits.length;
    const quotaDisabled = await runCli(["quota", "--config", configPath, "disabled_serper"]);
    assert.equal(quotaDisabled.code, 1);
    assert.match(quotaDisabled.stderr, /provider is disabled/);
    assert.equal(mock.hits.length, hitsBeforeDisabled, "disabled provider quota must not hit network");

    // probe: slot 0 succeeds -> exit 0; slot 1 hits 401 -> stderr + exit 1.
    const probeOk = await runCli(["probe", "--config", configPath, "serper", "health check", "--slot", "0"]);
    assert.equal(probeOk.code, 0, probeOk.stderr);
    assert.match(probeOk.stdout, /serper .*slot 0: ok/);

    const probeFail = await runCli(["probe", "--config", configPath, "serper", "health check", "--slot", "1"]);
    assert.equal(probeFail.code, 1);
    assert.match(probeFail.stderr, /serper .*slot 1: error:/);
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI quota formats account-level rows (row.account, slot === null, and billingMode === invoice)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cli-acct-quota-"));
  const configPath = join(dir, "providers.json");
  const preloadPath = join(dir, "mock-fetch.mjs");
  writeFileSync(preloadPath, `
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("admin-api.exa.ai/team-management/credits")) {
        return new Response(JSON.stringify({ credits_usd: 18.75 }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("api.parallel.ai/account/service/v1/balance")) {
        return new Response(JSON.stringify({ will_invoice: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("unexpected url", { status: 404 });
    };
  `);
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      exa: {
        enabled: true,
        auto: ["search"],
        keys: ["exa-search-key"],
        billingAccounts: { team_a: "env:CLI_TEST_EXA_ADMIN" },
        integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "bearer" } },
      },
      parallel: {
        enabled: true,
        auto: ["search"],
        keys: ["par-search-key"],
        billingAccounts: { corp: "env:CLI_TEST_PAR_ADMIN" },
        integration: { kind: "rest", adapter: "parallel" },
      },
    },
  }));
  const noBillingPath = join(dir, "no-billing.json");
  writeFileSync(noBillingPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state-none.db"),
    providers: {
      exa: {
        enabled: true,
        auto: ["search"],
        keys: ["exa-search-key"],
        integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "bearer" } },
      },
    },
  }));
  try {
    const preloadUrl = pathToFileURL(preloadPath).href;
    const okOut = await runCli(["quota", "--config", configPath], {
      nodeArgs: ["--import", preloadUrl],
      env: { CLI_TEST_EXA_ADMIN: "exa-admin-tok", CLI_TEST_PAR_ADMIN: "par-admin-tok" },
    });
    assert.equal(okOut.code, 0, okOut.stderr);
    assert.match(okOut.stdout, /exa account team_a\s+remaining=18\.75 USD/);
    assert.match(okOut.stdout, /parallel account corp\s+billing=invoice/);

    // Missing billingAccounts produces slot === null -> "billing account" label on stderr.
    const missingOut = await runCli(["quota", "--config", noBillingPath, "exa"]);
    assert.equal(missingOut.code, 1);
    assert.match(missingOut.stderr, /exa billing account\s+error: no separate billingAccounts credential configured/);

    // Unset account credential produces row.account error line without network calls.
    const unsetOut = await runCli(["quota", "--config", configPath, "exa"], {
      env: { CLI_TEST_EXA_ADMIN: undefined },
    });
    assert.equal(unsetOut.code, 1);
    assert.match(unsetOut.stderr, /exa account team_a\s+error:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI monid reconcile resolves env: and file: credentials and warns on unmatched pending receipts", async (t) => {
  const { dir, path, statePath, config, doc } = fixture(t, {
    monid: {
      enabled: true,
      auto: [],
      keys: ["env:CLI_MONID_ENV_KEY", "file:monid.key"],
      integration: { kind: "rest", adapter: "monid" },
    },
  });
  writeFileSync(join(dir, "monid.key"), "cli-file-monid-secret\n");
  const store = new RotationStore(statePath);
  try {
    const db = store.database();
    db.exec(`CREATE TABLE monid_runs (
      operation TEXT PRIMARY KEY, key_ref TEXT, tool TEXT, digest TEXT, state TEXT, run_id TEXT,
      reported_micros INTEGER, created_at INTEGER, updated_at INTEGER
    )`);
    db.prepare(`INSERT INTO monid_runs VALUES
      ('op-env', ?, 'monid_tinyfish_search', 'd1', 'RUNNING', 'run-env', NULL, 1, 1),
      ('op-file', ?, 'monid_tinyfish_search', 'd2', 'RUNNING', 'run-file', NULL, 1, 1),
      ('op-orphan', ?, 'monid_tinyfish_search', 'd3', 'RUNNING', 'run-orphan', NULL, 1, 1)`)
      .run(keyFingerprint("cli-env-monid-secret"), keyFingerprint("cli-file-monid-secret"), keyFingerprint("unconfigured-monid-secret"));

    const mockScript = `
      const auth = init.headers.Authorization;
      if (url === "https://api.monid.ai/v1/runs/run-env" && auth === "Bearer cli-env-monid-secret") {
        return Response.json({ runId: "run-env", status: "COMPLETED", tag: "search-op-env",
          provider: "tinyfish", endpoint: "/free/search",
          billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
      }
      if (url === "https://api.monid.ai/v1/runs/run-file" && auth === "Bearer cli-file-monid-secret") {
        return Response.json({ runId: "run-file", status: "COMPLETED", tag: "search-op-file",
          provider: "tinyfish", endpoint: "/free/search",
          billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
      }
      throw new Error("unexpected request " + url);
    `;
    const env = { CLI_MONID_ENV_KEY: "cli-env-monid-secret" };
    const result = await runCli(["monid", "reconcile", ...config, "--json"], { env, nodeArgs: mockFetch(mockScript) });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      reconciled: number;
      pending: Array<{ run_id: string }>;
      errors: number;
      unmatchedPending?: number;
      warning?: string;
    };
    assert.equal(parsed.reconciled, 2);
    assert.equal(parsed.errors, 0);
    assert.deepEqual(parsed.pending.map((row) => row.run_id), ["run-orphan"]);
    assert.equal(parsed.unmatchedPending, 1);
    assert.match(parsed.warning ?? "", /no configured Monid key matches/i);

    // Non-JSON mode prints warning on stderr for unmatched pending receipt.
    const human = await runCli(["monid", "reconcile", ...config], { env, nodeArgs: mockFetch('throw new Error("no network expected");') });
    assert.equal(human.code, 0);
    assert.match(human.stdout, /Monid: 0 reconciled, 1 pending, 0 errors/);
    assert.match(human.stderr, /warning:.*1 pending Monid receipt/i);

    // Disabled monid emits clear warning mentioning provider is not enabled.
    writeFileSync(path, JSON.stringify({ ...doc, providers: {
      monid: { enabled: false, auto: [], keys: ["env:CLI_MONID_ENV_KEY"], integration: { kind: "rest", adapter: "monid" } },
    } }));
    const disabled = await runCli(["monid", "reconcile", ...config, "--json"], { env });
    assert.equal(disabled.code, 0, disabled.stderr);
    assert.match(JSON.parse(disabled.stdout).warning ?? "", /not enabled/i);
  } finally {
    store.close();
  }
});

test("CLI early --json detection honors --json=true/1/yes on parse-time errors and stops at --", async () => {
  for (const jsonFlag of ["--json=true", "--json=1", "--json=yes", "--json=TRUE"]) {
    assertCliError(await runCli(["search", "q", "--bogus", jsonFlag]), 2, "INVALID_ARGUMENT");
    assertCliError(await runCli(["unknown-cmd", jsonFlag]), 2, "INVALID_ARGUMENT");
  }

  // --json=false and --json after `--` must emit plain text errors, not JSON envelopes.
  for (const args of [
    ["search", "q", "--bogus", "--json=false"],
    ["search", "q", "--bogus", "--", "--json"],
    ["search", "q", "--bogus", "--", "--json=true"],
  ]) {
    const res = await runCli(args);
    assert.equal(res.code, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Unknown option --bogus/);
    assert.throws(() => JSON.parse(res.stderr), "stderr should be plain text, not JSON");
  }

  for (const args of [["search", "q", "--version"], ["search", "q", "-v"]]) {
    const res = await runCli(args);
    assert.equal(res.code, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Unknown option (?:-v|--version) for "search"/);
  }
});
