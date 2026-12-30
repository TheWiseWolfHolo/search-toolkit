import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  AutoFailure, classifyFailure, HttpError, InvalidRequestError, isPageFailure, isTimeout, MonidError, ProviderFaultError,
  ProviderRejectedError, retryAfterMsFromError, SecretUnavailableError, shouldFailoverProvider, statusFromError, TargetPageError,
  toActionableError, ToolResultError,
} from "../src/errors.js";
import { callWithRotation } from "../src/keys.js";
import { isRouteContentBlock, routeBlock } from "../src/provenance.js";
import { RotationStore } from "../src/rotation.js";
import { trimText } from "../src/shape.js";
import { SearchToolkit } from "../src/toolkit.js";
import { autoFailure, crossCheck, runBatchFetchChain, runChain, type RoutingContext } from "../src/routing-runner.js";
import type { ProviderConfig, ToolBinding } from "../src/types.js";

type Json = Record<string, unknown>;

function withStore(run: (store: RotationStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-resilience-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  return run(store).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

const KEYS = ["key-one-123456", "key-two-123456", "key-three-123456"];

function pool(keys: string[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { enabled: true, auto: [], keys, integration: { kind: "rest", adapter: "serper" }, ...extra };
}

async function countAttempts(store: RotationStore, error: unknown): Promise<number> {
  let calls = 0;
  await assert.rejects(callWithRotation(store, "exa", pool(KEYS), { tools: ["web_search_exa"] }, async () => {
    calls += 1;
    throw error;
  }));
  return calls;
}

test("automatic route failures keep the attempt summary and use the original fault for recovery", () => {
  const cases = [
    [new MonidError("response lost", "gateway", "unknown", 429, 3_001), "POLICY_BLOCKED", false, 4, /do not.*resubmit.*receipt/i],
    [new MonidError("poll timed out", "unknown", "accepted"), "POLICY_BLOCKED", false, undefined, /reconcile.*receipt/i],
    [new TargetPageError("page", 403), "TARGET_BLOCKED", false, undefined, /stop retrying/i],
    [new TargetPageError("page", 404), "TARGET_BLOCKED", false, undefined, /stop retrying/i],
    [new SecretUnavailableError("locked", 2_300), "AUTH_OR_SECRET_ERROR", true, 3, /unlock/i],
    [new HttpError("too busy", 429, 4_250), "RATE_LIMITED", true, 5, /wait 5s/i],
    [new ProviderFaultError("timeout", { scope: "provider", acceptance: "unknown", status: 503, retryAfterMs: 500 }),
      "UPSTREAM_ERROR", false, 1, /do not.*resubmit.*receipt/i],
    [new ProviderFaultError("job pending", { scope: "gateway", acceptance: "accepted" }),
      "UPSTREAM_ERROR", false, undefined, /reconcile.*receipt/i],
  ] as const;
  for (const [cause, code, retryable, retryAfterSec, advice] of cases) {
    const attempts = [{ provider: "one", tool: "search", candidateRank: 1, outcome: "error" as const, status: 503 }];
    const wrapped = autoFailure(cause, attempts);
    assert.equal(wrapped.cause, cause);
    assert.deepEqual(wrapped.attempts, attempts);
    assert.deepEqual(classifyFailure(wrapped), classifyFailure(cause));
    assert.equal(retryAfterMsFromError(wrapped), retryAfterMsFromError(cause));
    const fault = toActionableError(wrapped, wrapped.message);
    assert.match(fault.message, /one\/search\[503\]/);
    assert.deepEqual([fault.code, fault.retryable, fault.retryAfterSec], [code, retryable, retryAfterSec]);
    assert.match(fault.next, advice);
    if (!retryable) assert.doesNotMatch(fault.next, /retry once|alternate provider/i);
  }
});

test("key faults try every key, transient faults one more, timeouts and page failures none", async () => {
  await withStore(async (store) => {
    assert.equal(await countAttempts(store, new HttpError("HTTP 429: slow down", 429)), 3);
    assert.equal(await countAttempts(store, new HttpError("HTTP 503: unavailable", 503)), 2);
    assert.equal(await countAttempts(store, new TypeError("fetch failed")), 2);
    assert.equal(await countAttempts(store, Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), 1);
    assert.equal(await countAttempts(store, new TargetPageError("page answered 403", 403)), 1);
    assert.equal(await countAttempts(store, new HttpError("HTTP 422: bad", 422)), 1);
    assert.equal(await countAttempts(store, new InvalidRequestError("bad argument combination")), 1);
  });
});

test("a status number inside an upstream tool's JSON-RPC error is not read as a key fault", () => {
  const pageError = Object.assign(new Error("MCP error -32603: Failed to scrape: status 403"), { code: -32_603 });
  assert.equal(statusFromError(pageError), undefined);
  const keyError = Object.assign(new Error("MCP error -32603: Invalid API key"), { code: -32_603 });
  assert.equal(statusFromError(keyError), 401);
  // The transport's own HTTP status still counts.
  assert.equal(statusFromError(Object.assign(new Error("Streamable HTTP error"), { code: 401 })), 401);
  assert.equal(isTimeout(Object.assign(new Error("Request timed out"), { code: -32_001 })), true);
});

test("page refusals and missing pages stop automatic failover", () => {
  assert.equal(statusFromError(new TargetPageError("blocked", 403)), undefined);
  assert.equal(shouldFailoverProvider(new TargetPageError("blocked", 403)), false);
  assert.equal(shouldFailoverProvider(new TargetPageError("missing", 404)), false);
  assert.equal(isPageFailure(new ToolResultError("Failed to scrape URL. Status code: 403 Forbidden", [])), false);
  assert.equal(isPageFailure(new ToolResultError("Failed to scrape URL. Status code: 404 Not Found", [])), false);
  assert.equal(isPageFailure(new ToolResultError("Invalid URL format", [])), false);
  assert.equal(isPageFailure(new Error("Status code: 403")), false);
});

test("a page that blocks Parallel extract leaves every Parallel key healthy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-parallel-page-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: { enabled: true, auto: ["fetch"], keys: KEYS, integration: { kind: "rest", adapter: "parallel" } },
    },
  }));
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      results: [],
      errors: [{ url: "https://blocked.example/", error_type: "fetch_error", http_status_code: 403, content: "Forbidden" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    await assert.rejects(toolkit.callTool("parallel_extract", { url: "https://blocked.example/" }), /page answered 403/);
    assert.equal(calls, 1, "one key is enough to learn the page is blocked");
    const status = toolkit.rotation.status("parallel", KEYS);
    for (const key of status.keys) assert.equal(key.status.status, "healthy");
    const used = status.keys.find((key) => Number(key.status.requests) > 0);
    assert.match(String(used?.status.last_error), /page answered 403/);
    assert.equal(used?.status.failures, 0);
    assert.equal(used?.status.tool_errors, 1);
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("InvalidRequestError in a REST provider never retries another key or inflates key failures", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-invalid-req-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: { enabled: true, auto: ["fetch"], keys: KEYS, integration: { kind: "rest", adapter: "parallel" } },
    },
  }));
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    await assert.rejects(
      toolkit.callTool("parallel_extract", { url: "file:///etc/passwd" }),
      (err: unknown) => err instanceof InvalidRequestError,
    );
    assert.equal(calls, 0);
    const status = toolkit.rotation.status("parallel", KEYS);
    for (const key of status.keys) {
      assert.equal(key.status.status, "healthy");
      assert.equal(key.status.requests, 0);
      assert.equal(key.status.failures, 0);
      assert.equal(key.status.tool_errors, 0);
    }
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the last error stays visible after the key recovers", async () => {
  await withStore(async (store) => {
    const selection = store.select("brave", ["key-one-123456"], true);
    store.record(selection, { ok: false, latencyMs: 5, httpStatus: 503, error: "HTTP 503: unavailable" });
    store.record(selection, { ok: true, latencyMs: 5 });
    const [key] = store.status("brave", ["key-one-123456"]).keys;
    assert.equal(key?.status.last_error, "HTTP 503: unavailable");
    assert.equal(typeof key?.status.last_error_at, "number");
  });
});

