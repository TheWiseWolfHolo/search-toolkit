import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  boundedInteger,
  ConcurrencyBulkhead,
  createSearchToolkitHttpApp,
  enforceArgumentValues,
  isLoopbackHost,
  parseHttpTokenPolicies,
  parseTrustProxy,
  TwoWindowRateLimiter,
} from "../src/http.js";
import { clearKnownSecretsForTest, registerKnownSecrets } from "../src/provenance.js";
import { SearchToolkit } from "../src/toolkit.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function initPayload(id = 1) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "http-test", version: "1.0.0" },
    },
  });
}

test("Streamable HTTP serves the shared toolkit behind bearer authentication", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      brave: {
        enabled: true,
        automatic: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  }));
  const ownerToken = "owner-test-token";
  const guestToken = "guest-test-token";
  const limitedToken = "limited-test-token";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: [
      { hash: sha256(ownerToken) },
      {
        hash: sha256(guestToken),
        tools: ["search_auto", "search_images"],
        requestsPerMinute: 30,
        maxSessions: 1,
      },
      {
        hash: sha256(limitedToken),
        tools: ["search_pool_status"],
        requestsPerMinute: 1,
      },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const port = (listener.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  try {
    // Unauthenticated oversized body returns 401 (auth runs BEFORE express.json body parsing).
    const unauthOversized = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ padding: "x".repeat(110 * 1024) }),
    });
    assert.equal(unauthOversized.status, 401);

    // Case-insensitive Bearer scheme is accepted.
    const lowercaseInit = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(10),
    });
    assert.equal(lowercaseInit.status, 200);
    await lowercaseInit.body?.cancel();

    // Stateful 404 on unknown session ID and 400 on non-initialize without session ID.
    const unknownSession = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": "does-not-exist",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }),
    });
    assert.equal(unknownSession.status, 404);

    const noInit = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list", params: {} }),
    });
    assert.equal(noInit.status, 400);

    const owner = new Client({ name: "search-toolkit-http-owner-test", version: "1.0.0" });
    const ownerTransport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${ownerToken}` } },
    });
    await owner.connect(ownerTransport as unknown as Parameters<typeof owner.connect>[0]);
    const ownerTools = await owner.listTools();
    assert.ok(ownerTools.tools.some((tool) => tool.name === "search_pool_status"));
    assert.ok(ownerTransport.sessionId);

    const excessiveInput = await owner.callTool({
      name: "search_auto",
      arguments: { query: "example", padding: Array(10_001).fill(null) },
    });
    assert.equal(excessiveInput.isError, true);
    assert.match(String((excessiveInput.content as Array<{ text?: string }>)[0]?.text), /Tool input exceeds 10000/);

    // Authenticated oversized body returns 413.
    const excessiveBody = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ padding: "x".repeat(100 * 1024) }),
    });
    assert.equal(excessiveBody.status, 413);
    assert.ok((await owner.listTools()).tools.length > 0);

    const ownerSecond = new Client({ name: "search-toolkit-http-owner-second-test", version: "1.0.0" });
    const ownerSecondTransport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${ownerToken}` } },
    });
    await ownerSecond.connect(ownerSecondTransport as unknown as Parameters<typeof ownerSecond.connect>[0]);
    assert.ok((await ownerSecond.listTools()).tools.length > 0);

    const crossTokenSession = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${guestToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": ownerTransport.sessionId ?? "",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    // Cross-token session access returns uniform 404 to prevent session-existence probing.
    assert.equal(crossTokenSession.status, 404);

    const guest = new Client({ name: "search-toolkit-http-guest-test", version: "1.0.0" });
    const guestTransport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${guestToken}` } },
    });
    await guest.connect(guestTransport as unknown as Parameters<typeof guest.connect>[0]);
    const guestTools = await guest.listTools();
    assert.deepEqual(guestTools.tools.map((tool) => tool.name), ["search_auto", "search_images"]);
    const firstGuestSessionId = guestTransport.sessionId!;

    // When guest's existing session is idle (inFlight === 0), a new initialize evicts the old LRU session cleanly.
    const replacedSession = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${guestToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(3),
    });
    assert.equal(replacedSession.status, 200);
    const secondGuestSessionId = replacedSession.headers.get("mcp-session-id");
    assert.ok(secondGuestSessionId && secondGuestSessionId !== firstGuestSessionId);
    await replacedSession.body?.cancel();

    // Evicted first session now returns 404.
    const evictedCheck = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${guestToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": firstGuestSessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/list", params: {} }),
    });
    assert.equal(evictedCheck.status, 404);

    // Reconnect guest to verify ACLs & argument validation on a live session.
    const guest2 = new Client({ name: "search-toolkit-http-guest2-test", version: "1.0.0" });
    const guest2Transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${guestToken}` } },
    });
    await guest2.connect(guest2Transport as unknown as Parameters<typeof guest2.connect>[0]);
    const denied = await guest2.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal(denied.isError, true);
    const invalidArguments = [
      {},
      { query: "" },
      { query: "image", limit: "abc" },
      { query: "image", limit: 21 },
      { query: "image", bogusField: true },
    ];
    for (const arguments_ of invalidArguments) {
      const invalid = await guest2.callTool({ name: "search_images", arguments: arguments_ });
      assert.equal(invalid.isError, true);
      const invalidContent = invalid.content as Array<{ type: string; text?: string }>;
      assert.match(String(invalidContent[0]?.text ?? ""), /Invalid arguments for search_images/);
    }

    const limited = new Client({ name: "search-toolkit-http-limit-test", version: "1.0.0" });
    const limitedTransport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${limitedToken}` } },
    });
    await limited.connect(limitedTransport as unknown as Parameters<typeof limited.connect>[0]);
    assert.equal((await limited.callTool({ name: "search_pool_status", arguments: {} })).isError, undefined);
    const rateLimited = await limited.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal(rateLimited.isError, true);
    const rateContent = rateLimited.content as Array<{ type: string; text?: string }>;
    assert.match(String(rateContent[0]?.text ?? ""), /Rate limit exceeded .*retry in \d+s/);

    await Promise.all([owner.close(), ownerSecond.close(), guest.close(), guest2.close(), limited.close()]);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP numeric settings, loopback helper, and token policy parsing validate roles and scoped rules", () => {
  assert.equal(boundedInteger(Number.NaN, 18_473, 1, 65_535), 18_473);
  assert.equal(boundedInteger(-1, 1_800_000, 1_000, 86_400_000), 1_800_000);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("LOCALHOST"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);

  const parsed = parseHttpTokenPolicies(JSON.stringify([{
    hash: "a".repeat(64),
    role: "client",
    tools: ["search_auto"],
    requestsPerMinute: 30,
    maxSessions: 8,
    allowedToolArguments: { "grok_*": { depth: ["fast", "deep"] } },
  }]));
  assert.deepEqual(parsed, [{
    hash: "a".repeat(64),
    role: "client",
    tools: ["search_auto"],
    requestsPerMinute: 30,
    maxSessions: 8,
    allowedToolArguments: { "grok_*": { depth: ["fast", "deep"] } },
  }]);
  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash: "a".repeat(64), role: "superadmin" }])),
    /role/,
  );
  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash: "a".repeat(64), allowedToolArguments: { "grok_*": { depth: "fast" } } }])),
    /must map tool patterns to argument allowlists/,
  );
  for (const pattern of ["grok_*_search", "*search", "grok_**"]) {
    assert.throws(() => parseHttpTokenPolicies(JSON.stringify([
      { hash: "a".repeat(64), allowedToolArguments: { [pattern]: { depth: ["fast"] } } },
    ])), /allowedToolArguments/);
  }
  assert.throws(() => parseHttpTokenPolicies(JSON.stringify([
    { hash: "a".repeat(64) }, { hash: "A".repeat(64) },
  ])), /Duplicate HTTP token hash/);
});

test("HTTP token policies enforce allowedArgumentValues, tool-scoped allowedToolArguments, and search_rotation_probe ACLs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-args-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    profile: "curated",
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["test-key-1"], integration: { kind: "rest", adapter: "brave" } },
      grok: { enabled: true, auto: [], keys: ["test-key-2"], integration: { kind: "rest", adapter: "grok" } },
    },
  }));
  const friendToken = "friend-scoped-args-token";
  const probeRestrictedToken = "probe-restricted-token";
  const toolkit = new SearchToolkit(configPath, { profile: "curated" });
  await toolkit.initialize();
  const duplicateHash = sha256(friendToken);
  assert.throws(() => createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: duplicateHash }, { hash: duplicateHash.toUpperCase() }],
  }), /Duplicate HTTP token hash/);
  assert.throws(() => createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: duplicateHash, allowedToolArguments: { "grok_*_search": { depth: ["fast"] } } }],
  }), /single trailing \*/);
  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: parseHttpTokenPolicies(JSON.stringify([
      {
        hash: sha256(friendToken),
        role: "client",
        routingPreset: "thorough",
        allowedArgumentValues: { quality: ["balanced"] },
        allowedToolArguments: { "grok_*": { depth: ["fast", "deep"] }, "search_auto": { crossCheck: ["false"] } },
      },
      {
        hash: sha256(probeRestrictedToken),
        role: "client",
        tools: ["search_rotation_probe", "search_auto"],
      },
    ])),
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  const friend = new Client({ name: "friend-args-test", version: "1.0.0" });
  const probeClient = new Client({ name: "probe-acl-test", version: "1.0.0" });
  try {
    await friend.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${friendToken}` } },
    }) as unknown as Parameters<typeof friend.connect>[0]);
    await probeClient.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${probeRestrictedToken}` } },
    }) as unknown as Parameters<typeof probeClient.connect>[0]);

    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith("http://127.0.0.1")) return originalFetch(input, init);
      providerCalls += 1;
      if (String(input).includes("api.x.ai")) {
        return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "grok ok" }] }] });
      }
      return Response.json({ web: { results: [{ url: "https://example.com", title: "Ex", description: "Body" }] } });
    };

    // Global allowedArgumentValues blocks quality=max on search_auto.
    const deniedQuality = await friend.callTool({ name: "search_auto", arguments: { query: "example", quality: "max" } });
    assert.equal(deniedQuality.isError, true);
    assert.match(String((deniedQuality.content as Array<{ text?: string }>)[0]?.text), /quality=max is not allowed for this token \(allowed: balanced\)/);
    assert.equal(providerCalls, 0);

    const omittedQuality = await friend.callTool({ name: "fetch_auto", arguments: { url: "https://example.com" } });
    assert.equal(omittedQuality.isError, true);
    assert.match(String((omittedQuality.content as Array<{ text?: string }>)[0]?.text), /quality=max is not allowed/);
    const omittedCrossCheck = await friend.callTool({ name: "search_auto", arguments: { query: "example", quality: "balanced" } });
    assert.equal(omittedCrossCheck.isError, true);
    assert.match(String((omittedCrossCheck.content as Array<{ text?: string }>)[0]?.text), /crossCheck=true is not allowed/);
    assert.equal(providerCalls, 0);

    // Tool-scoped allowedToolArguments blocks grok_* depth=max directly AND via provider_call.
    const deniedGrokDirect = await friend.callTool({ name: "grok_x_search", arguments: { query: "x", depth: "max" } });
    assert.equal(deniedGrokDirect.isError, true);
    assert.match(String((deniedGrokDirect.content as Array<{ text?: string }>)[0]?.text), /depth=max is not allowed/);

    const deniedGrokGateway = await friend.callTool({
      name: "provider_call",
      arguments: { name: "grok_web_search", arguments: { query: "w", depth: "max" } },
    });
    assert.equal(deniedGrokGateway.isError, true);
    assert.match(String((deniedGrokGateway.content as Array<{ text?: string }>)[0]?.text), /depth=max is not allowed/);
    assert.equal(providerCalls, 0);

    // Allowed grok_* depth=fast passes policy and reaches the provider.
    const allowedGrok = await friend.callTool({ name: "grok_x_search", arguments: { query: "x", depth: "fast" } });
    assert.equal(allowedGrok.isError, undefined);
    assert.equal(providerCalls, 1);

    // Non-matching tool (search_auto) is unaffected by grok_* rule.
    const okSearch = await friend.callTool({ name: "search_auto", arguments: { query: "example", quality: "balanced", crossCheck: false } });
    assert.equal(okSearch.isError, undefined);
    assert.equal(providerCalls, 2);

    // search_rotation_probe enforces ACL both when `tool` is omitted and when explicitly disallowed.
    const callsBeforeProbe = providerCalls;
    const probeOmitted = await probeClient.callTool({
      name: "search_rotation_probe",
      arguments: { provider: "brave", query: "ping" },
    });
    assert.equal(probeOmitted.isError, true);
    assert.match(String((probeOmitted.content as Array<{ text?: string }>)[0]?.text), /not available for this token/);

    const probeExplicit = await probeClient.callTool({
      name: "search_rotation_probe",
      arguments: { provider: "brave", query: "ping", tool: "brave_web_search" },
    });
    assert.equal(probeExplicit.isError, true);
    assert.match(String((probeExplicit.content as Array<{ text?: string }>)[0]?.text), /not available for this token/);
    assert.equal(providerCalls, callsBeforeProbe, "blocked probes must never invoke upstream providers");
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.all([friend.close(), probeClient.close()]);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Stateless Streamable HTTP supports per-token profiles, fast 405 on GET/PUT, 200 on DELETE, and deterministic concurrent reload coalescing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-stateless-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["test-key"], integration: { kind: "rest", adapter: "brave" } },
      serper: { enabled: true, auto: ["search"], keys: ["test-key-2"], integration: { kind: "rest", adapter: "serper" } },
    },
  }));
  const fullToken = "owner-full-token";
  const leanToken = "owner-lean-token";
  const scopedToken = "scoped-guest-token";
  const toolkit = new SearchToolkit(configPath, { profile: "full" });
  await toolkit.initialize();
  let reloads = 0;
  const reloadEntered = deferred();
  const reloadRelease = deferred();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    tokens: parseHttpTokenPolicies(JSON.stringify([
      { hash: sha256(fullToken), role: "owner", profile: "full" },
      { hash: sha256(leanToken), role: "owner", profile: "lean" },
      { hash: sha256(scopedToken), role: "client", tools: ["search_auto"] },
    ])),
    onReload: async () => {
      reloads += 1;
      const next = new SearchToolkit(configPath, { profile: "full" });
      await next.initialize();
      if (reloads === 1) {
        reloadEntered.resolve();
        await reloadRelease.promise;
      }
      return next;
    },
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const port = (listener.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json()) as { ok: boolean; mode: string };
    assert.deepEqual(health, { ok: true, mode: "stateless" });

    // Stateless GET and PUT return 405; DELETE returns 200.
    const getResp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${fullToken}`, Accept: "text/event-stream" },
    });
    assert.equal(getResp.status, 405);

    const putResp = await fetch(`${baseUrl}/mcp`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    assert.equal(putResp.status, 405);

    const delResp = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    assert.equal(delResp.status, 200);
    assert.deepEqual(await delResp.json(), { ok: true });

    const fullClient = new Client({ name: "full-client", version: "1.0.0" });
    await fullClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${fullToken}` } },
    }) as unknown as Parameters<typeof fullClient.connect>[0]);
    const fullNames = (await fullClient.listTools()).tools.map((t) => t.name);
    assert.ok(fullNames.includes("brave_web_search"));
    assert.ok(!fullNames.includes("provider_call"));

    const leanClient = new Client({ name: "lean-client", version: "1.0.0" });
    await leanClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${leanToken}` } },
    }) as unknown as Parameters<typeof leanClient.connect>[0]);
    const leanNames = (await leanClient.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(leanNames, [
      "fetch_auto", "provider_call", "provider_tools", "search_auto",
      "search_images", "search_pool_status", "search_rotation_probe",
    ]);
    const leanStatusRaw = await leanClient.callTool({ name: "search_pool_status", arguments: { verbose: true } });
    const leanStatus = JSON.parse(String((leanStatusRaw.content as Array<{ text?: string }>)[0]?.text ?? "{}")) as {
      profile?: string;
      tools?: string[];
    };
    assert.equal(leanStatus.profile, "lean");
    assert.deepEqual(leanStatus.tools?.slice().sort(), leanNames);

    const deniedReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    assert.equal(deniedReload.status, 403);

    // The first generation has already read the old config when the update is written.
    const reloadA = fetch(`${baseUrl}/admin/reload`, { method: "POST", headers: { Authorization: `Bearer ${fullToken}` } });
    await reloadEntered.promise;
    writeFileSync(configPath, JSON.stringify({
      version: 2, statePath: join(directory, "state.db"),
      providers: { brave: { enabled: true, auto: ["search"], keys: ["test-key"], integration: { kind: "rest", adapter: "brave" } } },
    }));
    const trailingArrived = deferred();
    let trailingRequests = 0;
    listener.on("request", (request) => {
      if (request.url === "/admin/reload" && ++trailingRequests === 2) trailingArrived.resolve();
    });
    const reloadB = fetch(`${baseUrl}/admin/reload`, { method: "POST", headers: { Authorization: `Bearer ${fullToken}` } });
    const reloadC = fetch(`${baseUrl}/admin/reload`, { method: "POST", headers: { Authorization: `Bearer ${fullToken}` } });
    await trailingArrived.promise;
    reloadRelease.resolve();
    const [okReloadA, okReloadB, okReloadC] = await Promise.all([reloadA, reloadB, reloadC]);
    assert.equal(okReloadA.status, 200);
    assert.equal(okReloadB.status, 200);
    assert.equal(okReloadC.status, 200);
    const [first, second, third] = await Promise.all([okReloadA.json(), okReloadB.json(), okReloadC.json()]) as Array<{ tools: number }>;
    assert.equal(reloads, 2);
    assert.ok(first!.tools > second!.tools, "trailing generation must reflect the new config");
    assert.deepEqual(second, third);
    assert.equal(second!.tools, runtime.currentToolkit().listTools().length);

    await Promise.all([fullClient.close(), leanClient.close()]);
  } finally {
    reloadRelease.resolve();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await runtime.currentToolkit().close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readiness distinguishes failed discovery from pending unlock and reload protects the active catalog and token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-http-readiness-"));
  const instances: SearchToolkit[] = [];
  const create = async (providers: Record<string, unknown>) => {
    const path = join(dir, `config-${instances.length}.json`);
    writeFileSync(path, JSON.stringify({
      version: 2, statePath: join(dir, `state-${instances.length}.db`), providers, secrets: { hushkeyMode: "env" },
    }));
    const toolkit = new SearchToolkit(path, { profile: "lean" });
    instances.push(toolkit);
    await toolkit.initialize();
    return toolkit;
  };
  const mcp = (key: string) => ({ fake: {
    enabled: true, auto: [], keys: [key],
    integration: { kind: "stdio_mcp", command: process.execPath, args: ["-e", "process.exit(1)"], envKey: "FAKE_KEY" },
  } });
  const failed = await create(mcp("test-key"));
  const owner = "readiness-owner";
  const restricted = "readiness-client";
  let next = failed;
  let token = owner;
  const runtime = createSearchToolkitHttpApp(failed, {
    stateless: true,
    tokens: [{ hash: sha256(owner), role: "owner" }],
    onReload: async () => next,
    onReloadTokens: () => [
      { hash: sha256(token), role: "owner" },
      { hash: sha256(restricted), role: "client", tools: ["provider_tools"] },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  t.after(async () => {
    await runtime.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    for (const toolkit of instances) await toolkit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const ready = async () => (await fetch(base + "/readyz")).status;
  assert.ok(failed.listTools().length > 0);
  assert.ok(failed.warnings.some((message) => message.includes("fake")));
  assert.equal(await ready(), 503);
  next = await create({});
  await runtime.reload!();
  assert.equal(await ready(), 200);
  next = await create({ brave: { enabled: true, auto: ["search"], keys: ["demo"], integration: { kind: "rest", adapter: "brave" } } });
  await runtime.reload!();
  const healthy = next;
  token = "new-readiness-owner";
  for (const replacement of [await create(mcp("test-key")), await create({})]) {
    next = replacement;
    await assert.rejects(runtime.reload!(), /no provider tools/i);
    assert.equal(runtime.currentToolkit(), healthy);
    assert.equal(await ready(), 200);
    assert.throws(() => replacement.rotation.database(), /closed/);
  }
  const metrics = await fetch(base + "/metrics", { headers: { Authorization: `Bearer ${owner}` } });
  assert.equal(metrics.status, 200);
  assert.equal((await metrics.json() as { reloadEpoch: number }).reloadEpoch, 2);
  const original = process.env.ST_READINESS_PENDING;
  process.env.ST_READINESS_PENDING = "fixture-only";
  t.after(() => {
    if (original === undefined) delete process.env.ST_READINESS_PENDING;
    else process.env.ST_READINESS_PENDING = original;
  });
  next = await create(mcp("hushkey:ST_READINESS_PENDING"));
  await runtime.reload!();
  assert.equal(runtime.currentToolkit(), next);
  assert.equal(await ready(), 200);
  const discover = async (bearer: string) => (await fetch(base + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "provider_tools", arguments: { provider: "fake" } } }),
  })).text();
  assert.match(await discover(restricted), /not available for this token/);
  assert.equal(await ready(), 200);
  assert.match(await discover(token), /"isError":true/);
  assert.equal(await ready(), 503, "a failed catalog after unlock is no longer waiting for credentials");
});

