import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { prioritizeRenewable, recordIncludedCredits } from "../src/allowance.js";
import { integrationFingerprint, ToolCatalogCache } from "../src/catalog.js";
import { migrateConfig, normalizeConfig } from "../src/config.js";
import { classifyFailure, ProviderFaultError, SecretUnavailableError } from "../src/errors.js";
import { callWithRotation } from "../src/keys.js";
import { clearKnownSecretsForTest, redact, registerKnownSecrets } from "../src/provenance.js";
import { readQuota } from "../src/quota.js";
import { RestProvider, type RestAdapter } from "../src/rest/base.js";
import { maskKey, RotationStore } from "../src/rotation.js";
import {
  DEFAULT_HUSHKEY_TIMEOUT_MS, isUnresolvedSecretRef, parseHushkeyRef, resolveBillingCredentials,
  resolveConfigHushkeySecrets, resolveHushkeySecrets, resolveSecretsOptions, SecretCoordinator, HushkeyResolutionError,
} from "../src/secrets.js";
import { poolStatus } from "../src/status.js";
import { SearchToolkit, SECRET_RESOLUTION_COOLDOWN_MS } from "../src/toolkit.js";
import type { ProviderConfig, ToolkitConfig } from "../src/types.js";

test("parseHushkeyRef and isUnresolvedSecretRef handle universal hushkey references", () => {
  assert.equal(parseHushkeyRef("hushkey:KEENABLE_API_KEY_1"), "KEENABLE_API_KEY_1");
  assert.equal(parseHushkeyRef("  hushkey:EXA_KEY_MAIN  "), "EXA_KEY_MAIN");
  assert.equal(parseHushkeyRef("hushkey:bad-dash"), undefined);
  assert.equal(parseHushkeyRef("env:FOO"), undefined);
  assert.equal(isUnresolvedSecretRef("hushkey:KEENABLE_API_KEY_1"), true);
  assert.equal(isUnresolvedSecretRef("env:FOO"), true);
  assert.equal(isUnresolvedSecretRef("file:/tmp/key"), true);
  assert.equal(isUnresolvedSecretRef("keen_real_secret_value"), false);
});

test("registerKnownSecrets ignores hushkey: refs and redact recognizes keen_ prefix", () => {
  clearKnownSecretsForTest();
  registerKnownSecrets(["hushkey:KEENABLE_API_KEY_1", "keen_testkey1234567890"]);
  assert.equal(redact("ref is hushkey:KEENABLE_API_KEY_1"), "ref is hushkey:KEENABLE_API_KEY_1");
  assert.equal(redact("leaked keen_testkey1234567890 here"), "leaked <redacted> here");
  assert.equal(redact("unregistered keen_abcdef1234567890 here"), "unregistered <redacted> here");
  clearKnownSecretsForTest();
});

test("universal hushkey: refs validate on any provider and billingAccounts, and migrateConfig hoists legacy monid.options.hushkeyCli", () => {
  const cliPath = process.platform === "win32" ? "C:\\Hushkey\\cli.js" : "/opt/hushkey/cli.js";
  const raw = {
    version: 2,
    statePath: "state.db",
    providers: {
      brave: {
        enabled: true,
        auto: ["search"],
        keys: [
          { key: "hushkey:BRAVE_KEY_1", account: "org-a", label: "primary" },
          { key: "hushkey:BRAVE_KEY_2", account: "org-b" },
        ],
        integration: { kind: "rest", adapter: "brave" },
      },
      parallel: {
        enabled: true,
        auto: ["search"],
        keys: ["par-key-1"],
        billingAccounts: { main: "hushkey:PARALLEL_ADMIN_TOKEN" },
        integration: { kind: "rest", adapter: "parallel" },
      },
      monid: {
        enabled: true,
        auto: ["search"],
        strategy: "drain",
        keys: [{ key: "hushkey:MONID_API_KEY_1", label: "m1" }],
        integration: { kind: "rest", adapter: "monid" },
        options: { hushkeyCli: cliPath },
      },
    },
  };

  const { config, notes } = normalizeConfig(raw);
  assert.deepEqual(notes, []);
  assert.equal(config.providers.brave?.keyMeta?.[0]?.account, "org-a");
  assert.equal(config.providers.parallel?.billingAccounts?.main, "hushkey:PARALLEL_ADMIN_TOKEN");

  const { document, changes } = migrateConfig(raw);
  assert.equal((document.secrets as { hushkeyCli?: string }).hushkeyCli, cliPath);
  assert.equal((document.providers as Record<string, { options?: unknown }>).monid?.options, undefined);
  assert.ok(changes.some((c) => c.includes("monid.options.hushkeyCli moved to top-level secrets.hushkeyCli")));
});