test("the model-visible route block is compact and keeps the details for fallbacks only", () => {
  const route = { provider: "exa", tool: "exa_web_fetch_exa", upstreamTool: "web_fetch_exa" };
  const quiet = routeBlock(route, {
    mode: "fetch", quality: "balanced", candidateRank: 1, providerAttempt: 1,
    attempts: [{ provider: "exa", tool: "exa_web_fetch_exa", candidateRank: 1, outcome: "success" }],
  });
  assert.equal(quiet.text, "[route exa/exa_web_fetch_exa | fetch]");
  assert.equal(isRouteContentBlock(quiet), true);
  const noisy = routeBlock(route, {
    mode: "general",
    attempts: [
      { provider: "parallel", tool: "parallel_search", outcome: "error", status: 429 },
      { provider: "exa", tool: "exa_web_fetch_exa", outcome: "success" },
    ],
  });
  assert.equal(noisy.text, "[route exa/exa_web_fetch_exa | tried parallel:429]");
  assert.equal(isRouteContentBlock(noisy), true);
  // A large JSON body is not mistaken for a route block, and is not parsed to find out.
  assert.equal(isRouteContentBlock({ type: "text", text: JSON.stringify({ results: [], searchToolkitRoute: {} }) }), false);
});

test("crossCheck does not call a failed side again when it falls back to the chain", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-crosscheck-"));
  const configPath = join(directory, "providers.json");
  const rest = (adapter: string) => ({ enabled: true, auto: ["search"], keys: ["k1-123456"], integration: { kind: "rest", adapter } });
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: { parallel: rest("parallel"), you: rest("you"), brave: rest("brave") },
  }));
  const original = globalThis.fetch;
  const hits: Record<string, number> = {};
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    hits[host] = (hits[host] ?? 0) + 1;
    if (host === "api.search.brave.com") {
      return new Response(JSON.stringify({ web: { results: [{ url: "https://ok.example/", title: "OK", description: "d" }] } }), { status: 200 });
    }
    return new Response("unavailable", { status: 503 });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", { query: "q", crossCheck: true }) as { structuredContent: { route: Json } };
    assert.equal(output.structuredContent.route.provider, "brave");
    assert.deepEqual(hits, { "api.parallel.ai": 1, "ydc-index.io": 1, "api.search.brave.com": 1 });
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("search_auto reaches a third provider when the first two are unavailable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-third-"));
  const configPath = join(directory, "providers.json");
  const rest = (adapter: string) => ({ enabled: true, auto: ["search"], keys: ["k1-123456"], integration: { kind: "rest", adapter } });
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: { parallel: rest("parallel"), you: rest("you"), brave: rest("brave") },
  }));
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => new URL(String(input)).hostname === "ydc-index.io"
    ? Response.json({ results: { web: [{ url: "https://ok.example/", title: "OK", description: "d" }] } })
    : new Response("unavailable", { status: 503 });
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", { query: "q" }) as {
      content: Array<{ text: string }>;
      structuredContent: { searchAuto: { attempts: Array<{ tool: string; outcome: string; status?: number }> } };
    };
    assert.equal(output.content[0]?.text, "[route you/you_search | tried parallel:503,brave:503]");
    assert.deepEqual(
      output.structuredContent.searchAuto.attempts.map((a) => `${a.tool}:${a.status ?? a.outcome}`),
      ["parallel_search:503", "brave_web_search:503", "you_search:success"],
    );
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Chinese excerpts are cut at a sentence end", () => {
  const text = `${"这是一句完整的话。".repeat(6)}后面还有很长很长的一段没有标点的内容会被截断掉`;
  const trimmed = trimText(text, 60);
  assert.ok(trimmed.endsWith("。 …"), trimmed);
});