test("Stateful /admin/reload keeps retired toolkit alive until in-flight calls finish and evicts old sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-reload-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["test-key"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const ownerToken = "stateful-owner-token";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();

  let oldToolkitClosed = false;
  const origClose = toolkit.close.bind(toolkit);
  toolkit.close = async () => {
    oldToolkitClosed = true;
    return origClose();
  };

  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: sha256(ownerToken), role: "owner" }],
    onReload: async () => {
      const next = new SearchToolkit(configPath, { cache: false });
      await next.initialize();
      return next;
    },
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;

  const originalFetch = globalThis.fetch;
  const callEntered = deferred();
  const releaseCall = deferred();
  const client = new Client({ name: "inflight-reload-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${ownerToken}` } },
  });
  try {
    await client.connect(transport as unknown as Parameters<typeof client.connect>[0]);
    const oldSessionId = transport.sessionId!;

    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      callEntered.resolve();
      await releaseCall.promise;
      return Response.json({
        web: { results: [{ url: "https://example.com/ok", title: "Inflight OK", description: "Completed cleanly" }] },
      });
    };

    const inflightCall = client.callTool({ name: "search_auto", arguments: { query: "inflight" } });
    inflightCall.catch(() => undefined);
    await callEntered.promise;

    // Trigger reload while the stateful tool call is still in-flight.
    const reloadResp = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(reloadResp.status, 200);
    assert.equal(oldToolkitClosed, false, "retired toolkit must remain open while an in-flight call holds a reference");

    // Old session ID was evicted by reload.
    const staleSession = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": oldSessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    assert.equal(staleSession.status, 404);

    // Release the in-flight provider fetch -> call finishes cleanly and retires old toolkit.
    releaseCall.resolve();
    const out = await inflightCall;
    assert.equal(out.isError, undefined);
    assert.match(String((out.content as Array<{ text?: string }>)[1]?.text), /Inflight OK/);

    // Give the async retire close microtask a tick to run.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(oldToolkitClosed, true, "retired toolkit closes immediately after last in-flight call drains");
  } finally {
    releaseCall.resolve();
    globalThis.fetch = originalFetch;
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await runtime.currentToolkit().close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Origin/CORS preflight, allowedHosts case-insensitivity, explicit owner vs client role, and /admin/shutdown", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-cors-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      serper: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "serper" } },
    },
  }));
  const restrictedOwnerToken = "restricted-owner-token";
  const unrestrictedClientToken = "hermes-like-client-token";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  let shutdownCalled = false;
  const shutdownFired = deferred();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    allowedHosts: ["127.0.0.1", "Example.COM:8787", "::1"],
    allowedOrigins: ["https://allowed.example"],
    tokens: [
      { hash: sha256(restrictedOwnerToken), role: "owner", requestsPerMinute: 60, maxSessions: 8 },
      { hash: sha256(unrestrictedClientToken), role: "client" },
    ],
    onReload: async () => toolkit,
    onShutdown: async () => {
      shutdownCalled = true;
      shutdownFired.resolve();
    },
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const port = (listener.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const originalFetch = globalThis.fetch;
  try {
    // Disallowed Origin returns 403 on /mcp, /admin/reload, and /admin/shutdown.
    for (const path of ["/mcp", "/admin/reload", "/admin/shutdown"]) {
      const badOrigin = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { Origin: "https://evil.example", Authorization: `Bearer ${restrictedOwnerToken}` },
      });
      assert.equal(badOrigin.status, 403, `${path} rejects disallowed Origin`);
    }

    // Allowed Origin OPTIONS preflight returns 204 with CORS headers.
    const preflight = await fetch(`${baseUrl}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://allowed.example" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://allowed.example");
    assert.equal(preflight.headers.get("vary"), "Origin");
    assert.equal(preflight.headers.get("access-control-expose-headers"), "MCP-Session-Id, Retry-After, X-Request-Id");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/);

    // OPTIONS without Origin returns 405.
    const bareOptions = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(bareOptions.status, 405);

    // Host header validation is case-insensitive and rejects unknown Host with 403.
    const { request: httpRequest } = await import("node:http");
    const rawHostCheck = (hostHeader: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/healthz", method: "GET", headers: { Host: hostHeader } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.once("error", reject);
      req.end();
    });
    assert.equal(await rawHostCheck("example.com"), 200);
    assert.equal(await rawHostCheck("EXAMPLE.COM:18473"), 200);
    assert.equal(await rawHostCheck("[::1]:18473"), 200);
    assert.equal(await rawHostCheck("evil.example"), 403);

    // Explicit role:"client" (even with no tool/rate restrictions) is NOT owner -> 403 on admin endpoints & refreshQuota rejected.
    const clientReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${unrestrictedClientToken}` },
    });
    assert.equal(clientReload.status, 403);

    const clientShutdown = await fetch(`${baseUrl}/admin/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${unrestrictedClientToken}` },
    });
    assert.equal(clientShutdown.status, 403);

    const unauthShutdown = await fetch(`${baseUrl}/admin/shutdown`, { method: "POST" });
    assert.equal(unauthShutdown.status, 401);

    const clientMcp = new Client({ name: "client-role-test", version: "1.0.0" });
    await clientMcp.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${unrestrictedClientToken}` } },
    }) as unknown as Parameters<typeof clientMcp.connect>[0]);
    const clientRefresh = await clientMcp.callTool({ name: "search_pool_status", arguments: { refreshQuota: true } });
    assert.equal(clientRefresh.isError, true);
    assert.match(String((clientRefresh.content as Array<{ text?: string }>)[0]?.text), /refreshQuota requires owner access/);
    await clientMcp.close();

    // Explicit role:"owner" (even with requestsPerMinute/maxSessions) IS owner -> reload 200 & refreshQuota works & shutdown 200.
    const ownerReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${restrictedOwnerToken}`, Origin: "https://allowed.example" },
    });
    assert.equal(ownerReload.status, 200);
    assert.equal(ownerReload.headers.get("access-control-allow-origin"), "https://allowed.example");

    const ownerMcp = new Client({ name: "owner-role-test", version: "1.0.0" });
    await ownerMcp.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${restrictedOwnerToken}` } },
    }) as unknown as Parameters<typeof ownerMcp.connect>[0]);
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      return Response.json({ balance: 500 });
    };
    const ownerRefresh = await ownerMcp.callTool({ name: "search_pool_status", arguments: { refreshQuota: true } });
    assert.equal(ownerRefresh.isError, undefined);
    await ownerMcp.close();
    globalThis.fetch = originalFetch;

    const ownerShutdown = await fetch(`${baseUrl}/admin/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${restrictedOwnerToken}` },
    });
    assert.equal(ownerShutdown.status, 200);
    await Promise.race([shutdownFired.promise, new Promise((r) => setTimeout(r, 1_000))]);
    assert.equal(shutdownCalled, true);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP enforces maxTotalSessions, authFailuresPerMinute, and initsPerMinute limits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-caps-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const tokenA = "cap-token-a";
  const tokenB = "cap-token-b";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: [
      { hash: sha256(tokenA), role: "client" },
      { hash: sha256(tokenB), role: "client" },
    ],
    maxTotalSessions: 2,
    authFailuresPerMinute: 2,
    initsPerMinute: 2,
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  try {
    // initsPerMinute: 2 on tokenA -> 2 succeed, 3rd returns 429 with Retry-After.
    const initA1 = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: initPayload(1),
    });
    assert.equal(initA1.status, 200);
    await initA1.body?.cancel();

    const initA2 = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: initPayload(2),
    });
    assert.equal(initA2.status, 200);
    await initA2.body?.cancel();

    const initA3 = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: initPayload(3),
    });
    assert.equal(initA3.status, 429);
    assert.ok(Number(initA3.headers.get("retry-after")) >= 1);
    assert.match(await initA3.text(), /Too many session initializations; retry in \d+s/);

    // maxTotalSessions: 2 already reached by tokenA's 2 sessions -> tokenB initialize hits global cap 429.
    const initB1 = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: initPayload(4),
    });
    assert.equal(initB1.status, 429);
    assert.match(await initB1.text(), /Too many active sessions on this server/);

    // authFailuresPerMinute: 2 -> two 401s, then 429 with Retry-After.
    for (let i = 0; i < 2; i += 1) {
      const fail = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
        body: initPayload(10 + i),
      });
      assert.equal(fail.status, 401);
    }
    const blocked = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
      body: initPayload(12),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    assert.match(await blocked.text(), /Too many failed authentication attempts; retry in \d+s/);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Session TTL reaper skips sessions with in-flight calls and evicts idle sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-ttl-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const token = "ttl-test-token";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: sha256(token), role: "owner" }],
    sessionTtlMs: 1_000,
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const originalFetch = globalThis.fetch;

  const busyClient = new Client({ name: "ttl-busy", version: "1.0.0" });
  const busyTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const idleClient = new Client({ name: "ttl-idle", version: "1.0.0" });
  const idleTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const callEntered = deferred();
  const releaseCall = deferred();

  try {
    await busyClient.connect(busyTransport as unknown as Parameters<typeof busyClient.connect>[0]);
    await idleClient.connect(idleTransport as unknown as Parameters<typeof idleClient.connect>[0]);
    const idleSessionId = idleTransport.sessionId!;

    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      callEntered.resolve();
      await releaseCall.promise;
      return Response.json({
        web: { results: [{ url: "https://example.com/alive", title: "Still Alive", description: "Body" }] },
      });
    };

    const busyCall = busyClient.callTool({ name: "search_auto", arguments: { query: "keep alive" } });
    busyCall.catch(() => undefined);
    await callEntered.promise;

    // Wait >2x the 1000ms session TTL so the interval reaper runs at least twice.
    await new Promise((resolve) => setTimeout(resolve, 2_250));

    // Idle session must have been reaped -> 404.
    const idleCheck = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": idleSessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/list", params: {} }),
    });
    assert.equal(idleCheck.status, 404, "idle session should be evicted after TTL");

    // Busy session survived the reaper while inFlight > 0 and completes cleanly.
    releaseCall.resolve();
    const result = await busyCall;
    assert.equal(result.isError, undefined);
    assert.match(String((result.content as Array<{ text?: string }>)[1]?.text), /Still Alive/);
  } finally {
    releaseCall.resolve();
    globalThis.fetch = originalFetch;
    await Promise.allSettled([busyClient.close(), idleClient.close()]);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parseTrustProxy validates false, hop counts, presets, and IP/CIDR lists while rejecting unsafe bare true", () => {
  assert.equal(parseTrustProxy(undefined), undefined);
  assert.equal(parseTrustProxy("   "), undefined);
  assert.equal(parseTrustProxy("0"), false);
  assert.equal(parseTrustProxy("FALSE"), false);
  assert.equal(parseTrustProxy("off"), false);
  assert.equal(parseTrustProxy("no"), false);
  assert.throws(() => parseTrustProxy("true"), /unsafe/);
  assert.throws(() => parseTrustProxy("ON"), /unsafe/);
  assert.throws(() => parseTrustProxy("yes"), /unsafe/);
  assert.equal(parseTrustProxy("1"), 1);
  assert.equal(parseTrustProxy("16"), 16);
  assert.equal(parseTrustProxy("loopback"), "loopback");
  assert.equal(parseTrustProxy("loopback, 10.0.0.0/8, 2001:db8::/32, 192.0.2.1"), "loopback, 10.0.0.0/8, 2001:db8::/32, 192.0.2.1");

  assert.throws(() => parseTrustProxy("17"), /hop count must be an integer from 1 to 16/);
  assert.throws(() => parseTrustProxy("127.0.0.1/33"), /SEARCH_TOOLKIT_HTTP_TRUST_PROXY/);
  assert.throws(() => parseTrustProxy("::1/129"), /SEARCH_TOOLKIT_HTTP_TRUST_PROXY/);
  assert.throws(() => parseTrustProxy("bogus-proxy"), /SEARCH_TOOLKIT_HTTP_TRUST_PROXY/);
  assert.throws(() => parseTrustProxy(","), /SEARCH_TOOLKIT_HTTP_TRUST_PROXY/);
});

test("trustProxy isolates auth-failure IP rate limits behind X-Forwarded-For while default ignores it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-proxy-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const token = "proxy-owner-token";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();

  const trustedRuntime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    trustProxy: "loopback",
    authFailuresPerMinute: 2,
    tokens: [{ hash: sha256(token), role: "owner" }],
  });
  const untrustedRuntime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    authFailuresPerMinute: 2,
    tokens: [{ hash: sha256(token), role: "owner" }],
  });
  const trustedListener = trustedRuntime.app.listen(0, "127.0.0.1");
  const untrustedListener = untrustedRuntime.app.listen(0, "127.0.0.1");
  await Promise.all([
    new Promise<void>((resolve) => trustedListener.once("listening", resolve)),
    new Promise<void>((resolve) => untrustedListener.once("listening", resolve)),
  ]);
  const trustedUrl = `http://127.0.0.1:${(trustedListener.address() as AddressInfo).port}/mcp`;
  const untrustedUrl = `http://127.0.0.1:${(untrustedListener.address() as AddressInfo).port}/mcp`;
  try {
    // With trustProxy="loopback", two failed attempts from 203.0.113.10 rate-limit only 203.0.113.10.
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(trustedUrl, {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "X-Forwarded-For": "203.0.113.10", "Content-Type": "application/json" },
        body: initPayload(i + 1),
      });
      assert.equal(res.status, 401);
    }
    const blockedA = await fetch(trustedUrl, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "X-Forwarded-For": "203.0.113.10", "Content-Type": "application/json" },
      body: initPayload(3),
    });
    assert.equal(blockedA.status, 429);

    const distinctIp = await fetch(trustedUrl, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "X-Forwarded-For": "203.0.113.20", "Content-Type": "application/json" },
      body: initPayload(4),
    });
    assert.equal(distinctIp.status, 401, "distinct forwarded client IP must not be blocked by another IP's failures");

    // Without trustProxy, X-Forwarded-For is ignored so both IPs share 127.0.0.1's limiter bucket.
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(untrustedUrl, {
        method: "POST",
        headers: { Authorization: "Bearer wrong", "X-Forwarded-For": "203.0.113.10", "Content-Type": "application/json" },
        body: initPayload(10 + i),
      });
      assert.equal(res.status, 401);
    }
    const sharedBlocked = await fetch(untrustedUrl, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "X-Forwarded-For": "203.0.113.20", "Content-Type": "application/json" },
      body: initPayload(12),
    });
    assert.equal(sharedBlocked.status, 429);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => trustedListener.close(() => resolve())),
      new Promise<void>((resolve) => untrustedListener.close(() => resolve())),
    ]);
    await Promise.all([trustedRuntime.close(), untrustedRuntime.close()]);
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("onReloadTokens performs atomic swap, rolls back on errors with redacted 500, and keeps hash-keyed limiters across token reorder", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-tokreload-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const ownerToken = "reload-owner-token";
  const limitedToken = "reload-limited-token";
  const newToken = "reload-added-token";
  const secretLeak = "sk-super-secret-reload-leak-99999";
  registerKnownSecrets([secretLeak]);

  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();

  let tokenReloadMode: "ok_reorder" | "throw_secret" | "empty" | "ok_revoke_then_tk_fail" = "ok_reorder";
  let toolkitReloadCalls = 0;

  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    tokens: [
      { hash: sha256(ownerToken), role: "owner" },
      { hash: sha256(limitedToken), role: "client", tools: ["search_pool_status"], requestsPerMinute: 1 },
    ],
    onReloadTokens: async () => {
      if (tokenReloadMode === "throw_secret") {
        throw new Error(`bad tokens file containing ${secretLeak}`);
      }
      if (tokenReloadMode === "empty") {
        return [];
      }
      if (tokenReloadMode === "ok_revoke_then_tk_fail") {
        return [{ hash: sha256(ownerToken), role: "owner" }];
      }
      // Reorder limitedToken from index 1 -> index 0 and add newToken.
      return [
        { hash: sha256(limitedToken), role: "client", tools: ["search_pool_status"], requestsPerMinute: 1 },
        { hash: sha256(ownerToken), role: "owner" },
        { hash: sha256(newToken), role: "client", tools: ["search_pool_status"] },
      ];
    },
    onReload: async () => {
      toolkitReloadCalls += 1;
      if (tokenReloadMode === "ok_revoke_then_tk_fail") {
        throw new Error(`providers reload failed with ${secretLeak}`);
      }
      const next = new SearchToolkit(configPath);
      await next.initialize();
      return next;
    },
  });

  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  try {
    // 1. limitedToken consumes its 1 call/min budget before reload.
    const limitedBefore = new Client({ name: "limited-before", version: "1.0.0" });
    await limitedBefore.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${limitedToken}` } },
    }) as unknown as Parameters<typeof limitedBefore.connect>[0]);
    assert.equal((await limitedBefore.callTool({ name: "search_pool_status", arguments: {} })).isError, undefined);
    await limitedBefore.close();

    // 2. Failing onReloadTokens returns 500 with redacted secret, skips onReload, and preserves old tokens.
    tokenReloadMode = "throw_secret";
    const errReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(errReload.status, 500);
    const errJson = await errReload.json() as { ok: boolean; error: string };
    assert.equal(errJson.ok, false);
    assert.ok(!errJson.error.includes(secretLeak), "500 reload error must redact registered secrets");
    assert.match(errJson.error, /<redacted>/);
    assert.equal(toolkitReloadCalls, 0);

    // 3. Empty token array is rejected and preserves old tokens.
    tokenReloadMode = "empty";
    const emptyReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(emptyReload.status, 500);
    assert.match(await emptyReload.text(), /At least one Search Toolkit HTTP token policy is required/);
    assert.equal(toolkitReloadCalls, 0);

    // 4. Successful atomic reload reorders tokens and adds newToken.
    tokenReloadMode = "ok_reorder";
    const okReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(okReload.status, 200);
    assert.equal(toolkitReloadCalls, 1);

    // limitedToken's rate limit stayed bound to its hashHex despite moving from index 1 -> 0.
    const limitedAfter = new Client({ name: "limited-after", version: "1.0.0" });
    await limitedAfter.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${limitedToken}` } },
    }) as unknown as Parameters<typeof limitedAfter.connect>[0]);
    const stillLimited = await limitedAfter.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal(stillLimited.isError, true);
    assert.match(String((stillLimited.content as Array<{ text?: string }>)[0]?.text), /Rate limit exceeded/);
    await limitedAfter.close();

    // ownerToken is unaffected and newToken works immediately.
    const addedClient = new Client({ name: "added-client", version: "1.0.0" });
    await addedClient.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${newToken}` } },
    }) as unknown as Parameters<typeof addedClient.connect>[0]);
    assert.equal((await addedClient.callTool({ name: "search_pool_status", arguments: {} })).isError, undefined);

    // 5. If onReloadTokens succeeds but onReload throws, activeTokens is NOT swapped (atomic rollback).
    tokenReloadMode = "ok_revoke_then_tk_fail";
    const rollbackReload = await fetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(rollbackReload.status, 500);
    const rbBody = await rollbackReload.json() as { error: string };
    assert.ok(!rbBody.error.includes(secretLeak));
    // newToken still works because rollback preserved previous activeTokens.
    assert.equal((await addedClient.callTool({ name: "search_pool_status", arguments: {} })).isError, undefined);
    await addedClient.close();
  } finally {
    clearKnownSecretsForTest();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await runtime.currentToolkit().close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("non-owner search_pool_status redacts last_error, key labels, warnings, and billingAccounts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-redact-status-"));
  const configPath = join(directory, "providers.json");
  const envBilling = "SEARCH_TOOLKIT_HTTP_STATUS_BILLING";
  const prevBilling = process.env[envBilling];
  process.env[envBilling] = "par-billing-key-secret";
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    extraUnknownFieldForWarning: true,
    providers: {
      parallel: {
        enabled: true,
        auto: ["search"],
        keys: [{ key: "par-k1-123456", tier: "paid", label: "private-ops-slot" }],
        billingAccounts: { corp: `env:${envBilling}` },
        integration: { kind: "rest", adapter: "parallel" },
      },
    },
  }));
  const ownerToken = "status-owner-token";
  const clientToken = "status-client-token";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  // Seed a recorded error on slot 0 and a billing_account reading in SQLite.
  const sel = toolkit.rotation.select("parallel", ["par-k1-123456"], true);
  toolkit.rotation.record(sel, { ok: false, latencyMs: 12, httpStatus: 500, error: "internal upstream trace" });
  toolkit.rotation.saveBillingAccount(
    "parallel",
    "corp",
    JSON.stringify({ provider: "parallel", slot: null, account: "corp", masked: "<account>", ok: true, remaining: 500 }),
    Date.now(),
  );

  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    tokens: [
      { hash: sha256(ownerToken), role: "owner" },
      { hash: sha256(clientToken), role: "client", tools: ["search_pool_status"] },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);

  const owner = new Client({ name: "owner-status", version: "1.0.0" });
  const guest = new Client({ name: "client-status", version: "1.0.0" });
  try {
    await owner.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${ownerToken}` } },
    }) as unknown as Parameters<typeof owner.connect>[0]);
    await guest.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${clientToken}` } },
    }) as unknown as Parameters<typeof guest.connect>[0]);

    const ownerRaw = await owner.callTool({ name: "search_pool_status", arguments: { verbose: true } });
    const ownerJson = JSON.parse(String((ownerRaw.content as Array<{ text?: string }>)[0]?.text ?? "{}")) as {
      warnings: string[];
      providers: Array<{
        billingAccounts?: Array<{ account?: string }>;
        rotation: { keys: Array<{ label?: string; status: { last_error?: string } }> };
      }>;
    };
    assert.ok(ownerJson.warnings.length > 0, "owner sees startup warnings");
    assert.equal(ownerJson.providers[0]?.rotation.keys[0]?.label, "private-ops-slot");
    assert.equal(ownerJson.providers[0]?.rotation.keys[0]?.status.last_error, "internal upstream trace");
    assert.equal(ownerJson.providers[0]?.billingAccounts?.[0]?.account, "corp");

    const clientRaw = await guest.callTool({ name: "search_pool_status", arguments: { verbose: true } });
    const clientJson = JSON.parse(String((clientRaw.content as Array<{ text?: string }>)[0]?.text ?? "{}")) as {
      warnings: string[];
      providers: Array<{
        billingAccounts?: unknown;
        rotation: { keys: Array<{ label?: string; status: { last_error?: string } }> };
      }>;
    };
    assert.deepEqual(clientJson.warnings, [], "non-owner warnings must be empty");
    assert.equal(clientJson.providers[0]?.rotation.keys[0]?.label, undefined);
    assert.equal(clientJson.providers[0]?.rotation.keys[0]?.status.last_error, undefined);
    assert.equal(clientJson.providers[0]?.billingAccounts, undefined);
  } finally {
    await Promise.all([owner.close(), guest.close()]);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    if (prevBilling === undefined) delete process.env[envBilling];
    else process.env[envBilling] = prevBilling;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stateless HTTP aborts a pre-closed response without retaining it for shutdown", { timeout: 5_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-preclosed-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({ version: 2, statePath: join(directory, "state.db"), providers: {} }));
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const token = "preclosed-http-token";
  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    tokens: [{ hash: sha256(token), role: "owner" }],
  });
  const entered = deferred<boolean>();
  const finish = deferred();
  const closeTransport = t.mock.method(StreamableHTTPServerTransport.prototype, "close");
  const abort = t.mock.method(AbortController.prototype, "abort");
  t.mock.method(StreamableHTTPServerTransport.prototype, "handleRequest", async (_request: IncomingMessage, response: ServerResponse) => {
    entered.resolve(response.closed && !response.writableEnded);
    await finish.promise;
  });
  const listener = createServer((request, response) => {
    // Dispatch into the app only after the real socket close event has already fired.
    response.once("close", () => runtime.app(request, response));
    response.destroy();
  }).listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const { port } = listener.address() as AddressInfo;
    const disconnected = assert.rejects(fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }));
    const [preClosed] = await Promise.all([entered.promise, disconnected]);
    assert.equal(preClosed, true);
    assert.ok(abort.mock.calls.some(({ arguments: [reason] }) => reason === "HTTP client disconnected"));
    await runtime.close();
    assert.equal(closeTransport.mock.callCount(), 0, "shutdown must not find the detached transport");
  } finally {
    finish.resolve();
    await runtime.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Stateful reload + shutdown closes retired sessions and toolkits idempotently, and stateless aborts clean up without throwing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-drain-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const token = "drain-owner-token";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();
  let closeCalls = 0;
  const origClose = toolkit.close.bind(toolkit);
  toolkit.close = async () => {
    closeCalls += 1;
    return origClose();
  };

  const runtime = createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: sha256(token), role: "owner" }],
    onReload: async () => {
      const next = new SearchToolkit(configPath, { cache: false });
      await next.initialize();
      return next;
    },
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const originalFetch = globalThis.fetch;
  const entered = deferred();
  const release = deferred();
  const upstreamAborted = deferred();
  const client = new Client({ name: "drain-shutdown-client", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }) as unknown as Parameters<typeof client.connect>[0]);

    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      init?.signal?.addEventListener("abort", () => upstreamAborted.resolve(), { once: true });
      entered.resolve();
      await release.promise;
      return Response.json({ web: { results: [{ url: "https://ex.com", title: "Ex", description: "ok" }] } });
    };

    const inflight = client.callTool({ name: "search_auto", arguments: { query: "shutdown drain" } });
    inflight.catch(() => undefined);
    await entered.promise;

    // Reload retires old toolkit & session while call is in-flight; runtime.close() then force-closes both cleanly.
    const reloadResp = await originalFetch(`${baseUrl}/admin/reload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(reloadResp.status, 200);
    await runtime.close();
    assert.equal(closeCalls, 1, "retired toolkit closed on shutdown");

    const deadline = AbortSignal.timeout(500);
    const notSettled = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(new Error("HTTP call did not settle within 500 ms of shutdown")), { once: true });
    });
    await assert.rejects(Promise.race([inflight, notSettled]), /Server is shutting down/);
    await Promise.race([upstreamAborted.promise, notSettled]);
    release.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closeCalls, 1, "completing in-flight call after shutdown must not double-close retired toolkit");
  } finally {
    release.resolve();
    globalThis.fetch = originalFetch;
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await runtime.currentToolkit().close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a disconnected HTTP POST aborts its upstream call in both transport modes", async () => {
  for (const stateless of [false, true]) {
    const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-disconnect-"));
    const configPath = join(directory, "providers.json");
    writeFileSync(configPath, JSON.stringify({
      version: 2,
      statePath: join(directory, "state.db"),
      providers: {
        brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
      },
    }));
    const toolkit = new SearchToolkit(configPath, { cache: false });
    await toolkit.initialize();
    const token = "disconnect-client-token";
    const runtime = createSearchToolkitHttpApp(toolkit, { stateless, tokens: [{ hash: sha256(token), role: "client" }] });
    const listener = runtime.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: "disconnect-client", version: "1.0.0" });
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" };
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    const originalFetch = globalThis.fetch;
    const disconnect = new AbortController();
    const aborted = deferred();
    const release = deferred();
    try {
      await client.connect(transport);
      globalThis.fetch = async (input, init) => {
        if (String(input).startsWith(url.origin)) return originalFetch(input, init);
        init?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        await release.promise;
        return Response.json({ web: { results: [] } });
      };
      const pending = await originalFetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          ...(transport.sessionId ? { "MCP-Session-Id": transport.sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/call", params: {
          name: "search_auto", arguments: { query: "cancel the upstream fetch" },
        } }),
        signal: disconnect.signal,
      });
      assert.equal(pending.status, 200);
      disconnect.abort();
      const deadline = AbortSignal.timeout(1_000);
      await Promise.race([aborted.promise, new Promise<never>((_, reject) => {
        deadline.addEventListener("abort", () => reject(new Error(`Upstream was not aborted (stateless=${stateless})`)), { once: true });
      })]);
      assert.ok((await client.listTools()).tools.some((tool) => tool.name === "search_auto"));
    } finally {
      disconnect.abort();
      release.resolve();
      globalThis.fetch = originalFetch;
      await client.close().catch(() => undefined);
      await runtime.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await toolkit.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("valid Bearer tokens are immune to IP auth-failure 429 DoS from attackers sharing the same IP", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-429-dos-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const validToken = "legit-user-behind-nat-token";
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    authFailuresPerMinute: 2,
    tokens: [{ hash: sha256(validToken), role: "client", tools: ["search_pool_status"] }],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  try {
    // Attacker on 127.0.0.1 exhausts the auth-failure bucket.
    for (let i = 0; i < 2; i += 1) {
      const fail = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer attacker-guess", "Content-Type": "application/json" },
        body: initPayload(i + 1),
      });
      assert.equal(fail.status, 401);
    }
    const attackerBlocked = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer attacker-guess-3", "Content-Type": "application/json" },
      body: initPayload(3),
    });
    assert.equal(attackerBlocked.status, 429);

    // Legitimate caller from the EXACT same IP with a valid Bearer token MUST still succeed.
    const legitOk = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(4),
    });
    assert.equal(legitOk.status, 200);
    await legitOk.body?.cancel();

    // Missing/invalid credentials from the same IP remain 429-blocked.
    const missingAuth = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: initPayload(5),
    });
    assert.equal(missingAuth.status, 429);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("token policy parsing rejects unknown keys, strips UTF-8 BOM, and fails closed to client role when restrictions omit role", async () => {
  const hash = "b".repeat(64);
  // Reject unknown keys (e.g. typoed allowedToolArgs or rateLimit) to prevent silent fail-open.
  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash, allowedToolArgs: { "grok_*": { depth: ["fast"] } } }])),
    /unknown field "allowedToolArgs"/,
  );
  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash, rateLimit: 10 }])),
    /unknown field "rateLimit"/,
  );
  assert.throws(
    () => parseHttpTokenPolicies(JSON.stringify([{ hash, allowedArgumentValues: { "__proto__.polluted": ["yes"] } }])),
    /allowedArgumentValues/,
  );

  // Strip UTF-8 BOM and accept maxConcurrentCalls + httpRequestsPerMinute.
  const bomParsed = parseHttpTokenPolicies(`\uFEFF${JSON.stringify([{
    hash,
    role: "client",
    maxConcurrentCalls: 4,
    httpRequestsPerMinute: 60,
    allowedArgumentValues: { "contents.livecrawl": ["never", "fallback"] },
  }])}`);
  assert.equal(bomParsed[0]?.maxConcurrentCalls, 4);
  assert.equal(bomParsed[0]?.httpRequestsPerMinute, 60);

  // Omitting `role` with profile, routingPreset, maxConcurrentCalls, or httpRequestsPerMinute MUST fail closed as client.
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-failclosed-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const profileOnlyToken = "profile-only-no-role";
  const presetOnlyToken = "preset-only-no-role";
  const concOnlyToken = "conc-only-no-role";
  const httpRpmOnlyToken = "httprpm-only-no-role";
  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    onReload: async () => toolkit,
    tokens: [
      { hash: sha256(profileOnlyToken), profile: "lean" },
      { hash: sha256(presetOnlyToken), routingPreset: "economy" },
      { hash: sha256(concOnlyToken), maxConcurrentCalls: 4 },
      { hash: sha256(httpRpmOnlyToken), httpRequestsPerMinute: 50 },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  try {
    for (const token of [profileOnlyToken, presetOnlyToken, concOnlyToken, httpRpmOnlyToken]) {
      const reloadRes = await fetch(`${baseUrl}/admin/reload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(reloadRes.status, 403, `${token} must fail closed to client role on /admin/reload`);
      const metricsRes = await fetch(`${baseUrl}/metrics`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(metricsRes.status, 403, `${token} must fail closed to client role on /metrics`);
    }
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("arg-guard enforces Object.hasOwn, rejects scalar array/object coercion, validates arrays per element, supports nested dot paths, and trims strings", () => {
  const scalarSchema = {
    type: "object",
    properties: {
      depth: { type: "string" },
      formats: { type: "array", items: { type: "string" } },
      contents: {
        type: "object",
        properties: {
          livecrawl: { type: "string" },
        },
      },
    },
  };

  // Prototype-chain properties are ignored via Object.hasOwn.
  const inherited = Object.create({ depth: "max", toString: () => "fast" }) as Record<string, unknown>;
  assert.doesNotThrow(() => enforceArgumentValues(
    "grok_x_search",
    inherited,
    new Map([["depth", new Set(["fast"])], ["toString", new Set(["never"])]]),
    { schema: scalarSchema },
  ));

  // Reject single-element array ["fast"] coercion bypass on scalar field (with and without schema).
  assert.throws(
    () => enforceArgumentValues("grok_x_search", { depth: ["fast"] }, new Map([["depth", new Set(["fast"])]]), { schema: scalarSchema }),
    /depth=\[array\] is not allowed/,
  );
  assert.throws(
    () => enforceArgumentValues("grok_x_search", { depth: ["fast"] }, new Map([["depth", new Set(["fast"])]])),
    /depth=\[array\] is not allowed/,
  );

  // Reject plain object with forged toString() coercion bypass.
  assert.throws(
    () => enforceArgumentValues("grok_x_search", { depth: { toString: () => "fast" } }, new Map([["depth", new Set(["fast"])]]), { schema: scalarSchema }),
    /depth=\[object\] is not allowed/,
  );

  // Trims strings before comparison.
  assert.doesNotThrow(() => enforceArgumentValues(
    "grok_x_search",
    { depth: "  fast  " },
    new Map([["depth", new Set(["fast"])]]),
    { schema: scalarSchema },
  ));
  assert.throws(
    () => enforceArgumentValues("grok_x_search", { depth: " max " }, new Map([["depth", new Set(["fast"])]]), { schema: scalarSchema }),
    /depth=max is not allowed/,
  );

  // Array parameter validates every element strictly.
  const formatsRule = new Map([["formats", new Set(["markdown", "links"])]]);
  assert.doesNotThrow(() => enforceArgumentValues("firecrawl_scrape", { formats: ["markdown", " links "] }, formatsRule, { schema: scalarSchema }));
  assert.throws(
    () => enforceArgumentValues("firecrawl_scrape", { formats: ["markdown", "rawHtml"] }, formatsRule, { schema: scalarSchema }),
    /formats\[1\]=rawHtml is not allowed/,
  );
  assert.throws(
    () => enforceArgumentValues("firecrawl_scrape", { formats: [{ toString: () => "markdown" }] }, formatsRule, { schema: scalarSchema }),
    /formats\[0\]=\[object\] is not allowed/,
  );

  // Nested dot-separated paths (e.g. "contents.livecrawl") work with trimming and reject disallowed values.
  const nestedRule = new Map([["contents.livecrawl", new Set(["never", "fallback"])]]);
  assert.doesNotThrow(() => enforceArgumentValues("exa_search", { contents: { livecrawl: " fallback " } }, nestedRule, { schema: scalarSchema }));
  assert.throws(
    () => enforceArgumentValues("exa_search", { contents: { livecrawl: "always" } }, nestedRule, { schema: scalarSchema }),
    /contents\.livecrawl=always is not allowed/,
  );
  assert.throws(
    () => enforceArgumentValues("exa_search", { contents: { livecrawl: ["never"] } }, nestedRule, { schema: scalarSchema }),
    /contents\.livecrawl=\[array\] is not allowed/,
  );
});

test("Retry-After includes next-window decay when the current window reaches its limit", () => {
  const limiter = new TwoWindowRateLimiter<string>(60_000);
  const start = 120_000;
  assert.equal(limiter.check("one", 1, true, start), undefined);
  assert.equal(limiter.check("one", 1, false, start), 120);
  assert.equal(limiter.check("one", 1, false, start + 60_000), 60);
  assert.equal(limiter.check("one", 1, false, start + 119_999), 1);
  assert.equal(limiter.check("one", 1, false, start + 120_000), undefined);
  for (let i = 0; i < 4; i++) limiter.record("four", start);
  assert.equal(limiter.check("four", 4, false, start + 30_000), 45);
  assert.equal(limiter.check("four", 4, false, start + 75_000), undefined);
});

test("TwoWindowRateLimiter protects high-score ban buckets under spray eviction and ConcurrencyBulkhead releases once", () => {
  const limiter = new TwoWindowRateLimiter<string>(60_000, 4);
  const t0 = 120_000;
  // Build a high-score attacker bucket.
  for (let i = 0; i < 10; i += 1) limiter.record("attacker-ip", t0);
  // Spray 10 distinct 1-hit IPs to force LRU evictions beyond maxKeys=4.
  for (let i = 0; i < 10; i += 1) limiter.record(`spray-${i}`, t0 + i);
  assert.equal(limiter.size, 4);
  // High-score attacker bucket was retained and remains rate-limited.
  assert.ok(limiter.check("attacker-ip", 5, false, t0 + 100) !== undefined);
  // After 2 windows, prune clears expired entries.
  assert.equal(limiter.prune(t0 + 180_000), 4);
  assert.equal(limiter.size, 0);

  // ConcurrencyBulkhead enforces per-token & global caps with idempotent release.
  const bulkhead = new ConcurrencyBulkhead(3);
  const p1 = bulkhead.tryAcquire("tokA", 2);
  const p2 = bulkhead.tryAcquire("tokA", 2);
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  const p3 = bulkhead.tryAcquire("tokA", 2);
  assert.equal(p3.ok, false);
  if (!p3.ok) assert.equal(p3.scope, "token");

  const p4 = bulkhead.tryAcquire("tokB", 2);
  assert.equal(p4.ok, true);
  const p5 = bulkhead.tryAcquire("tokB", 2);
  assert.equal(p5.ok, false);
  if (!p5.ok) assert.equal(p5.scope, "global");

  // Double-releasing p1 only decrements once.
  if (p1.ok) {
    p1.release();
    p1.release();
  }
  assert.equal(bulkhead.activeForToken("tokA"), 1);
  assert.equal(bulkhead.activeGlobal, 2);
  if (p2.ok) p2.release();
  if (p4.ok) p4.release();
  assert.equal(bulkhead.activeGlobal, 0);
  assert.equal(bulkhead.trackedTokens, 0);

  // ConcurrencyBulkhead reserves global headroom for owner requests when maxGlobal >= 4.
  const reserved = new ConcurrencyBulkhead(4);
  const c1 = reserved.tryAcquire("clientA", 4, false);
  const c2 = reserved.tryAcquire("clientA", 4, false);
  const c3 = reserved.tryAcquire("clientA", 4, false);
  const c4 = reserved.tryAcquire("clientB", 4, false);
  assert.equal(c1.ok && c2.ok && c3.ok, true);
  assert.equal(c4.ok, false, "non-owner must leave owner headroom");
  const ownerSlot = reserved.tryAcquire("owner", 4, true);
  assert.equal(ownerSlot.ok, true, "owner can claim reserved headroom");
  if (c1.ok) c1.release();
  if (c2.ok) c2.release();
  if (c3.ok) c3.release();
  if (ownerSlot.ok) ownerSlot.release();
});

test("HTTP enforces stateless httpRequestsPerMinute and per-token/global maxConcurrentCalls in both stateless and stateful modes", async () => {
  for (const stateless of [true, false]) {
    const directory = mkdtempSync(join(tmpdir(), `search-toolkit-http-bulkhead-${stateless ? "sl" : "sf"}-`));
    const configPath = join(directory, "providers.json");
    writeFileSync(configPath, JSON.stringify({
      version: 2,
      statePath: join(directory, "state.db"),
      providers: {
        brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
      },
    }));
    const tokenA = "bulkhead-token-a";
    const tokenB = "bulkhead-token-b";
    const floodToken = "stateless-flood-token";
    const toolkit = new SearchToolkit(configPath, { cache: false });
    await toolkit.initialize();
    const runtime = createSearchToolkitHttpApp(toolkit, {
      stateless,
      maxGlobalConcurrentCalls: 2,
      tokens: [
        { hash: sha256(tokenA), role: "client", maxConcurrentCalls: 1 },
        { hash: sha256(tokenB), role: "client", maxConcurrentCalls: 2 },
        { hash: sha256(floodToken), role: "client", httpRequestsPerMinute: 2 },
      ],
    });
    const listener = runtime.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const url = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);

    const originalFetch = globalThis.fetch;
    const call1Entered = deferred();
    const call2Entered = deferred();
    const releaseAll = deferred();
    let upstreamCount = 0;

    const clientA = new Client({ name: "bulkhead-a", version: "1.0.0" });
    const clientB = new Client({ name: "bulkhead-b", version: "1.0.0" });
    try {
      if (stateless) {
        // Cheap entrance httpRequestsPerMinute caps DELETE / initialize flood before transport setup.
        const r1 = await originalFetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${floodToken}` } });
        const r2 = await originalFetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${floodToken}` } });
        const r3 = await originalFetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${floodToken}` } });
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal(r3.status, 429);
        assert.ok(Number(r3.headers.get("retry-after")) >= 1);
      }

      await clientA.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${tokenA}` } },
      }) as unknown as Parameters<typeof clientA.connect>[0]);
      await clientB.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${tokenB}` } },
      }) as unknown as Parameters<typeof clientB.connect>[0]);

      globalThis.fetch = async (input, init) => {
        if (String(input).startsWith(url.origin)) return originalFetch(input, init);
        const n = ++upstreamCount;
        if (n === 1) call1Entered.resolve();
        if (n === 2) call2Entered.resolve();
        await releaseAll.promise;
        return Response.json({
          web: { results: [{ url: `https://example.com/${n}`, title: `Hit ${n}`, description: "Body" }] },
        });
      };

      const inFlightA = clientA.callTool({ name: "search_auto", arguments: { query: "first a" } });
      await call1Entered.promise;

      // Second concurrent call on tokenA hits tokenA's maxConcurrentCalls=1.
      const rejectedA = await clientA.callTool({ name: "search_auto", arguments: { query: "second a" } });
      assert.equal(rejectedA.isError, true);
      assert.match(String((rejectedA.content as Array<{ text?: string }>)[0]?.text), /Concurrency limit exceeded for this token/);

      // tokenB acquires the 2nd global slot; a 3rd concurrent call hits maxGlobalConcurrentCalls=2.
      const inFlightB = clientB.callTool({ name: "search_auto", arguments: { query: "first b" } });
      await call2Entered.promise;
      const rejectedGlobal = await clientB.callTool({ name: "search_auto", arguments: { query: "second b" } });
      assert.equal(rejectedGlobal.isError, true);
      assert.match(String((rejectedGlobal.content as Array<{ text?: string }>)[0]?.text), /Server concurrency limit exceeded/);

      // Release in-flight calls -> permits are released and subsequent calls succeed.
      releaseAll.resolve();
      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      assert.equal(resA.isError, undefined);
      assert.equal(resB.isError, undefined);
      const afterRelease = await clientA.callTool({ name: "search_pool_status", arguments: {} });
      assert.equal(afterRelease.isError, undefined);
    } finally {
      releaseAll.resolve();
      globalThis.fetch = originalFetch;
      await Promise.allSettled([clientA.close(), clientB.close()]);
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await runtime.close();
      await toolkit.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("stateful batches complete each ID once when another ID is cancelled or times out", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-http-batch-cancel-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({
    version: 2, statePath: join(dir, "state.db"),
    providers: { brave: { enabled: true, auto: ["search"], keys: ["demo"], integration: { kind: "rest", adapter: "brave" } } },
  }));
  const toolkit = new SearchToolkit(path, { cache: false });
  await toolkit.initialize();
  const token = "batch-cancel-test";
  const runtime = createSearchToolkitHttpApp(toolkit, { requestTimeoutMs: 1_500, tokens: [{ hash: sha256(token), role: "owner" }] });
  const listener = runtime.app.listen(0, "127.0.0.1");
  const original = globalThis.fetch;
  const release = deferred();
  const started = deferred();
  const aborted = deferred();
  t.after(async () => {
    release.resolve();
    globalThis.fetch = original;
    await runtime.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await toolkit.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  const headers = new Headers({ Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
  const post = (body: string) => original(base, { method: "POST", headers, body });
  const init = await post(initPayload());
  headers.set("MCP-Session-Id", init.headers.get("mcp-session-id")!);
  await init.text();
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    if (++calls === 2) started.resolve();
    if (String(url).includes("survive")) {
      await release.promise;
      assert.equal(options?.signal?.aborted, false);
      return Response.json({ web: { results: [{ url: "https://example.org/", title: "Survived", description: "content" }] } });
    }
    return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => {
      aborted.resolve();
      reject(options.signal?.reason);
    }, { once: true }));
  };
  const search = (id: number | string, query: string) => ({
    jsonrpc: "2.0", id, method: "tools/call", params: { name: "search_auto", arguments: { query } },
  });
  const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list" });
  const responses = async (messages: object[]) => {
    const stream = await (await post(JSON.stringify(messages))).text();
    return stream.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) =>
      JSON.parse(line.slice(5)) as { id: string | number; result?: unknown; error?: { message: string } });
  };
  const batch = responses([list(1), search("cancel", "cancel"), search(3, "survive")]);
  await started.promise;
  for (const requestId of ["cancel", "cancel", 1]) {
    const cancelled = await post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }));
    assert.equal(cancelled.status, 202);
  }
  await aborted.promise;
  release.resolve();
  const replies = await batch;
  assert.equal(replies.length, 3);
  assert.ok(replies.find((reply) => reply.id === 1)?.result);
  assert.match(replies.find((reply) => reply.id === "cancel")?.error?.message ?? "", /cancelled/);
  assert.match(JSON.stringify(replies.find((reply) => reply.id === 3)?.result), /Survived/);
  const timedOut = await responses([list(4), search(5, "timeout")]);
  assert.equal(timedOut.length, 2);
  assert.ok(timedOut.find((reply) => reply.id === 4)?.result);
  assert.match(timedOut.find((reply) => reply.id === 5)?.error?.message ?? "", /timed out/);
});