test("resolveConfigHushkeySecrets supports zero-spawn fast path, env mode, and single batched MCP bridge", async () => {
  const envKeyA = "ST_TEST_HK_ALPHA";
  const envKeyB = "ST_TEST_HK_BETA";
  const prevA = process.env[envKeyA];
  const prevB = process.env[envKeyB];
  process.env[envKeyA] = "resolved-alpha-secret-value";
  process.env[envKeyB] = "resolved-beta-secret-value";
  try {
    const config: ToolkitConfig = {
      version: 2,
      statePath: ":memory:",
      secrets: { hushkeyMode: "env" },
      providers: {
        brave: {
          enabled: true,
          auto: ["search"],
          keys: [`hushkey:${envKeyA}`, `hushkey:${envKeyB}`],
          keyRefs: [`hushkey:${envKeyA}`, `hushkey:${envKeyB}`],
          integration: { kind: "rest", adapter: "brave" },
        },
      },
    };
    await resolveConfigHushkeySecrets(config);
    assert.deepEqual(config.providers.brave?.keys, ["resolved-alpha-secret-value", "resolved-beta-secret-value"]);
    assert.deepEqual(config.providers.brave?.keyRefs, [`hushkey:${envKeyA}`, `hushkey:${envKeyB}`]);
    assert.equal(redact("oops resolved-alpha-secret-value"), "oops <redacted>");
  } finally {
    if (prevA === undefined) delete process.env[envKeyA];
    else process.env[envKeyA] = prevA;
    if (prevB === undefined) delete process.env[envKeyB];
    else process.env[envKeyB] = prevB;
  }

  // Batched mock HushKey MCP CLI resolves multiple secrets in a SINGLE spawn + bridge transfer!
  const dir = mkdtempSync(join(tmpdir(), "st-hushkey-mock-"));
  const mockCli = join(dir, "mock-hushkey-cli.mjs");
  const counterFile = join(dir, "spawn-count.txt");
  writeFileSync(mockCli, `
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const VAULT = {
  MOCK_SECRET_ONE: "keen_mock_secret_one_value_1111",
  MOCK_SECRET_TWO: "keen_mock_secret_two_value_2222",
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-hushkey", version: "1.0.0" } },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "list_secrets") {
      const found = (args.names || []).filter((n) => Object.hasOwn(VAULT, n)).map((n) => ({ name: n }));
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ secrets: found }) }] },
      }) + "\\n");
    } else if (name === "run_with_secrets") {
      appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
      const childEnv = { ...process.env };
      for (const binding of args.secrets || []) {
        const [envName, secName] = binding.split("=");
        childEnv[envName] = VAULT[secName];
      }
      const [cmd, ...cmdArgs] = args.argv;
      const res = spawnSync(cmd, cmdArgs, { input: args.stdin, env: childEnv, encoding: "utf8" });
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ exitCode: res.status ?? 1 }) }] },
      }) + "\\n");
    }
  }
}
`, "utf8");

  try {
    const resolved = await resolveHushkeySecrets(["MOCK_SECRET_ONE", "MOCK_SECRET_TWO"], {
      hushkeyCli: mockCli,
      hushkeyMode: "mcp",
      timeoutMs: 15_000,
    });
    assert.equal(resolved.get("MOCK_SECRET_ONE"), "keen_mock_secret_one_value_1111");
    assert.equal(resolved.get("MOCK_SECRET_TWO"), "keen_mock_secret_two_value_2222");
    assert.equal(redact("leak keen_mock_secret_one_value_1111"), "leak <redacted>");
    const spawnLines = readFileSync(counterFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(spawnLines.length, 1, "Multiple HushKey secrets must resolve in a SINGLE batched run_with_secrets call");

    await assert.rejects(
      resolveHushkeySecrets(["MOCK_SECRET_ONE", "NONEXISTENT_SECRET"], {
        hushkeyCli: mockCli,
        hushkeyMode: "mcp",
        timeoutMs: 10_000,
      }),
      /missing from Hushkey: NONEXISTENT_SECRET/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hushkey runtime rejects query and fragment, env mode and CLI override configuration", async (t) => {
  process.env.SEARCH_TOOLKIT_HUSHKEY_MODE = "env";
  process.env.SEARCH_TOOLKIT_HUSHKEY_CLI = "override-cli";
  t.after(() => { delete process.env.SEARCH_TOOLKIT_HUSHKEY_MODE; delete process.env.SEARCH_TOOLKIT_HUSHKEY_CLI; });
  const options = resolveSecretsOptions({ providers: {}, secrets: { hushkeyMode: "mcp", hushkeyCli: "configured" } });
  assert.equal(options.hushkeyMode, "env");
  assert.equal(options.hushkeyCli, "override-cli");
  for (const suffix of ["?token=never-read", "#private"]) {
    await assert.rejects(resolveHushkeySecrets(["ST_TEST_REF"], {
      hushkeyMode: "mcp", hushkeyUrl: "http://127.0.0.1/mcp" + suffix,
    }), /query parameters or a fragment/);
  }
});

test("Hushkey fallback requires an actual HTTP connection refusal and an explicit stdio target", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-refusal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = createControllableMockHushkeyCli(dir);
  const options = { hushkeyUrl: "http://127.0.0.1:1234/mcp", hushkeyMode: "mcp" as const, hushkeyCli: mock.cliPath };
  let code = "ECONNREFUSED";
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect failed"), { code }) });
  });
  const names = ["LAZY_KEENABLE_KEY_1"];
  await assert.rejects(resolveHushkeySecrets(names, options), /fetch failed/);
  assert.equal(mock.readSpawns(), 0);
  const result = await resolveHushkeySecrets(names, { ...options, hushkeyFallback: "stdio" });
  assert.equal(result.size, 1);
  code = "ETIMEDOUT";
  await assert.rejects(resolveHushkeySecrets(names, { ...options, hushkeyFallback: "stdio" }), /fetch failed/);
  assert.equal(mock.readSpawns(), 1);
});

test("SecretCoordinator merges providers, scopes cooldowns and discards cancelled generations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-secret-coordinator-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = createControllableMockHushkeyCli(dir);
  const coordinator = new SecretCoordinator();
  const options = { hushkeyCli: mock.cliPath, hushkeyMode: "mcp" as const };
  const one = "LAZY_KEENABLE_KEY_1";
  const two = "LAZY_MCP_KEY_1";
  const batches = await Promise.all([coordinator.resolve([one], options), coordinator.resolve([two], options)]);
  assert.equal(mock.readSpawns(), 1);
  assert.deepEqual(batches.map((batch) => [...batch.resolved.keys()]), [[one], [two]]);
  const missing = await coordinator.resolve(["ST_TEST_DOES_NOT_EXIST"], options);
  assert.equal(missing.reasons.get("ST_TEST_DOES_NOT_EXIST"), "secret_missing");
  mock.setMode("fail:vault locked Bearer do-not-echo-this-credential");
  const failed = await coordinator.resolve([one], options);
  assert.equal(failed.reasons.get(one), "vault_locked");
  assert.doesNotMatch(failed.errors.get(one)!, /do-not-echo/);
  const cooling = await coordinator.resolve([two], options);
  assert.match(cooling.errors.get(two)!, /cooling down/);
  assert.equal(mock.readSpawns(), 2);
  coordinator.invalidate();
  mock.setMode("fail:approval denied");
  await assert.rejects(resolveHushkeySecrets([one], options),
    (error: unknown) => error instanceof HushkeyResolutionError && error.reason === "approval_denied");
  mock.setMode("ok");
  const config: ToolkitConfig = {
    version: 2, statePath: ":memory:", secrets: options, providers: {
      example: { enabled: true, auto: [], keys: ["hushkey:" + one], integration: { kind: "rest", adapter: "brave" } },
    },
  };
  const stale = coordinator.ensureProviderSecrets(config, "example");
  coordinator.invalidate();
  await assert.rejects(stale, { name: "AbortError" });
  assert.equal(config.providers.example!.keys[0], "hushkey:" + one);
  const changed = resolveConfigHushkeySecrets(config);
  config.providers.example!.keys[0] = "replacement-value";
  await assert.rejects(changed, { name: "AbortError" });
  assert.equal(config.providers.example!.keys[0], "replacement-value");
});