test("batch contract, terminal page and provider faults have the same stop rules as one URL", async () => {
  await withStore(async (rotation) => {
    const urls = ["a", "b", "c", "d", "e"].map((s) => "https://example.org/" + s);
    const errors = urls.map((url, i) => ({
      url, error: "refused", providerFault: true,
      ...(i === 0 ? { terminal: true } : i === 1 ? { code: "private_url_not_allowed" }
        : i === 2 ? { status: 403, error: "policy blocked" } : { status: 503 }),
    }));
    const calls: string[][] = [];
    let failures = 0;
    let contracts = 0;
    const providers = ["parallel", "you", "brave"];
    const bindings = new Map(providers.map((provider, i): [string, ToolBinding] => [provider, {
      provider, exposed: { name: provider, inputSchema: { type: "object" } }, upstreamName: "fetch",
      call: async (args) => {
        calls.push(args.urls as string[]);
        if (i === 0) return { structuredContent: { data: { batchErrors: errors } } };
        if (i === 1) return { content: [] };
        return { structuredContent: { data: { batchPages: urls.slice(3).map((url) => ({ url, text: "body" })) } } };
      },
    }]));
    const ctx: RoutingContext = {
      rotation, bindings, config: { version: 2, statePath: "", providers: Object.fromEntries(providers.map((name) => [name,
        pool(KEYS, { auto: ["fetch"] })])) },
      noteOutcome: (_, failed) => { if (failed) failures++; },
      noteAdapterContractDrift: () => { contracts++; },
    };
    const outcomes = await runBatchFetchChain(ctx, urls, providers.map((name) => ({
      name, nativeBatch: true, batchArguments: (urls) => ({ urls }),
    })), {
      maxProviders: 3, meta: {}, emptyError: "unavailable", usable: () => true, failover: isPageFailure,
      transform: (output) => output, singleArgsForUrl: (_, url) => ({ url }),
    });
    assert.deepEqual(calls, [urls, urls.slice(3), urls.slice(3)]);
    assert.equal(failures, 1);
    assert.equal(contracts, 1);
    assert.deepEqual(urls.map((url) => outcomes.get(url)?.status), ["rejected", "rejected", "rejected", "fulfilled", "fulfilled"]);
  });
});