test("stateful notifications/cancelled closes the SSE stream cleanly, active maxSessions returns 429, and owner quota is reserved", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-stateful-fixes-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const ownerToken = "stateful-owner-reserved";
  const clientToken = "stateful-client-cancel";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    maxTotalSessions: 2, // 1 reserved for owner, 1 for clients
    tokens: [
      { hash: sha256(ownerToken), role: "owner" },
      { hash: sha256(clientToken), role: "client", maxSessions: 1 },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const originalFetch = globalThis.fetch;
  const callEntered = deferred();
  const callAborted = deferred();
  const releaseCall = deferred();

  try {
    // 1. Initialize client session.
    const initResp = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(1),
    });
    assert.equal(initResp.status, 200);
    const sessionId = initResp.headers.get("mcp-session-id")!;
    assert.ok(sessionId);
    await initResp.text();

    // 2. Owner can still open a session even when client filled its clientGlobalCap (1 of 2 total).
    const ownerInit = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(2),
    });
    assert.equal(ownerInit.status, 200);
    await ownerInit.text();

    // 3. Start an in-flight tool call on client's session; while inFlight > 0, opening another client session returns 429.
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      init?.signal?.addEventListener("abort", () => callAborted.resolve(), { once: true });
      callEntered.resolve();
      await releaseCall.promise;
      return Response.json({ web: { results: [] } });
    };

    const callPromise = originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "search_auto", arguments: { query: "hang until cancelled" } },
      }),
    }).then((res) => res.text());

    await callEntered.promise;

    const busyCap = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(3),
    });
    assert.equal(busyCap.status, 429, "active in-flight session cannot be evicted and returns 429");

    // 4. Send MCP notifications/cancelled for id 77 -> upstream aborts AND the SSE POST stream closes promptly!
    const cancelResp = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Session-Id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 77, reason: "user cancelled" },
      }),
    });
    assert.equal(cancelResp.status, 202);

    await Promise.race([
      Promise.all([callAborted.promise, callPromise]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Cancelled SSE POST stream hung")), 2_000)),
    ]);

    // After cancellation completes, inFlight is back to 0 so /metrics shows 0 activeRequests.
    await new Promise((r) => setTimeout(r, 30));
    const metricsJson = await originalFetch(`${baseUrl}/metrics`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { activeRequests: number; inFlightToolCalls: number };
    assert.equal(metricsJson.activeRequests, 0);
    assert.equal(metricsJson.inFlightToolCalls, 0);
  } finally {
    releaseCall.resolve();
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two-phase graceful shutdown drains active requests within grace period, marks /readyz 503, exposes owner /metrics, validates Host/Origins, and emits redacted JSON logs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-obs-"));
  const configPath = join(directory, "providers.json");
  const secretValue = "sk-log-redaction-secret-9876543210";
  registerKnownSecrets([secretValue]);
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const ownerToken = "obs-owner-token";
  const clientToken = "obs-client-token";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();

  // Startup validation rejects malformed allowedOrigins and unsafe trustProxy=true.
  assert.throws(() => createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: sha256(ownerToken), role: "owner" }],
    allowedOrigins: ["https://allowed.example/with-path"],
  }), /Invalid allowedOrigin/);
  assert.throws(() => createSearchToolkitHttpApp(toolkit, {
    tokens: [{ hash: sha256(ownerToken), role: "owner" }],
    trustProxy: true,
  }), /unsafe/);

  const logs: string[] = [];
  const runtime = createSearchToolkitHttpApp(toolkit, {
    stateless: true,
    shutdownGraceMs: 2_000,
    logLevel: "info",
    logSink: (line) => logs.push(line),
    tokens: [
      { hash: sha256(ownerToken), role: "owner" },
      { hash: sha256(clientToken), role: "client", tools: ["search_auto"] },
    ],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const port = (listener.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const originalFetch = globalThis.fetch;
  const callEntered = deferred();
  const releaseCall = deferred();

  try {
    // Strict Host validation rejects malformed hosts without echoing untrusted input.
    const { request: httpRequest } = await import("node:http");
    const rawHost = (hostHeader: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/healthz", method: "GET", headers: { Host: hostHeader } }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => { body += c.toString("utf8"); });
        res.once("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.once("error", reject);
      req.end();
    });
    for (const badHost of ["user@127.0.0.1", "127.0.0.1/evil", "127.0.0.1?x=1", "127.0.0.1:99999", "evil.attacker.test"]) {
      const res = await rawHost(badHost);
      assert.equal(res.status, 403, `Host=${badHost} must be 403`);
      assert.match(res.body, /"Invalid Host header"/);
      assert.equal(res.body.includes(badHost), false, `Host error must never echo ${badHost}`);
    }

    // X-Request-Id forwarding & sanitization + Cache-Control: no-store on /healthz & /readyz.
    const readyRes = await originalFetch(`${baseUrl}/readyz`, {
      headers: { "X-Request-Id": "req-custom-123" },
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.headers.get("cache-control"), "no-store");
    assert.equal(readyRes.headers.get("x-request-id"), "req-custom-123");

    const sanitizedReqId = await originalFetch(`${baseUrl}/healthz`, {
      headers: { "X-Request-Id": "bad id with spaces\t!" },
    });
    assert.equal(sanitizedReqId.status, 200);
    assert.equal(sanitizedReqId.headers.get("cache-control"), "no-store");
    assert.notEqual(sanitizedReqId.headers.get("x-request-id"), "bad id with spaces\t!");
    assert.match(sanitizedReqId.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/i);

    // Owner-only /metrics supports JSON and Prometheus text format.
    assert.equal((await originalFetch(`${baseUrl}/metrics`)).status, 401);
    assert.equal((await originalFetch(`${baseUrl}/metrics`, { headers: { Authorization: `Bearer ${clientToken}` } })).status, 403);
    const promText = await originalFetch(`${baseUrl}/metrics?format=prometheus`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => {
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /text\/plain/);
      return r.text();
    });
    assert.match(promText, /search_toolkit_http_requests_total/);
    assert.match(promText, /search_toolkit_http_reload_epoch/);

    // Two-phase graceful shutdown: start an in-flight call, invoke close(), verify /readyz=503 & new /mcp=503+Retry-After:5,
    // then let the in-flight call complete cleanly within the grace period!
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      callEntered.resolve();
      await releaseCall.promise;
      return Response.json({
        web: { results: [{ url: "https://grace.example/ok", title: "Graceful Finish", description: "Finished during drain" }] },
      });
    };

    const inflightPromise = originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 88,
        method: "tools/call",
        params: { name: "search_auto", arguments: { query: "drain gracefully" } },
      }),
    }).then((r) => r.text());

    await callEntered.promise;
    const closingPromise = runtime.close();

    // Immediately during drain: /readyz -> 503 draining; new /mcp -> 503 + Retry-After: 5.
    const drainingReady = await originalFetch(`${baseUrl}/readyz`);
    assert.equal(drainingReady.status, 503);
    assert.deepEqual(await drainingReady.json(), { ok: false, ready: false, reason: "draining" });

    const rejectedDuringDrain = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(89),
    });
    assert.equal(rejectedDuringDrain.status, 503);
    assert.equal(rejectedDuringDrain.headers.get("retry-after"), "5");

    // Release the in-flight call -> it succeeds cleanly AND close() finishes promptly without waiting full 2s.
    releaseCall.resolve();
    const [inflightBody] = await Promise.all([inflightPromise, closingPromise]);
    assert.match(inflightBody, /Graceful Finish/);

    // Verify structured logs are valid single-line JSON and never leak secrets.
    assert.ok(logs.length > 0);
    for (const line of logs) {
      const parsed = JSON.parse(line) as { ts: string; level: string; event: string };
      assert.equal(typeof parsed.ts, "string");
      assert.equal(typeof parsed.event, "string");
      assert.equal(line.includes(secretValue), false);
    }
  } finally {
    releaseCall.resolve();
    globalThis.fetch = originalFetch;
    clearKnownSecretsForTest();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stateful POST hard deadline closes hung requests and aborted initialize leaves no orphan sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-http-deadline-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  }));
  const ownerToken = "deadline-owner-token";
  const toolkit = new SearchToolkit(configPath, { cache: false });
  await toolkit.initialize();
  const runtime = createSearchToolkitHttpApp(toolkit, {
    requestTimeoutMs: 180,
    tokens: [{ hash: sha256(ownerToken), role: "owner" }],
  });
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const originalFetch = globalThis.fetch;
  const release = deferred();

  try {
    const initResp = await originalFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: initPayload(1),
    });
    assert.equal(initResp.status, 200);
    const sessionId = initResp.headers.get("mcp-session-id")!;
    await initResp.text();

    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(baseUrl)) return originalFetch(input, init);
      await release.promise;
      return Response.json({ web: { results: [] } });
    };

    // Hung POST terminates at requestTimeoutMs (~180ms) with a timeout error and returns activeRequests to 0.
    const timedOutText = await Promise.race([
      originalFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 91,
          method: "tools/call",
          params: { name: "search_auto", arguments: { query: "hang forever" } },
        }),
      }).then((r) => r.text()),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("POST hard deadline did not fire")), 2_000)),
    ]);
    assert.match(timedOutText, /Request timed out/);

    await new Promise((r) => setTimeout(r, 40));
    const metricsAfterTimeout = await originalFetch(`${baseUrl}/metrics`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { activeRequests: number; activeSessions: number };
    assert.equal(metricsAfterTimeout.activeRequests, 0);
    assert.equal(metricsAfterTimeout.activeSessions, 1);
  } finally {
    release.resolve();
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await runtime.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