test("account-aware key pool skips exhausted sibling slots, propagates passive balance/allowance, and deduplicates readQuota", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-account-pool-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const originalFetch = globalThis.fetch;
  try {
    const config: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      keys: ["key-org1-a", "key-org1-b", "key-org2-a"],
      keyMeta: [
        { account: "org_1", label: "org1-a" },
        { account: "org_1", label: "org1-b" },
        { account: "org_2", label: "org2-a" },
      ],
      integration: { kind: "rest", adapter: "you" },
    };

    // 1. callWithRotation skips org_1 sibling slot 1 when slot 0 fails with account-scoped quota exhaustion!
    const triedSlots: number[] = [];
    const answer = await callWithRotation(rotation, "you", config, { tools: ["you_search"] }, async (sel) => {
      triedSlots.push(sel.slot);
      if (sel.account === "org_1") {
        throw new ProviderFaultError("account out of credits", {
          scope: "key", acceptance: "not_accepted", status: 402, keyFault: "exhausted", stopProviderFailover: false, accountScoped: true,
        });
      }
      return { ok: true, slot: sel.slot, account: sel.account };
    });
    assert.deepEqual(triedSlots, [0, 2]);
    assert.deepEqual(answer, { ok: true, slot: 2, account: "org_2" });

    // 1b. Explicit single-key fault (without accountScoped, e.g. Exa API_KEY_BUDGET_EXCEEDED) DOES try sibling slot 1 in org_1!
    const singleKeyTried: number[] = [];
    const exaCfg: ProviderConfig = { ...config, integration: { kind: "rest", adapter: "exa" } };
    const singleKeyAnswer = await callWithRotation(rotation, "exa", exaCfg, { tools: ["exa_search"] }, async (sel) => {
      singleKeyTried.push(sel.slot);
      if (sel.slot === 0) {
        throw new ProviderFaultError("API_KEY_BUDGET_EXCEEDED", {
          scope: "key", acceptance: "not_accepted", status: 402, keyFault: "exhausted", stopProviderFailover: false,
        });
      }
      return { ok: true, slot: sel.slot };
    });
    assert.deepEqual(singleKeyTried, [0, 1]);
    assert.deepEqual(singleKeyAnswer, { ok: true, slot: 1 });

    // 1c. Workspace 402 (e.g. Exa TEAM_BUDGET_EXCEEDED) skips org_1 sibling slot 1 and rotates to org_2 slot 2!
    const wsTried: number[] = [];
    const wsCfg: ProviderConfig = { ...config, integration: { kind: "rest", adapter: "keenable" } };
    const wsAnswer = await callWithRotation(rotation, "keenable", wsCfg, { tools: ["keenable_search"] }, async (sel) => {
      wsTried.push(sel.slot);
      if (sel.account === "org_1") {
        throw new ProviderFaultError("TEAM_BUDGET_EXCEEDED", {
          scope: "workspace", acceptance: "not_accepted", status: 402, stopProviderFailover: false,
        });
      }
      return { ok: true, slot: sel.slot, account: sel.account };
    });
    assert.deepEqual(wsTried, [0, 2]);
    assert.deepEqual(wsAnswer, { ok: true, slot: 2, account: "org_2" });

    // 2. Passive recordBalance + recordAllowance on RestProvider propagates to sibling slots in same account!
    const adapter: RestAdapter = {
      tools: () => [{
        name: "you_search",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      }],
      call: async (_tool, _args, _key, _cfg, ctx) => {
        ctx?.recordBalance?.({ remaining: 380, unit: "USD", scope: "account" });
        ctx?.recordAllowance?.({ remaining: 380, capacity: 400, unit: "USD", scope: "account" });
        return { items: [{ title: "T", url: "https://example.com", text: "ok" }] };
      },
    };
    const rest = new RestProvider("you", config, rotation, adapter);
    await rest.bindings()[0]!.call({ query: "hello" }, { slot: 0 });
    const ownerView = poolStatus(rotation, "you", config, true, true) as {
      keys: Array<{ slot: number; account?: string; status: { quota_remaining?: number } }>;
    };
    assert.equal(ownerView.keys[0]?.account, "org_1");
    assert.equal(ownerView.keys[0]?.status.quota_remaining, 380);
    assert.equal(ownerView.keys[1]?.status.quota_remaining, 380);
    assert.equal(ownerView.keys[2]?.status.quota_remaining, undefined);

    // Non-owner view hides account & label!
    const clientView = poolStatus(rotation, "you", config, true, false) as {
      keys: Array<{ slot: number; account?: string; label?: string }>;
    };
    assert.equal(clientView.keys[0]?.account, undefined);
    assert.equal(clientView.keys[0]?.label, undefined);

    // 3. Account-scoped readQuota deduplicates HTTP calls across sibling slots sharing account!
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return Response.json({ data: { attributes: { balance: 2500 } } });
    };
    const quotaRows = await readQuota("you", config, rotation, { force: true });
    assert.equal(fetchCalls, 2); // 1 for org_1 (covers slots 0 & 1), 1 for org_2 (slot 2)
    assert.equal(quotaRows.length, 3);
    assert.equal(quotaRows[1]?.cached, true);
    assert.equal(quotaRows[1]?.remaining, 2500);
  } finally {
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unit-aware plan_allowance supports USD allowances below 5.00 near cycle renewal", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-allowance-usd-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  try {
    const now = Date.now();
    // $4.00 remaining out of $10.00 (40%), renewing in 2 days -> must qualify for USD floor ($0.05), NOT fail integer <5!
    recordIncludedCredits(rotation, "keenable", "keen-key-1", 4.0, 10.0, now, now + 2 * 86_400_000, "USD");
    const cfg: ToolkitConfig = {
      version: 2,
      statePath: join(dir, "state.db"),
      providers: {
        parallel: { enabled: true, auto: ["search"], keys: ["p1"], integration: { kind: "rest", adapter: "parallel" } },
        keenable: { enabled: true, auto: ["search"], keys: ["keen-key-1"], integration: { kind: "rest", adapter: "brave" } },
      },
    };
    const ctx = {
      config: cfg,
      rotation,
      bindings: new Map(),
      noteOutcome: () => undefined,
      noteLatency: () => undefined,
    };
    const mkEntry = (provider: string, tool: string, peer: boolean) => ({
      candidate: { name: tool, peer },
      candidateRank: 1,
      binding: {
        provider,
        upstreamName: tool,
        exposed: { name: tool, inputSchema: { type: "object" as const } },
        call: async () => ({}),
      },
    });
    const ordered = prioritizeRenewable(
      [mkEntry("parallel", "parallel_search", true), mkEntry("keenable", "keenable_search", true)],
      ctx,
      "search",
    );
    assert.equal(ordered[0]?.binding.provider, "keenable");
    assert.equal(ordered[0]?.candidate.promotedByAllowance, true);
  } finally {
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProviderFaultError separates stopProviderFailover=false from MonidError strict stop", () => {
  const failoverFault = classifyFailure(new ProviderFaultError("org rate limit", {
    scope: "workspace", acceptance: "not_accepted", status: 429, stopProviderFailover: false,
  }));
  assert.equal(failoverFault.kind, "shared_rate_limit");
  assert.equal(failoverFault.failoverProvider, true);
  assert.equal(failoverFault.benchKey, false);

  const keyBudgetFault = classifyFailure(new ProviderFaultError("API_KEY_BUDGET_EXCEEDED", {
    scope: "key", acceptance: "not_accepted", status: 402, keyFault: "exhausted", stopProviderFailover: false,
  }));
  assert.equal(keyBudgetFault.kind, "quota_exhausted");
  assert.equal(keyBudgetFault.benchKey, true);
  assert.equal(keyBudgetFault.retryNextKey, true);
  assert.equal(keyBudgetFault.failoverProvider, true);
});