test("cross-check keeps a valid result after two contract failures and reports both statuses when neither side works", async () => {
  await withStore(async (rotation) => {
    const names = ["parallel", "you", "brave"] as const;
    let firstWorks = true;
    const bindings = new Map(names.map((provider, index): [string, ToolBinding] => [provider, {
      provider, upstreamName: "search", exposed: { name: provider, inputSchema: { type: "object" } },
      call: async () => {
        if (firstWorks && !index) return { structuredContent: { data: { items: [
          { title: "Guide", url: "https://example.org/doc", text: "document" },
        ] } } };
        throw new ProviderRejectedError("removed field", { status: index === 1 ? 422 : 400 });
      },
    }]));
    const ctx: RoutingContext = {
      rotation, bindings, config: { version: 2, statePath: "", providers: Object.fromEntries(names.map((name) =>
        [name, pool(KEYS, { auto: ["search"], integration: { kind: "rest", adapter: name } })])) },
      noteOutcome: (_, failed) => assert.equal(failed, false),
    };
    const check = () => crossCheck(ctx, names.map((name) => ({ name })), {
      tool: "search_auto", capability: "search", maxProviders: 3, meta: {}, emptyError: "unavailable",
    }, 5, 300, "Guide");
    const result = await check();
    assert.equal(result?.summary.status, "partial");
    assert.deepEqual(result?.summary.failed, ["you", "brave"]);
    assert.deepEqual(result?.attempts.map((item) => item.status), [undefined, 422, 400]);
    assert.match(JSON.stringify(result?.output), /cross-check partial.*example.org/);
    firstWorks = false;
    await assert.rejects(check(), (error: unknown) => {
      assert.ok(error instanceof AutoFailure);
      assert.deepEqual(error.attempts.map((item) => item.status), [400, 422]);
      return true;
    });
  });
});

test("a second adapter contract drift stops dispatch and does not count as a provider failure", async () => {
  await withStore(async (rotation) => {
    const names = ["parallel", "you", "brave"];
    const called: string[] = [];
    const drift: string[] = [];
    const bindings = new Map(names.map((provider): [string, ToolBinding] => [provider, {
      provider, exposed: { name: provider, inputSchema: { type: "object" } }, upstreamName: "search",
      call: async () => { called.push(provider); throw new ProviderRejectedError("retired enum"); },
    }]));
    await assert.rejects(runChain({
      rotation, bindings, config: { version: 2, statePath: "", providers: Object.fromEntries(names.map((name) => [name, pool(KEYS, { auto: ["search"] })])) },
      noteOutcome: () => assert.fail("unexpected provider penalty"), noteAdapterContractDrift: (name) => { drift.push(name); },
    }, names.map((name) => ({ name })), {
      tool: "search_auto", capability: "search", maxProviders: 3, meta: {}, emptyError: "unavailable",
    }), /retired enum/);
    assert.deepEqual(called, names.slice(0, 2));
    assert.deepEqual(drift, called);
  });
});
