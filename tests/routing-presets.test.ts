import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { migrateConfig, normalizeConfig, resolveRoutingPolicy, sanitizedConfig } from "../src/config.js";
import { createSearchToolkitHttpApp, parseHttpTokenPolicies } from "../src/http.js";
import { RotationStore } from "../src/rotation.js";
import { crossCheck, runChain } from "../src/routing-runner.js";
import { autoCandidates, fetchCandidates, SearchToolkit } from "../src/toolkit.js";
import type { ToolBinding } from "../src/types.js";

type Json = Record<string, unknown>;

const restProvider = (adapter: string, auto: string[] = ["search"]): Json => ({
  enabled: true,
  auto,
  keys: ["k1"],
  integration: { kind: "rest", adapter },
});

const autoMeta = (output: unknown): Json =>
  (((output as { _meta?: { searchToolkit?: { auto?: Json } } })._meta?.searchToolkit?.auto) ?? {});

const routeOf = (output: unknown): Json =>
  (((output as { _meta?: { searchToolkit?: { route?: Json } } })._meta?.searchToolkit?.route) ?? {});

async function withToolkit(
  providers: Record<string, Json>,
  run: (toolkit: SearchToolkit) => Promise<void>,
  extraConfig: Json = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-presets-"));
  const configPath = join(dir, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    ...extraConfig,
    providers,
  }));
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();
  try {
    await run(toolkit);
  } finally {
    await toolkit.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("routing config validates presets, bounds, migration, sanitization, and precedence", () => {
  const baseRaw = {
    version: 2,
    statePath: "./state.db",
    routing: {
      preset: "quality",
      searchHedgeMs: 1800,
      fetchHedgeMs: 3200,
      unknownFlag: true,
    },
    providers: { brave: restProvider("brave") },
  };
  const loaded = normalizeConfig(baseRaw);
  assert.equal(loaded.config.routing?.preset, "quality");
  assert.equal(loaded.config.routing?.searchHedgeMs, 1800);
  assert.ok(loaded.notes.some((note) => note.includes("routing.unknownFlag")));

  const migrated = migrateConfig(baseRaw);
  assert.deepEqual((migrated.document as Json).routing, { preset: "quality", searchHedgeMs: 1800, fetchHedgeMs: 3200 });
  assert.deepEqual((sanitizedConfig(loaded.config) as Json).routing, { preset: "quality", searchHedgeMs: 1800, fetchHedgeMs: 3200 });

  // Policy resolution: config overrides apply over preset; per-token preset isolates cleanly.
  const effective = resolveRoutingPolicy(loaded.config.routing);
  assert.equal(effective.preset, "quality");
  assert.equal(effective.defaultSearchQuality, "max");
  assert.equal(effective.defaultFetchQuality, "balanced");
  assert.equal(effective.searchHedgeMs, 1800);
  assert.equal(effective.fetchHedgeMs, 3200);
  assert.equal(effective.keylessPolicy, "fallback");

  const tokenBalanced = resolveRoutingPolicy(loaded.config.routing, { tokenPreset: "balanced" });
  assert.equal(tokenBalanced.preset, "balanced");
  assert.equal(tokenBalanced.defaultSearchQuality, "balanced");
  assert.equal(tokenBalanced.searchHedgeMs, 0);
  assert.equal(tokenBalanced.keylessPolicy, "standard");

  const thorough = resolveRoutingPolicy({ preset: "thorough" });
  assert.equal(thorough.autoCrossCheck, true);
  assert.equal(thorough.defaultFetchQuality, "max");

  assert.throws(
    () => normalizeConfig({ ...baseRaw, routing: { preset: "turbo" } }),
    /routing\.preset must be one of/,
  );
  assert.throws(
    () => normalizeConfig({ ...baseRaw, routing: { searchHedgeMs: 50_000 } }),
    /routing\.searchHedgeMs must be an integer/,
  );
  assert.throws(
    () => normalizeConfig({ ...baseRaw, routing: { autoCrossCheck: "yes" } }),
    /routing\.autoCrossCheck must be a boolean/,
  );
});

test("max routes use pro knowledge, standard Octen dynamic highlights, 8k Brave context, Chinese Exa and keyless policies", () => {
  const maxGeneral = autoCandidates("general", "max", { query: "multi hop architecture" });
  assert.equal(maxGeneral[0]?.name, "exa_search");
  assert.equal(maxGeneral[0]?.nativeArguments?.type, "auto");
  assert.equal(maxGeneral[0]?.nativeArguments?.highlights, true);
  assert.equal(maxGeneral[1]?.name, "exa_web_search_advanced_exa");
  assert.equal(maxGeneral[1]?.nativeArguments?.enableHighlights, true);
  assert.equal(maxGeneral.find((c) => c.name === "you_search")?.nativeArguments?.knowledgeMode, "pro");
  const octen = maxGeneral.find((c) => c.name === "octen_search")?.nativeArguments;
  assert.equal(octen?.premier, undefined);
  assert.equal(octen?.resultType, "dynamic");
  assert.equal(octen?.highlightMaxTokens, 600);
  assert.equal(maxGeneral.find((c) => c.name === "querit_search")?.nativeArguments?.highlights, true);

  const maxContext = autoCandidates("context", "max", { query: "grounding budget" });
  assert.equal(maxContext.find((c) => c.name === "brave_llm_context")?.nativeArguments?.maximumNumberOfTokens, 8192);
  const explicitContext = autoCandidates("context", "max", { query: "grounding budget", maximumNumberOfTokens: 16384 });
  assert.equal(explicitContext.find((c) => c.name === "brave_llm_context")?.nativeArguments?.maximumNumberOfTokens, 16384);

  const zhMax = autoCandidates("general", "max", { query: "深圳地铁16号线规划" });
  assert.equal(zhMax[0]?.name, "brave_web_search");
  assert.equal(zhMax[1]?.name, "octen_search");
  assert.deepEqual(zhMax[1]?.nativeArguments?.language, ["zh"]);
  assert.equal(zhMax[2]?.name, "keenable_search");
  assert.equal(zhMax[3]?.name, "serper_search");
  assert.equal(zhMax[4]?.name, "exa_search");
  assert.equal(zhMax[4]?.nativeArguments?.highlights, true);
  assert.equal(zhMax[5]?.name, "exa_web_search_advanced_exa");
  assert.equal(zhMax[5]?.nativeArguments?.enableHighlights, true);

  const codeMax = autoCandidates("code", "max", { query: "typescript abort signal" });
  const queritCode = codeMax.find((c) => c.name === "querit_search");
  assert.equal(queritCode?.nativeArguments?.vertical, "code");
  assert.equal(queritCode?.nativeArguments?.highlights, true);

  // Keyless policies: prefer widens economy; fallback keeps paid primaries ahead of keyless.
  const keyless = new Set(["parallel_mcp", "tavily_keyless", "you_mcp"]);
  const economy = autoCandidates("general", "balanced", { query: "singleword" }, keyless, "prefer");
  assert.equal(economy[0]?.name, "parallel_mcp_web_search");
  const fallback = autoCandidates("general", "balanced", { query: "three word query" }, keyless, "fallback");
  assert.equal(fallback[0]?.name, "keenable_search");
  assert.equal(fallback[1]?.name, "parallel_search");
  assert.equal(fallback[fallback.length - 1]?.name, "tavily_keyless_search");

  const fetchFallback = fetchCandidates("balanced", { url: "https://example.com" }, new Set(["parallel_mcp"]), "fallback");
  assert.equal(fetchFallback[0]?.name, "direct_markdown_fetch");
  assert.equal(fetchFallback[1]?.name, "keenable_fetch");
  assert.equal(fetchFallback[2]?.name, "parallel_extract");
  assert.equal(fetchFallback[fetchFallback.length - 1]?.name, "parallel_mcp_web_fetch");
  const fetchEconomy = fetchCandidates("balanced", {}, new Set([...keyless, "firecrawl_mcp"]), "prefer");
  assert.deepEqual(fetchEconomy.slice(0, 6).map(({ name }) => name), [
    "direct_markdown_fetch", "parallel_mcp_web_fetch", "firecrawl_mcp_firecrawl_scrape",
    "tavily_keyless_fetch", "you_mcp_you_extract", "keenable_fetch",
  ]);
});

test("hedged failover launches a distinct backup only when primary stalls, aborts the loser, and avoids false penalties", async () => {
  const original = globalThis.fetch;
  let parallelCalls = 0;
  let serperCalls = 0;
  let parallelAborted = false;
  let parallelDelayMs = 15;
  let denyBackup = false;

  globalThis.fetch = async (input, init) => {
    const host = new URL(String(input)).hostname;
    if (host === "api.parallel.ai") {
      parallelCalls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, parallelDelayMs);
        init?.signal?.addEventListener("abort", () => {
          parallelAborted = true;
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      });
      return Response.json({ results: [{ url: "https://primary.example/", title: "Primary", excerpts: ["Primary body"] }] });
    }
    if (host === "google.serper.dev") {
      serperCalls += 1;
      if (denyBackup) return new Response("blocked by safety policy", { status: 403 });
      return Response.json({ organic: [{ link: "https://backup.example/", title: "Backup", snippet: "Fast backup" }] });
    }
    throw new Error(`Unexpected host ${host}`);
  };

  try {
    await withToolkit(
      { parallel: restProvider("parallel"), serper: restProvider("serper") },
      async (toolkit) => {
        // Fast primary (< 80ms hedge): backup is NEVER called.
        const fast = await toolkit.callTool("search_auto", { query: "fast query", quality: "balanced" });
        assert.equal(routeOf(fast).provider, "parallel");
        assert.equal(autoMeta(fast).hedged, undefined);
        assert.equal(parallelCalls, 1);
        assert.equal(serperCalls, 0);
        const primaryLatency = toolkit.rotation.providerLatencies("search").get("parallel") ?? 0;

        // Slow primary (250ms > 60ms hedge): Serper launches speculatively, wins fast, aborts Parallel.
        parallelDelayMs = 250;
        const hedged = await toolkit.callTool("search_auto", { query: "slow query", quality: "balanced" });
        assert.equal(routeOf(hedged).provider, "serper");
        assert.equal(autoMeta(hedged).hedged, true);
        assert.equal(autoMeta(hedged).hedgedAgainst, "parallel");
        assert.equal(parallelAborted, true);
        assert.equal(serperCalls, 1);

        // Aborted primary must NOT be penalized in provider_health.
        assert.equal(toolkit.rotation.providerFailureScores("search").get("parallel") ?? 0, 0);
        assert.ok((toolkit.rotation.providerLatencies("search").get("parallel") ?? 0) > primaryLatency);
        // Winning backup recorded latency EWMA and surfaced it in status.
        const status = toolkit.status() as { routing: Json; providers: Array<Json> };
        assert.equal(status.routing.preset, "quality");
        const serperRow = status.providers.find((p) => p.name === "serper");
        assert.equal(typeof serperRow?.latencyMs, "number");

        denyBackup = true;
        parallelAborted = false;
        await assert.rejects(toolkit.callTool("search_auto", { query: "policy refusal", quality: "balanced" }), /safety policy/);
        assert.equal(parallelAborted, true, "fatal hedge refusal aborts the primary");
        assert.equal(toolkit.rotation.status("serper", ["k1"]).keys[0]?.status.status, "healthy");
        assert.equal(toolkit.rotation.providerFailureScores("search").get("serper") ?? 0, 0);
      },
      { routing: { preset: "quality", searchHedgeMs: 60 } },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("crossCheck counts a transform exception as a failed leg and refills from a third index", async () => {
  const names = ["parallel", "serper", "brave"];
  await withToolkit(Object.fromEntries(names.map((name) => [name, restProvider(name)])), async (toolkit) => {
    const bindings = new Map(names.map((provider): [string, ToolBinding] => [provider, {
      provider,
      upstreamName: "search",
      exposed: { name: provider, inputSchema: { type: "object" } },
      call: async () => ({
        structuredContent: { data: { items: [{ title: "Shared", url: "https://example.com", text: provider }] } },
      }),
    }]));
    const checked = await crossCheck({
      config: toolkit.config,
      rotation: toolkit.rotation,
      bindings,
      noteOutcome: () => undefined,
      noteLatency: () => undefined,
    }, names.map((name) => ({ name })), {
      tool: "search_auto",
      capability: "search",
      maxProviders: 3,
      meta: {},
      emptyError: "No providers",
      transform: (output, provider) => {
        if (provider === "serper") throw new Error("Cannot decode result");
        return output;
      },
    }, 10, 500, "query");
    assert.equal(checked?.summary.status, "complete");
    assert.deepEqual(checked?.summary.failed, ["serper"]);
    assert.deepEqual(checked?.attempts.map((attempt) => attempt.outcome), ["success", "error", "success"]);
  });
});

test("latency EWMA softly demotes persistently slow providers behind fast healthy peers", async () => {
  const original = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    hosts.push(host);
    if (host === "api.parallel.ai") return Response.json({ results: [{ url: "https://p.example/", title: "P", excerpts: ["P"] }] });
    if (host === "google.serper.dev") return Response.json({ organic: [{ link: "https://s.example/", title: "S", snippet: "S" }] });
    throw new Error(`Unexpected host ${host}`);
  };
  try {
    await withToolkit({ parallel: restProvider("parallel"), serper: restProvider("serper") }, async (toolkit) => {
      // Seed parallel with persistently high latency (10s > 8s threshold) and serper with fast 300ms latency.
      toolkit.rotation.recordProviderOutcome("parallel", false, "search", undefined, 10_000);
      toolkit.rotation.recordProviderOutcome("serper", false, "search", undefined, 300);
      const output = await toolkit.callTool("search_auto", { query: "latency demotion", quality: "balanced" });
      assert.equal(routeOf(output).provider, "serper");
      assert.deepEqual(hosts, ["google.serper.dev"]);
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("RotationStore tracks latency freshness independently from failures and floors censored samples", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-latency-"));
  const store = new RotationStore(join(dir, "state.db"));
  try {
    store.recordProviderOutcome("brave", false, "search", undefined, 1000);
    assert.equal(Math.round(store.providerLatencies("search").get("brave") ?? 0), 1000);
    // EWMA: 1000 * 0.65 + 2000 * 0.35 = 1350
    store.recordProviderOutcome("brave", false, "search", undefined, 2000);
    assert.equal(Math.round(store.providerLatencies("search").get("brave") ?? 0), 1350);
    // Failure preserves previous latency reading rather than overwriting it.
    store.recordProviderOutcome("brave", true, "search", 60_000);
    assert.equal(Math.round(store.providerLatencies("search").get("brave") ?? 0), 1350);
    const before = store.providerHealthSnapshot("search");
    store.recordProviderLatency("brave", 10, "search", { floorExisting: true });
    assert.deepEqual(store.providerHealthSnapshot("search"), before);
    t.mock.timers.tick(30 * 60_000);
    store.recordProviderOutcome("brave", true, "search");
    t.mock.timers.tick(1);
    assert.equal(store.providerHealthSnapshot("search").latencies.has("brave"), false);

    store.recordProviderLatency("brave", 20_000, "search");
    t.mock.timers.tick(30 * 60_000 + 1);
    store.recordProviderLatency("brave", 2_800, "search", { floorExisting: true });
    assert.equal(store.providerLatencies("search").get("brave"), 2_800);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("thorough preset auto-enables crossCheck with error refill and honors explicit crossCheck=false", async () => {
  const original = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    hosts.push(host);
    if (host === "api.parallel.ai") return Response.json({ results: [{ url: "https://shared.example/", title: "Shared", excerpts: ["Parallel"] }] });
    if (host === "api.search.brave.com") return new Response("Service Unavailable", { status: 503 });
    if (host === "google.serper.dev") {
      return Response.json({ organic: [{ link: "https://shared.example/", title: "Shared", snippet: "Serper" }] });
    }
    throw new Error(`Unexpected host ${host}`);
  };
  try {
    await withToolkit(
      { parallel: restProvider("parallel"), serper: restProvider("serper"), brave: restProvider("brave") },
      async (toolkit) => {
        // Thorough checks the first two eligible indexes, then asks Serper after Brave returns 503.
        const autoChecked = await toolkit.callTool("search_auto", { query: "auto refill test" });
        const cc = autoMeta(autoChecked).crossCheck as { status: string; routes: Json[]; failed: string[]; corroborated: number };
        assert.equal(autoMeta(autoChecked).quality, "max");
        assert.equal(autoMeta(autoChecked).preset, "thorough");
        assert.equal(cc.status, "complete");
        assert.deepEqual(hosts, ["api.parallel.ai", "api.search.brave.com", "google.serper.dev"]);
        assert.deepEqual(cc.failed, ["brave"]);
        assert.deepEqual(cc.routes.map((r) => r.provider), ["parallel", "serper"]);
        assert.equal(cc.corroborated, 1);

        // Explicit crossCheck=false overrides the thorough preset.
        hosts.length = 0;
        const single = await toolkit.callTool("search_auto", { query: "single override", crossCheck: false, quality: "balanced" });
        assert.equal(autoMeta(single).crossCheck, undefined);
        assert.equal(autoMeta(single).quality, "balanced");
        assert.deepEqual(hosts, ["api.parallel.ai"]);
      },
      { routing: { preset: "thorough", searchHedgeMs: 0 } },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("HTTP token policies validate and isolate per-token routingPreset overrides", async () => {
  const ownerSecret = "owner-secret-token";
  const friendSecret = "friend-secret-token";
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");

  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash: sha("bad"), routingPreset: "ultra" }])),
    /routingPreset must be one of/,
  );

  const policies = parseHttpTokenPolicies(JSON.stringify([
    { hash: sha(ownerSecret), role: "owner", routingPreset: "quality" },
    { hash: sha(friendSecret), role: "client", routingPreset: "balanced", tools: ["search_auto", "search_pool_status"] },
  ]));
  assert.equal(policies[0]?.routingPreset, "quality");
  assert.equal(policies[1]?.routingPreset, "balanced");

  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    if (host === "api.parallel.ai") {
      return Response.json({ results: [{ url: "https://p.example/", title: "P", excerpts: ["Result"] }] });
    }
    throw new Error(`Unexpected host ${host}`);
  };

  try {
    await withToolkit(
      { parallel: restProvider("parallel") },
      async (toolkit) => {
        const { app, close } = createSearchToolkitHttpApp(toolkit, { tokens: policies, stateless: true });
        const server = app.listen(0, "127.0.0.1");
        await new Promise<void>((resolve) => server.once("listening", resolve));
        const { port } = server.address() as AddressInfo;
        const callMcp = async (token: string, name: string, args: Json) => {
          const response = await original(`http://127.0.0.1:${port}/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          });
          assert.equal(response.status, 200);
          const text = await response.text();
          const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
          const parsed = line ? JSON.parse(line.slice(6)) : JSON.parse(text);
          return parsed.result;
        };
        try {
          const ownerRes = await callMcp(ownerSecret, "search_auto", { query: "token preset check" });
          assert.equal(ownerRes._meta.searchToolkit.auto.quality, "max");
          assert.equal(ownerRes._meta.searchToolkit.auto.preset, "quality");

          const friendRes = await callMcp(friendSecret, "search_auto", { query: "token preset check" });
          assert.equal(friendRes._meta.searchToolkit.auto.quality, "balanced");
          assert.equal(friendRes._meta.searchToolkit.auto.preset, undefined);
        } finally {
          await close();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
      { routing: { preset: "thorough" } },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("an env preset replaces unrelated preset overrides and preserves matching explicit tuning", () => {
  const tuning = { preset: "quality" as const, searchHedgeMs: 777, allowancePolicy: "off" as const };
  assert.deepEqual(resolveRoutingPolicy(tuning, { envPreset: "balanced" }), resolveRoutingPolicy(tuning, { tokenPreset: "balanced" }));
  assert.equal(resolveRoutingPolicy(tuning, { envPreset: "quality" }).searchHedgeMs, 777);
  assert.equal(resolveRoutingPolicy(tuning).allowancePolicy, "off");
});

test("crossCheck skips alias votes and cuts off a slow second index while retaining upstream warnings", async (t) => {
  const names = ["parallel", "mirror", "serper", "brave"];
  const providers = Object.fromEntries(names.map((name) => [name, restProvider(name === "mirror" ? "parallel" : name)]));
  await withToolkit(providers, async (toolkit) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const calls: string[] = [];
    let stopped = false;
    const bindings = new Map(names.map((provider): [string, ToolBinding] => [provider, {
      provider, upstreamName: "search", exposed: { name: provider, inputSchema: { type: "object" } },
      call: async (_, opts) => {
        calls.push(provider);
        if (provider === "serper") return new Promise((_, reject) => {
          opts?.signal?.addEventListener("abort", () => { stopped = true; reject(new Error("cancelled")); }, { once: true });
        });
        return { structuredContent: { data: { warnings: ["limited by " + provider],
          items: [{ url: "https://example.org/", title: "Shared" }] } } };
      },
    }]));
    const checking = crossCheck({
      rotation: toolkit.rotation, config: toolkit.config, bindings, noteOutcome: () => {},
    }, names.map((name) => ({ name })), {
      tool: "search_auto", capability: "search", meta: {}, emptyError: "none", hedgeAfterMs: 100, maxProviders: 3,
    }, 5, 300, "query");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["parallel", "serper"]);
    t.mock.timers.tick(2501);
    const checked = await checking;
    assert.deepEqual(calls, ["parallel", "serper", "brave"]);
    assert.equal(checked?.summary.corroborated, 1);
    assert.equal(stopped, true);
    assert.match(JSON.stringify(checked?.output), /limited by parallel.*limited by brave/);
  });
});

test("thin exact results fall through to verified hits within the routing budget", async () => {
  const names = ["parallel", "serper"];
  await withToolkit(Object.fromEntries(names.map((name) => [name, restProvider(name)])), async (toolkit) => {
    const bindings = new Map(names.map((provider): [string, ToolBinding] => [provider, {
      provider, upstreamName: "search", exposed: { name: provider, inputSchema: { type: "object" } },
      call: async () => ({ structuredContent: { data: { items: [
        { url: "https://example.org/", quoteMatch: provider === "parallel" ? "unverified" : "matched" },
      ] } } }),
    }]));
    const result = await runChain({
      rotation: toolkit.rotation, config: toolkit.config, bindings, noteOutcome: () => {},
    }, names.map((name) => ({ name })), {
      tool: "search_auto", capability: "search", meta: { mode: "exact" }, maxProviders: 2, emptyError: "none",
    });
    assert.equal(routeOf(result).provider, "serper");
    assert.match(JSON.stringify(autoMeta(result)), /thin_fallback/);
  });
});