test("SearchToolkit.initialize keeps lazy REST HushKey providers registered, degrades uncached MCP HushKey failures, and fails over cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-partial-hk-"));
  const cfgPath = join(dir, "providers.json");
  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    secrets: { hushkeyMode: "env" },
    providers: {
      exa: {
        enabled: true,
        auto: ["search"],
        keys: ["hushkey:ST_MISSING_EXA_SECRET_999"],
        integration: { kind: "rest", adapter: "exa" },
      },
      uncached_mcp: {
        enabled: true,
        auto: [],
        keys: ["hushkey:ST_MISSING_MCP_SECRET_999"],
        integration: { kind: "remote_mcp", url: "http://127.0.0.1:1/mcp", auth: { kind: "bearer" } },
      },
      you: {
        enabled: true,
        auto: ["search"],
        keys: ["you-inline-healthy-key"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));
  const prevMissingExa = process.env.ST_MISSING_EXA_SECRET_999;
  const prevMissingMcp = process.env.ST_MISSING_MCP_SECRET_999;
  delete process.env.ST_MISSING_EXA_SECRET_999;
  delete process.env.ST_MISSING_MCP_SECRET_999;
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const stderrLogs: string[] = [];
  console.error = (...args: unknown[]) => { stderrLogs.push(args.map(String).join(" ")); };
  globalThis.fetch = async (input) => {
    assert.match(String(input), /ydc-index\.io|you\.com/i);
    return Response.json({
      results: { web: [{ title: "You Fallback", url: "https://you.example/fallback", snippets: ["healthy fallback"] }] },
    });
  };
  const toolkit = new SearchToolkit(cfgPath);
  try {
    await toolkit.initialize();
    const tools = toolkit.listTools().map((t) => t.name);
    assert.ok(tools.includes("you_search"), "Healthy provider must remain registered");
    assert.ok(tools.includes("exa_search"), "REST HushKey provider must register lazily without eager resolution");
    const status = toolkit.status(true) as {
      warnings: string[];
      providers: Array<{ name: string; rotation: { keys: Array<{ masked: string }> } }>;
    };
    assert.ok(
      status.warnings.some((w) => w.includes("uncached_mcp:") && w.includes("ST_MISSING_MCP_SECRET_999")),
      "Uncached MCP provider with missing HushKey secret must degrade into warnings without crashing startup",
    );
    assert.equal(
      status.providers.find((p) => p.name === "exa")?.rotation.keys[0]?.masked,
      "<hushkey:pending>",
    );

    // Calling search_auto fails over smoothly from missing-secret exa to healthy you!
    const autoResult = await toolkit.callTool("search_auto", { query: "lazy failover test", quality: "max" }) as {
      structuredContent: { route: { provider: string } };
    };
    assert.equal(autoResult.structuredContent.route.provider, "you");
    assert.ok(stderrLogs.some((line) => line.includes("exa") && line.includes("cooling down")));
  } finally {
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
    await toolkit.close();
    if (prevMissingExa !== undefined) process.env.ST_MISSING_EXA_SECRET_999 = prevMissingExa;
    if (prevMissingMcp !== undefined) process.env.ST_MISSING_MCP_SECRET_999 = prevMissingMcp;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createControllableMockHushkeyCli(dir: string): {
  cliPath: string;
  counterFile: string;
  modeFile: string;
  readSpawns: () => number;
  setMode: (mode: string) => void;
} {
  const cliPath = join(dir, "mock-hushkey-lazy.mjs");
  const counterFile = join(dir, "spawns.log");
  const modeFile = join(dir, "mode.txt");
  writeFileSync(modeFile, "ok", "utf8");
  writeFileSync(cliPath, `
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";

const VAULT = {
  LAZY_KEENABLE_KEY_1: "keen_lazy_resolved_secret_1111",
  LAZY_MCP_KEY_1: "mcp_lazy_resolved_secret_2222",
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-hushkey", version: "1.0.0" } },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "list_secrets") {
      const found = (args.names || []).filter((n) => Object.hasOwn(VAULT, n)).map((n) => ({ name: n }));
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ secrets: found }) }] },
      }) + "\\n");
    } else if (name === "run_with_secrets") {
      appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
      const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (mode.startsWith("delay:")) {
        const ms = Number(mode.slice(6)) || 100;
        await new Promise((r) => setTimeout(r, ms));
      }
      if (mode.startsWith("fail:")) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: mode.slice(5) }] },
        }) + "\\n");
        continue;
      }
      if (mode === "cancel") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify({ exitCode: 1 }) }] },
        }) + "\\n");
        continue;
      }
      const childEnv = { ...process.env };
      for (const binding of args.secrets || []) {
        const [envName, secName] = binding.split("=");
        childEnv[envName] = VAULT[secName];
      }
      const [cmd, ...cmdArgs] = args.argv;
      const res = spawnSync(cmd, cmdArgs, { input: args.stdin, env: childEnv, encoding: "utf8" });
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ exitCode: res.status ?? 1 }) }] },
      }) + "\\n");
    }
  }
}
`, "utf8");
  return {
    cliPath,
    counterFile,
    modeFile,
    readSpawns: () => {
      if (!existsSync(counterFile)) return 0;
      return readFileSync(counterFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    },
    setMode: (mode: string) => writeFileSync(modeFile, mode, "utf8"),
  };
}

test("lazy HushKey hydration: zero boot spawns (REST + stale cached MCP), non-HushKey calls stay silent, singleflight hydrates once and registers redaction", async () => {
  assert.equal(DEFAULT_HUSHKEY_TIMEOUT_MS, 90_000);
  assert.equal(maskKey("hushkey:KEENABLE_API_KEY_1"), "<hushkey:pending>");
  assert.equal(maskKey("  HUSHKEY:MONID_API_KEY_1  "), "<hushkey:pending>");
  assert.equal(maskKey("keen_lazy_resolved_secret_1111"), "keen••••1111");

  const dir = mkdtempSync(join(tmpdir(), "st-lazy-hk-"));
  const statePath = join(dir, "state.db");
  const cfgPath = join(dir, "providers.json");
  const mockHk = createControllableMockHushkeyCli(dir);
  mockHk.setMode("delay:150");

  // Seed a STALE cached MCP tool catalog so initialize() must NOT touch HushKey or run background refresh at boot.
  const mcpIntegration = { kind: "remote_mcp" as const, url: "http://127.0.0.1:1/mcp", auth: { kind: "bearer" as const } };
  const seedRotation = new RotationStore(statePath);
  const seedCatalog = new ToolCatalogCache(seedRotation.database(), join(dir, "tool-catalog.json"));
  const fp = integrationFingerprint(mcpIntegration);
  seedCatalog.set("cached_mcp", fp, [{
    name: "cached_search",
    description: "Cached MCP tool",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  }]);
  // Force stale timestamp (older than 12h TTL).
  seedRotation.database().prepare("UPDATE tool_catalog SET fetched_at = 1 WHERE provider = ?").run("cached_mcp");
  seedCatalog.close();
  seedRotation.close();

  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath,
    secrets: { hushkeyCli: mockHk.cliPath, hushkeyMode: "mcp", hushkeyTimeoutMs: 15_000 },
    providers: {
      keenable: {
        enabled: true,
        auto: ["search"],
        keys: ["hushkey:LAZY_KEENABLE_KEY_1"],
        integration: { kind: "rest", adapter: "keenable" },
      },
      cached_mcp: {
        enabled: true,
        auto: [],
        keys: ["hushkey:LAZY_MCP_KEY_1"],
        integration: mcpIntegration,
      },
      you: {
        enabled: true,
        auto: ["search"],
        keys: ["you-plain-key-123456"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));

  const originalFetch = globalThis.fetch;
  const seenKeenableKeys: string[] = [];
  let keenableFetchCount = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes("ydc-index.io") || url.includes("api.you.com")) {
      return Response.json({
        results: { web: [{ title: "You Hit", url: "https://you.example/1", snippets: ["you result"] }] },
      });
    }
    if (url.includes("api.keenable.ai/v1/search")) {
      keenableFetchCount += 1;
      seenKeenableKeys.push(headers.get("x-api-key") ?? "");
      return Response.json({
        results: [{ title: "Keen Hit", url: "https://keen.example/1", snippet: "keenable result" }],
      });
    }
    if (url.includes("api.keenable.ai/v1/billing")) {
      return Response.json({ account: { balance: { available: { amount: 320 } } } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  clearKnownSecretsForTest();
  const toolkit = new SearchToolkit(cfgPath);
  try {
    // 1. initialize() MUST NOT call HushKey for REST providers or stale cached MCP providers.
    await toolkit.initialize();
    assert.equal(mockHk.readSpawns(), 0, "initialize() must trigger zero HushKey spawns");
    assert.deepEqual(toolkit.config.providers.keenable?.keys, ["hushkey:LAZY_KEENABLE_KEY_1"]);
    const toolNames = toolkit.listTools().map((t) => t.name);
    assert.ok(toolNames.includes("keenable_search"));
    assert.ok(toolNames.includes("cached_mcp_cached_search"));

    // Status renders <hushkey:pending> cleanly before hydration.
    const beforeStatus = toolkit.status(true) as {
      providers: Array<{ name: string; rotation: { keys: Array<{ masked: string }> } }>;
    };
    assert.equal(beforeStatus.providers.find((p) => p.name === "keenable")?.rotation.keys[0]?.masked, "<hushkey:pending>");

    // 2. Calling a non-HushKey provider MUST NOT trigger HushKey.
    await toolkit.callTool("you_search", { query: "non-hushkey query" });
    assert.equal(mockHk.readSpawns(), 0, "Calling a non-HushKey provider must not trigger HushKey");

    // 3. Concurrent calls to a HushKey-backed REST provider deduplicate via singleflight (EXACTLY 1 spawn!).
    const [r1, r2, r3] = await Promise.all([
      toolkit.callTool("keenable_search", { query: "concurrent 1" }),
      toolkit.callTool("keenable_search", { query: "concurrent 2" }),
      toolkit.callTool("keenable_search", { query: "concurrent 3" }),
    ]);
    assert.ok(r1 && r2 && r3);
    assert.equal(mockHk.readSpawns(), 1, "Concurrent calls to the same provider must singleflight into 1 HushKey spawn");
    assert.deepEqual(seenKeenableKeys, [
      "keen_lazy_resolved_secret_1111",
      "keen_lazy_resolved_secret_1111",
      "keen_lazy_resolved_secret_1111",
    ]);

    // Resolved secret is registered in redact() and masked cleanly in status().
    assert.equal(redact("leaked keen_lazy_resolved_secret_1111 here"), "leaked <redacted> here");
    const afterStatus = toolkit.status(true) as {
      providers: Array<{ name: string; rotation: { keys: Array<{ masked: string }> } }>;
    };
    assert.equal(afterStatus.providers.find((p) => p.name === "keenable")?.rotation.keys[0]?.masked, "keen••••1111");

    // 4. Subsequent calls reuse in-memory keys with zero extra HushKey spawns, and search_auto caches under refreshed resultSources.
    const hitsBeforeAuto = keenableFetchCount;
    await toolkit.callTool("search_auto", { query: "cached after hydration" });
    await toolkit.callTool("search_auto", { query: "cached after hydration" });
    assert.equal(keenableFetchCount, hitsBeforeAuto + 1, "Second identical search_auto must hit cache");
    assert.equal(mockHk.readSpawns(), 1, "In-memory hydrated keys must never re-invoke HushKey");

    // 5. Quota refresh uses already-hydrated keys without extra spawn.
    const quotaRows = await toolkit.refreshQuotas({ providers: ["keenable"], force: true });
    assert.equal(quotaRows[0]?.ok, true);
    assert.equal(quotaRows[0]?.remaining, 320);
    assert.equal(mockHk.readSpawns(), 1);
  } finally {
    globalThis.fetch = originalFetch;
    await toolkit.close();
    clearKnownSecretsForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transient HushKey cancellation enters short cooldown, fails over smoothly, and recovers automatically after cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T10:00:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "st-lazy-cooldown-"));
  const cfgPath = join(dir, "providers.json");
  const mockHk = createControllableMockHushkeyCli(dir);
  mockHk.setMode("cancel");

  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    secrets: { hushkeyCli: mockHk.cliPath, hushkeyMode: "mcp", hushkeyTimeoutMs: 15_000 },
    providers: {
      keenable: {
        enabled: true,
        auto: ["search"],
        keys: ["hushkey:LAZY_KEENABLE_KEY_1"],
        integration: { kind: "rest", adapter: "keenable" },
      },
      you: {
        enabled: true,
        auto: ["search"],
        keys: ["you-backup-key-123456"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));

  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const stderrLogs: string[] = [];
  console.error = (...args: unknown[]) => { stderrLogs.push(args.map(String).join(" ")); };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes("ydc-index.io") || url.includes("api.you.com")) {
      return Response.json({
        results: { web: [{ title: "You Backup", url: "https://you.example/backup", snippets: ["backup hit"] }] },
      });
    }
    if (url.includes("api.keenable.ai/v1/search")) {
      assert.equal(headers.get("x-api-key"), "keen_lazy_resolved_secret_1111");
      return Response.json({
        results: [{ title: "Keen Recovered", url: "https://keen.example/recovered", snippet: "recovered hit" }],
      });
    }
    if (url.includes("api.keenable.ai/v1/billing")) {
      return Response.json({ account: { balance: { available: { amount: 275 } } } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const toolkit = new SearchToolkit(cfgPath);
  try {
    await toolkit.initialize();
    assert.equal(mockHk.readSpawns(), 0);

    // 1. First search_auto triggers HushKey -> cancelled -> cooldown + smooth failover to You.
    const first = await toolkit.callTool("search_auto", { query: "query one" }) as {
      structuredContent: { route: { provider: string } };
    };
    assert.equal(first.structuredContent.route.provider, "you");
    assert.equal(mockHk.readSpawns(), 1);
    assert.ok(stderrLogs.some((line) => line.includes("keenable") && line.includes("cooling down")));
    assert.ok(stderrLogs.every((line) => !line.includes("keen_lazy_resolved_secret_1111")));

    // 2. Subsequent search_auto & direct call & quota refresh during cooldown DO NOT re-spawn HushKey!
    const second = await toolkit.callTool("search_auto", { query: "query two during cooldown" }) as {
      structuredContent: { route: { provider: string } };
    };
    assert.equal(second.structuredContent.route.provider, "you");
    await assert.rejects(
      toolkit.callTool("keenable_search", { query: "direct during cooldown" }),
      (err: unknown) => err instanceof SecretUnavailableError && /cooling down/i.test(err.message),
    );
    const coolingQuota = await toolkit.refreshQuotas({ providers: ["keenable"], force: true });
    assert.equal(coolingQuota[0]?.ok, false);
    assert.equal(coolingQuota[0]?.masked, "<hushkey:pending>");
    assert.equal(mockHk.readSpawns(), 1, "No redundant HushKey spawns while provider is in cooldown");

    // Provider EWMA must not be poisoned by local HushKey cancellation.
    const midStatus = toolkit.status(false) as { providers: Array<{ name: string; recentFailure?: number }> };
    assert.equal(midStatus.providers.find((p) => p.name === "keenable")?.recentFailure, undefined);

    // 3. Cooldown expires and user now approves HushKey -> keenable recovers automatically!
    mockHk.setMode("ok");
    t.mock.timers.tick(SECRET_RESOLUTION_COOLDOWN_MS + 1_000);
    const recovered = await toolkit.callTool("search_auto", { query: "query three after cooldown" }) as {
      structuredContent: { route: { provider: string } };
    };
    assert.equal(recovered.structuredContent.route.provider, "keenable");
    assert.equal(mockHk.readSpawns(), 2, "Provider retries once cooldown expires and succeeds");

    // 4. Hydrated keys stay cached in memory for future calls.
    const afterRecovery = await toolkit.callTool("search_auto", { query: "query four cached keys" }) as {
      structuredContent: { route: { provider: string } };
    };
    assert.equal(afterRecovery.structuredContent.route.provider, "keenable");
    assert.equal(mockHk.readSpawns(), 2);
  } finally {
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
    await toolkit.close();
    clearKnownSecretsForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshQuotas lazily resolves HushKey-backed provider on demand without triggering HushKey during initialize", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-lazy-quota-"));
  const cfgPath = join(dir, "providers.json");
  const mockHk = createControllableMockHushkeyCli(dir);

  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    secrets: { hushkeyCli: mockHk.cliPath, hushkeyMode: "mcp", hushkeyTimeoutMs: 15_000 },
    providers: {
      keenable: {
        enabled: true,
        auto: ["search"],
        keys: ["hushkey:LAZY_KEENABLE_KEY_1"],
        integration: { kind: "rest", adapter: "keenable" },
      },
    },
  }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /api\.keenable\.ai\/v1\/billing/);
    assert.equal(new Headers(init?.headers).get("x-api-key"), "keen_lazy_resolved_secret_1111");
    return Response.json({ account: { balance: { available: { amount: 199.5 } } } });
  };

  const toolkit = new SearchToolkit(cfgPath);
  try {
    await toolkit.initialize();
    assert.equal(mockHk.readSpawns(), 0);
    const rows = await toolkit.refreshQuotas({ providers: ["keenable"], force: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.ok, true);
    assert.equal(rows[0]?.remaining, 199.5);
    assert.equal(rows[0]?.masked, "keen••••1111");
    assert.equal(mockHk.readSpawns(), 1);
  } finally {
    globalThis.fetch = originalFetch;
    await toolkit.close();
    clearKnownSecretsForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveBillingCredentials honors SEARCH_TOOLKIT_HUSHKEY_MODE, plan_allowance preserves renews on partial update, and Monid $0 is not lowBalance", async () => {
  const prevMode = process.env.SEARCH_TOOLKIT_HUSHKEY_MODE;
  const prevSecret = process.env.ST_TEST_BILLING_TOKEN;
  process.env.SEARCH_TOOLKIT_HUSHKEY_MODE = "env";
  process.env.ST_TEST_BILLING_TOKEN = "billing-secret-value-123";
  try {
    const map = await resolveBillingCredentials([
      { provider: "exa", account: "main", ref: "hushkey:ST_TEST_BILLING_TOKEN" },
    ]);
    assert.deepEqual(map.get("exa:main"), { ok: true, value: "billing-secret-value-123" });
  } finally {
    if (prevMode === undefined) delete process.env.SEARCH_TOOLKIT_HUSHKEY_MODE;
    else process.env.SEARCH_TOOLKIT_HUSHKEY_MODE = prevMode;
    if (prevSecret === undefined) delete process.env.ST_TEST_BILLING_TOKEN;
    else process.env.ST_TEST_BILLING_TOKEN = prevSecret;
  }

  const dir = mkdtempSync(join(tmpdir(), "st-status-renews-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  try {
    // Passive allowance update without renewsAt must preserve existing renewal timestamp via COALESCE.
    const now = Date.now();
    const renewsAt = now + 5 * 86_400_000;
    recordIncludedCredits(rotation, "keenable", "keen-k1", 390, 400, now, renewsAt, "USD");
    recordIncludedCredits(rotation, "keenable", "keen-k1", 385, 400, now + 1000, undefined, "USD");
    const row = rotation.database()
      .prepare("SELECT renews, remaining FROM plan_allowance WHERE provider = ?")
      .get("keenable") as { renews: number | null; remaining: number };
    assert.equal(row.renews, renewsAt);
    assert.equal(row.remaining, 385);

    // Monid with $0 balance must NOT report lowBalance: true (exhaustOnZero === false).
    const monidCfg: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      strategy: "drain",
      keys: ["monid_zero_key_123"],
      keyRefs: ["env:MONID_ZERO"],
      integration: { kind: "rest", adapter: "monid" },
    };
    rotation.recordQuota("monid", "monid_zero_key_123", 0, { unit: "USD", exhaustOnZero: false });
    const view = poolStatus(rotation, "monid", monidCfg, true, true) as {
      lowBalance?: boolean;
      keys: Array<{ status: { status: string; quota_remaining?: number } }>;
    };
    assert.equal(view.keys[0]?.status.status, "healthy");
    assert.equal(view.keys[0]?.status.quota_remaining, 0);
    assert.equal(view.lowBalance, undefined);
  } finally {
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secrets.hushkeyUrl strictly enforces loopback hosts and secrets.hushkeyTokenFile rejects inline tokens without leaking them", async () => {
  const tokenPath = process.platform === "win32" ? "C:\\Hushkey\\http.token" : "/etc/hushkey/http.token";
  const baseConfig = (secrets: Record<string, unknown>) => ({
    version: 2,
    statePath: "state.db",
    secrets,
    providers: {
      brave: {
        enabled: true,
        auto: ["search"],
        keys: ["plain-key"],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  });

  // Valid loopback URLs and local token file paths normalize cleanly with zero warnings.
  for (const url of [
    "http://127.0.0.1:18471/s/hushkey/mcp",
    "http://127.0.0.1:18488/mcp",
    "http://localhost:18488/mcp",
    "http://[::1]:18488/mcp",
    "https://127.0.0.1:18488/mcp",
  ]) {
    const { config, notes } = normalizeConfig(baseConfig({ hushkeyUrl: url, hushkeyTokenFile: tokenPath }));
    assert.deepEqual(notes, []);
    assert.equal(config.secrets?.hushkeyUrl, url);
    assert.equal(config.secrets?.hushkeyTokenFile, tokenPath);
  }
  assert.deepEqual(
    normalizeConfig(baseConfig({ hushkeyUrl: "http://127.0.0.1:18488/mcp", hushkeyTokenFile: "~/.config/hushkey/token" })).notes,
    [],
  );

  // Non-loopback hosts, non-HTTP protocols, and URL userinfo must be rejected.
  for (const badUrl of [
    "https://evil.example/mcp",
    "http://127.0.0.1.evil.example/mcp",
    "http://localhost.evil.example/mcp",
    "http://0.0.0.0:18488/mcp",
    "http://[::]:18488/mcp",
    "http://127.0.0.2:18488/mcp",
    "file:///etc/passwd",
    "ws://127.0.0.1:18488/mcp",
  ]) {
    assert.throws(
      () => normalizeConfig(baseConfig({ hushkeyUrl: badUrl })),
      /loopback/i,
      `Expected non-loopback/invalid hushkeyUrl to be rejected: ${badUrl}`,
    );
  }

  assert.throws(
    () => normalizeConfig(baseConfig({ hushkeyUrl: "http://user:supersecretpass@127.0.0.1:18488/mcp" })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /inline credentials/i);
      assert.ok(!err.message.includes("supersecretpass"));
      return true;
    },
  );

  const inlineToken = "hk_inline_plaintext_token_never_echo";
  assert.throws(
    () => normalizeConfig(baseConfig({ hushkeyTokenFile: inlineToken })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /absolute path/i);
      assert.ok(!err.message.includes(inlineToken));
      return true;
    },
  );

  // Runtime validation also rejects non-loopback URLs (direct option and env override).
  await assert.rejects(
    resolveHushkeySecrets(["ANY_SECRET"], {
      hushkeyUrl: "https://evil.example/mcp",
      hushkeyMode: "mcp",
    }),
    /loopback/i,
  );

  const prevUrl = process.env.SEARCH_TOOLKIT_HUSHKEY_URL;
  process.env.SEARCH_TOOLKIT_HUSHKEY_URL = "https://evil.example/mcp";
  try {
    const opts = resolveSecretsOptions({
      secrets: { hushkeyMode: "mcp" },
      providers: {},
    });
    assert.equal(opts.hushkeyUrl, "https://evil.example/mcp");
    await assert.rejects(resolveHushkeySecrets(["ANY_SECRET"], opts), /loopback/i);
  } finally {
    if (prevUrl === undefined) delete process.env.SEARCH_TOOLKIT_HUSHKEY_URL;
    else process.env.SEARCH_TOOLKIT_HUSHKEY_URL = prevUrl;
  }
});

test("shared HTTP MCP Hushkey transport resolves secrets over StreamableHTTPClientTransport with headers, env overrides, and zero token leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-hushkey-http-"));
  const expectedToken = "hk_shared_bearer_token_test_778899";
  const tokenFile = join(dir, "hushkey-http.token");
  // Include UTF-8 BOM + trailing CRLF to confirm clean UTF-8 trimming.
  writeFileSync(tokenFile, `\uFEFF  ${expectedToken}\r\n`, "utf8");

  const vault: Record<string, string> = {
    HTTP_SECRET_ONE: "keen_http_resolved_secret_1111",
    HTTP_SECRET_TWO: "keen_http_resolved_secret_2222",
    HTTP_BILLING_TOKEN: "par_http_billing_token_3333",
  };

  interface RecordedCall {
    method: string;
    path: string;
    authorization: string | undefined;
    clientHeader: string | undefined;
    rpcMethod?: string;
    toolName?: string;
    cwd?: unknown;
  }
  const recorded: RecordedCall[] = [];
  let runWithSecretsCount = 0;
  let deleteSessionCount = 0;

  const server = createHttpServer((req, res) => {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const clientHeader = typeof req.headers["x-mcp-client"] === "string" ? req.headers["x-mcp-client"] : undefined;
    const path = req.url ?? "";

    if (authHeader !== `Bearer ${expectedToken}`) {
      const receivedRaw = authHeader?.replace(/^Bearer\s+/i, "") ?? "";
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`Rejected authorization header ${authHeader ?? "none"} raw=${receivedRaw}`);
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE", "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }

    if (req.method === "DELETE") {
      deleteSessionCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const msg = JSON.parse(body) as {
        id?: string | number;
        method?: string;
        params?: {
          protocolVersion?: string;
          name?: string;
          arguments?: Record<string, unknown>;
        };
      };

      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === "initialize") {
        recorded.push({
          method: req.method ?? "",
          path,
          authorization: authHeader,
          clientHeader,
          rpcMethod: msg.method,
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "mock-hk-session-1",
        });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-hushkey-http", version: "1.0.0" },
          },
        }));
        return;
      }

      if (msg.method === "tools/call") {
        const toolName = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        recorded.push({
          method: req.method ?? "",
          path,
          authorization: authHeader,
          clientHeader,
          rpcMethod: msg.method,
          ...(toolName ? { toolName } : {}),
          cwd: args.cwd,
        });

        if (toolName === "list_secrets") {
          const requestedNames = Array.isArray(args.names) ? args.names as string[] : [];
          const found = requestedNames
            .filter((name) => Object.hasOwn(vault, name))
            .map((name) => ({ name }));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify({ secrets: found }) }] },
          }));
          return;
        }

        if (toolName === "run_with_secrets") {
          runWithSecretsCount += 1;
          const childEnv = { ...process.env };
          for (const binding of (args.secrets as string[] | undefined) ?? []) {
            const [envName, secName] = binding.split("=");
            if (envName && secName && Object.hasOwn(vault, secName)) {
              childEnv[envName] = vault[secName];
            }
          }
          const [cmd, ...cmdArgs] = (args.argv as string[] | undefined) ?? [];
          const child = spawn(cmd!, cmdArgs, {
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            env: childEnv,
            stdio: ["pipe", "ignore", "ignore"],
          });
          child.stdin.end(typeof args.stdin === "string" ? args.stdin : "");
          child.once("close", (code) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: JSON.stringify({ exitCode: code ?? 1 }) }] },
            }));
          });
          child.once("error", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: JSON.stringify({ exitCode: 1 }) }] },
            }));
          });
          return;
        }
      }

      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected request" }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  const hushkeyUrl = `http://127.0.0.1:${port}/s/hushkey/mcp`;
  const prevEnvUrl = process.env.SEARCH_TOOLKIT_HUSHKEY_URL;
  const prevEnvTokenFile = process.env.SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE;
  const originalFetch = globalThis.fetch;

  clearKnownSecretsForTest();
  try {
    // 1. Direct batched resolution via HTTP MCP transport.
    const resolved = await resolveHushkeySecrets(["HTTP_SECRET_ONE", "HTTP_SECRET_TWO"], {
      hushkeyUrl,
      hushkeyTokenFile: tokenFile,
      hushkeyMode: "mcp",
      timeoutMs: 15_000,
    });
    assert.equal(resolved.get("HTTP_SECRET_ONE"), "keen_http_resolved_secret_1111");
    assert.equal(resolved.get("HTTP_SECRET_TWO"), "keen_http_resolved_secret_2222");
    assert.equal(runWithSecretsCount, 1);
    assert.equal(deleteSessionCount, 1, "Client cleanly terminates stateful HTTP session on close without killing server");

    const initCall = recorded.find((entry) => entry.rpcMethod === "initialize");
    const listCall = recorded.find((entry) => entry.toolName === "list_secrets");
    const runCall = recorded.find((entry) => entry.toolName === "run_with_secrets");
    assert.ok(initCall && listCall && runCall);
    for (const call of [initCall, listCall, runCall]) {
      assert.equal(call.path, "/s/hushkey/mcp");
      assert.equal(call.authorization, `Bearer ${expectedToken}`);
      assert.equal(call.clientHeader, "search-toolkit");
    }
    assert.equal(typeof listCall.cwd, "string");
    assert.equal(isAbsolute(listCall.cwd as string), true);
    assert.equal(typeof runCall.cwd, "string");
    assert.equal(isAbsolute(runCall.cwd as string), true);
    assert.equal(redact(`leaked ${expectedToken}`), "leaked <redacted>");

    // 2. Env overrides (SEARCH_TOOLKIT_HUSHKEY_URL + SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE) work with
    //    SearchToolkit lazy hydration and override a missing hushkeyCli without killing the live server.
    process.env.SEARCH_TOOLKIT_HUSHKEY_URL = hushkeyUrl;
    process.env.SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE = tokenFile;
    const cfgPath = join(dir, "providers.json");
    const missingCli = join(dir, "nonexistent-hushkey-cli.js");
    writeFileSync(cfgPath, JSON.stringify({
      version: 2,
      statePath: join(dir, "state.db"),
      secrets: { hushkeyCli: missingCli, hushkeyMode: "mcp", hushkeyTimeoutMs: 15_000 },
      providers: {
        keenable: {
          enabled: true,
          auto: ["search"],
          keys: ["hushkey:HTTP_SECRET_ONE"],
          integration: { kind: "rest", adapter: "keenable" },
        },
      },
    }));

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith(`http://127.0.0.1:${port}/`)) {
        return originalFetch(input, init);
      }
      assert.match(url, /api\.keenable\.ai\/v1\/search/);
      assert.equal(new Headers(init?.headers).get("x-api-key"), "keen_http_resolved_secret_1111");
      return Response.json({
        results: [{ title: "HTTP Hushkey Hit", url: "https://keen.example/http", snippet: "ok" }],
      });
    };

    const toolkit = new SearchToolkit(cfgPath);
    try {
      await toolkit.initialize();
      assert.equal(runWithSecretsCount, 1, "initialize() must stay lazy with zero HTTP Hushkey calls");
      await toolkit.callTool("keenable_search", { query: "shared http hushkey test" });
      assert.equal(runWithSecretsCount, 2, "Lazy hydration must reuse live shared HTTP Hushkey server");
    } finally {
      await toolkit.close();
    }

    // 3. resolveBillingCredentials also routes through shared HTTP Hushkey env overrides.
    const billing = await resolveBillingCredentials(
      [{ provider: "parallel", account: "main", ref: "hushkey:HTTP_BILLING_TOKEN" }],
      { hushkeyMode: "mcp", hushkeyTimeoutMs: 15_000 },
    );
    assert.deepEqual(billing.get("parallel:main"), { ok: true, value: "par_http_billing_token_3333" });
    assert.equal(runWithSecretsCount, 3);

    // 4. Error responses echoing Bearer tokens (long or short) must never leak the token or file path.
    globalThis.fetch = originalFetch;
    for (const wrongToken of ["wrong_secret_bearer_token_abcdef", "s4t"]) {
      const badTokenFile = join(dir, `bad-token-${wrongToken.length}.txt`);
      writeFileSync(badTokenFile, `${wrongToken}\n`, "utf8");
      await assert.rejects(
        resolveHushkeySecrets(["HTTP_SECRET_ONE"], {
          hushkeyUrl,
          hushkeyTokenFile: badTokenFile,
          hushkeyMode: "mcp",
          timeoutMs: 10_000,
        }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /401|HTTP|Rejected/i);
          assert.ok(!err.message.includes(wrongToken), `Bearer token leaked in error: ${err.message}`);
          assert.ok(!err.message.includes(badTokenFile), `Token file path leaked in error: ${err.message}`);
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (prevEnvUrl === undefined) delete process.env.SEARCH_TOOLKIT_HUSHKEY_URL;
    else process.env.SEARCH_TOOLKIT_HUSHKEY_URL = prevEnvUrl;
    if (prevEnvTokenFile === undefined) delete process.env.SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE;
    else process.env.SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE = prevEnvTokenFile;
    clearKnownSecretsForTest();
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing, empty, or multiline hushkeyTokenFile fails cleanly without leaking paths or token content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-hushkey-tokenfile-"));
  const missingFile = join(dir, "never-created-unique-token-9911.txt");
  const emptyFile = join(dir, "empty-token-file.txt");
  const multilineFile = join(dir, "multiline-token-file.txt");
  writeFileSync(emptyFile, "   \r\n  ", "utf8");
  writeFileSync(multilineFile, "secret_first_line_12345\nsecret_second_line_67890\n", "utf8");

  try {
    await assert.rejects(
      resolveHushkeySecrets(["ANY_SECRET"], {
        hushkeyUrl: "http://127.0.0.1:18488/mcp",
        hushkeyTokenFile: missingFile,
        hushkeyMode: "mcp",
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Hushkey token file not found/);
        assert.ok(!err.message.includes(missingFile));
        assert.ok(!err.message.includes("never-created-unique-token-9911.txt"));
        assert.ok(!err.message.includes(dir));
        return true;
      },
    );

    await assert.rejects(
      resolveHushkeySecrets(["ANY_SECRET"], {
        hushkeyUrl: "http://127.0.0.1:18488/mcp",
        hushkeyTokenFile: emptyFile,
        hushkeyMode: "mcp",
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Hushkey token file is empty/);
        assert.ok(!err.message.includes(emptyFile));
        assert.ok(!err.message.includes(dir));
        return true;
      },
    );

    await assert.rejects(
      resolveHushkeySecrets(["ANY_SECRET"], {
        hushkeyUrl: "http://127.0.0.1:18488/mcp",
        hushkeyTokenFile: multilineFile,
        hushkeyMode: "mcp",
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /newline/i);
        assert.ok(!err.message.includes(multilineFile));
        assert.ok(!err.message.includes("secret_first_line_12345"));
        assert.ok(!err.message.includes("secret_second_line_67890"));
        return true;
      },
    );

    // Partial config resolution degrades cleanly without leaking missing token path.
    const config: ToolkitConfig = {
      version: 2,
      statePath: ":memory:",
      secrets: {
        hushkeyUrl: "http://127.0.0.1:18488/mcp",
        hushkeyTokenFile: missingFile,
        hushkeyMode: "mcp",
      },
      providers: {
        keenable: {
          enabled: true,
          auto: ["search"],
          keys: ["hushkey:KEENABLE_API_KEY_1"],
          keyRefs: ["hushkey:KEENABLE_API_KEY_1"],
          integration: { kind: "rest", adapter: "keenable" },
        },
      },
    };
    const outcome = await resolveConfigHushkeySecrets(config, { continueOnError: true });
    const reason = outcome.failedProviders.get("keenable") ?? "";
    assert.match(reason, /Hushkey token file not found/);
    assert.ok(!reason.includes(missingFile));
    assert.ok(!reason.includes("never-created-unique-token-9911.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
