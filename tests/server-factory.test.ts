import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpError, InvalidRequestError, TargetPageError } from "../src/errors.js";
import { createProtocolServer } from "../src/server-factory.js";
import { SearchToolkit } from "../src/toolkit.js";
import type { ActionableErrorPayload } from "../src/types.js";

function nestedObject(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: 1 };
  for (let i = 1; i < depth; i += 1) {
    node = { child: node };
  }
  return node;
}

test("shared MCP server enforces tool input schemas", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-server-"));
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
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const server = createProtocolServer(toolkit);
  const client = new Client({ name: "search-toolkit-validation-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const arguments_ of [
      {},
      { query: "" },
      { query: "image", limit: "abc" },
      { query: "image", limit: 21 },
      { query: "image", bogusField: true },
    ]) {
      const result = await client.callTool({ name: "search_images", arguments: arguments_ });
      assert.equal(result.isError, true);
      const content = result.content as Array<{ type: string; text?: string }>;
      assert.match(String(content[0]?.text ?? ""), /Invalid arguments for search_images/);
    }
  } finally {
    await client.close();
    await server.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("results cross MCP as readable content only, because clients show structuredContent instead", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-server-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: { brave: { enabled: true, auto: ["search"], keys: ["test-key"], integration: { kind: "rest", adapter: "brave" } } },
  }));
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    web: { results: [{ url: "https://example.com/", title: "Example", description: "Readable excerpt" }] },
  }), { status: 200 });
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();
  const server = createProtocolServer(toolkit);
  const client = new Client({ name: "search-toolkit-content-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name: "search_auto", arguments: { query: "example" } });
    assert.equal(result.structuredContent, undefined);
    const content = result.content as Array<{ text?: string }>;
    assert.equal(String(content[0]?.text), "[route brave/brave_web_search]");
    assert.match(String(content[1]?.text), /1\. Example\n {3}https:\/\/example\.com\/\n {3}Readable excerpt/);
    const status = await client.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal((JSON.parse(String((status.content as Array<{ text?: string }>)[0]?.text)) as { version: number }).version, 2);
  } finally {
    globalThis.fetch = original;
    await client.close();
    await server.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only owners receive usage balances through direct tools, auto routes and cache hits", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-usage-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2, statePath: join(directory, "state.db"),
    providers: { keenable: { enabled: true, auto: ["search"], keys: ["demo"], integration: { kind: "rest", adapter: "keenable" } } },
  }));
  const usage = { balance: { amount: 42.75, currency: "USD" } };
  const original = globalThis.fetch;
  const toolkit = new SearchToolkit(configPath, { lifecycle: "oneshot" });
  t.after(async () => { globalThis.fetch = original; await toolkit.close(); rmSync(directory, { recursive: true, force: true }); });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ results: [{ url: "https://example.org/", title: "Guide", snippet: "excerpt" }], usage });
  };
  await toolkit.initialize();
  for (const isOwner of [false, true]) {
    const server = createProtocolServer(toolkit, { isOwner });
    const client = new Client({ name: "usage-test", version: "1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      for (const name of ["keenable_search", "search_auto", "search_auto"]) {
        const response = await client.callTool({ name, arguments: { query: "guide" } });
        assert.equal(response.isError, undefined);
        const meta = response._meta?.searchToolkit as Record<string, unknown>;
        assert.ok(meta.route);
        assert.equal(Object.hasOwn(meta, "usage"), isOwner);
        if (isOwner) assert.deepEqual(meta.usage, usage);
      }
    } finally {
      await client.close();
      await server.close();
    }
  }
  assert.equal(calls, 3);
});

test("buildInstructions adapts dynamically to visible and accessible tools", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-instr-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
      parallel: { enabled: true, auto: ["search"], keys: ["k2"], integration: { kind: "rest", adapter: "parallel" } },
      doubao: { enabled: true, auto: [], keys: ["k3"], integration: { kind: "rest", adapter: "doubao" } },
      grok: { enabled: true, auto: [], keys: ["k4"], integration: { kind: "rest", adapter: "grok" } },
    },
  }));
  const toolkit = new SearchToolkit(configPath);
  await toolkit.initialize();

  const connectWith = async (opts: Parameters<typeof createProtocolServer>[1]) => {
    const server = createProtocolServer(toolkit, opts);
    const client = new Client({ name: "instr-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      instructions: client.getInstructions() ?? "",
      capabilities: client.getServerCapabilities(),
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  };

  try {
    // Restricted client sees only search_auto: no hints about Brave/You/Parallel/Doubao/Grok/probe/writes.
    const restricted = await connectWith({ allowTool: (tool) => tool.name === "search_auto" });
    try {
      assert.match(restricted.instructions, /search_auto/);
      assert.doesNotMatch(restricted.instructions, /Brave LLM Context|You\.com|Parallel|Doubao|Grok|Rotation probes|create, update, delete/);
    } finally {
      await restricted.close();
    }

    // Full server with all 4 providers mentions their capabilities, manual warnings, and rotation probes.
    const full = await connectWith({ profile: "full" });
    try {
      assert.match(full.instructions, /Brave LLM Context/);
      assert.match(full.instructions, /Parallel suits semantic objectives/);
      assert.match(full.instructions, /Doubao is manual-only/);
      assert.match(full.instructions, /Grok/);
      assert.match(full.instructions, /Rotation probes consume quota/);
      assert.doesNotMatch(full.instructions, /You\.com/);
    } finally {
      await full.close();
    }

    // Lean profile mentions gateway (provider_tools + provider_call) and write/action warning.
    const lean = await connectWith({ profile: "lean" });
    try {
      assert.match(lean.instructions, /provider_tools \+ provider_call/);
      assert.match(lean.instructions, /create, update, delete/);
    } finally {
      await lean.close();
    }

    // Empty allowTool falls back to generic instructions.
    const empty = await connectWith({ allowTool: () => false });
    try {
      assert.match(empty.instructions, /Use the exposed Search Toolkit tools/);
    } finally {
      await empty.close();
    }
  } finally {
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("listChanged:false disables capability and omits onToolsChanged subscription; maxToolInputDepth, isOwner, hooks, and _meta stripping work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-opts-"));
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

  let subscribeCalls = 0;
  const origOnToolsChanged = toolkit.onToolsChanged.bind(toolkit);
  toolkit.onToolsChanged = (listener) => {
    subscribeCalls += 1;
    return origOnToolsChanged(listener);
  };

  let starts = 0;
  let ends = 0;
  const server = createProtocolServer(toolkit, {
    listChanged: false,
    isOwner: false,
    maxToolInputElements: 10_000,
    maxToolInputDepth: 5,
    onCallStart: () => { starts += 1; },
    onCallEnd: () => { ends += 1; },
  });
  const client = new Client({ name: "opts-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    assert.equal(subscribeCalls, 0, "listChanged:false must not subscribe to onToolsChanged");
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, false);

    // Custom maxToolInputDepth rejects overly deep objects before AJV.
    const tooDeep = await client.callTool({
      name: "search_auto",
      arguments: { query: "test", nested: nestedObject(6) },
    });
    assert.equal(tooDeep.isError, true);
    assert.match(String((tooDeep.content as Array<{ text?: string }>)[0]?.text), /maximum nesting depth of 5/);

    // isOwner:false blocks search_pool_status({ refreshQuota: true }) while allowing normal status.
    const deniedRefresh = await client.callTool({ name: "search_pool_status", arguments: { refreshQuota: true } });
    assert.equal(deniedRefresh.isError, true);
    assert.match(String((deniedRefresh.content as Array<{ text?: string }>)[0]?.text), /refreshQuota requires owner access/);

    const okStatus = await client.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal(okStatus.isError, undefined);

    // Unknown tool also balances onCallStart / onCallEnd.
    const unknown = await client.callTool({ name: "does_not_exist", arguments: {} });
    assert.equal(unknown.isError, true);
    assert.equal(starts, 4);
    assert.equal(ends, 4);

    // _meta boundary stripping removes upstream keys outside searchToolkit.
    const bindings = (toolkit as unknown as { bindings: Map<string, { call: (args: Record<string, unknown>) => Promise<unknown> }> }).bindings;
    const braveBinding = bindings.get("brave_web_search");
    assert.ok(braveBinding);
    const origCall = braveBinding.call;
    braveBinding.call = async () => ({
      content: [{ type: "text", text: "ok" }],
      _meta: { searchToolkit: { provider: "brave" }, upstreamSecretTrace: "drop-me" },
    });
    try {
      const stripped = await client.callTool({ name: "brave_web_search", arguments: { query: "meta test" } });
      assert.deepEqual(stripped._meta, { searchToolkit: { provider: "brave" } });
    } finally {
      braveBinding.call = origCall;
    }

    // Default maxToolInputDepth (64) rejects 65-deep input.
    const defaultServer = createProtocolServer(toolkit, { maxToolInputElements: 10_000 });
    const defaultClient = new Client({ name: "default-depth-test", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await defaultServer.connect(st2);
    await defaultClient.connect(ct2);
    try {
      assert.equal(subscribeCalls, 1, "default listChanged:true subscribes once");
      assert.equal(defaultClient.getServerCapabilities()?.tools?.listChanged, true);
      const deep65 = await defaultClient.callTool({
        name: "search_auto",
        arguments: { query: "test", nested: nestedObject(65) },
      });
      assert.equal(deep65.isError, true);
      assert.match(String((deep65.content as Array<{ text?: string }>)[0]?.text), /maximum nesting depth of 64/);
    } finally {
      await defaultClient.close();
      await defaultServer.close();
    }

    // Standalone maxToolInputDepth (without maxToolInputElements) still enforces nesting depth.
    const depthOnlyServer = createProtocolServer(toolkit, { maxToolInputDepth: 4 });
    const depthOnlyClient = new Client({ name: "depth-only-test", version: "1.0.0" });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    await depthOnlyServer.connect(st3);
    await depthOnlyClient.connect(ct3);
    try {
      const deep5 = await depthOnlyClient.callTool({
        name: "search_auto",
        arguments: { query: "test", nested: nestedObject(5) },
      });
      assert.equal(deep5.isError, true);
      assert.match(String((deep5.content as Array<{ text?: string }>)[0]?.text), /maximum nesting depth of 4/);
    } finally {
      await depthOnlyClient.close();
      await depthOnlyServer.close();
    }
  } finally {
    await client.close();
    await server.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("createProtocolServer propagates MCP request cancellation extra.signal into toolkit.callTool", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-signal-"));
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

  let capturedSignal: AbortSignal | undefined;
  let signalAborted!: () => void;
  const signalAbortedPromise = new Promise<void>((resolve) => { signalAborted = resolve; });
  let callEntered!: () => void;
  const callEnteredPromise = new Promise<void>((resolve) => { callEntered = resolve; });

  const origCallTool = toolkit.callTool.bind(toolkit);
  toolkit.callTool = async (name, args, options) => {
    capturedSignal = options?.signal;
    callEntered();
    return new Promise((_resolve, reject) => {
      if (options?.signal?.aborted) {
        signalAborted();
        reject(new Error("aborted"));
        return;
      }
      options?.signal?.addEventListener("abort", () => {
        signalAborted();
        reject(new Error("aborted"));
      }, { once: true });
    });
  };

  const server = createProtocolServer(toolkit);
  const client = new Client({ name: "signal-prop-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const controller = new AbortController();
    const pending = client.callTool(
      { name: "search_auto", arguments: { query: "cancel me" } },
      undefined,
      { signal: controller.signal },
    );
    await callEnteredPromise;
    assert.ok(capturedSignal instanceof AbortSignal, "server-factory must pass extra.signal to toolkit.callTool");
    assert.equal(capturedSignal.aborted, false);

    controller.abort();
    await Promise.race([
      signalAbortedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("extra.signal did not abort")), 2_000)),
    ]);
    assert.equal(capturedSignal.aborted, true);
    await assert.rejects(pending);
  } finally {
    toolkit.callTool = origCallTool;
    await client.close();
    await server.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("createProtocolServer attaches _meta.searchToolkit.error, forwards principalScope/policyDigest, chains server.onclose, and caches allowTool instructions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-sf-wave1b-"));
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

  let listToolsCalls = 0;
  const origListTools = toolkit.listTools.bind(toolkit);
  toolkit.listTools = (profile) => {
    listToolsCalls += 1;
    return origListTools(profile);
  };

  let capturedPrincipal: string | undefined;
  let capturedPolicyDigest: string | undefined;
  let nextError: Error | undefined;
  const origCallTool = toolkit.callTool.bind(toolkit);
  toolkit.callTool = async (name, args, options) => {
    capturedPrincipal = options?.principalScope;
    capturedPolicyDigest = options?.policyDigest;
    if (nextError) throw nextError;
    return origCallTool(name, args, options);
  };

  const allowSearchAndFetch = (tool: { name: string }) => tool.name === "search_auto" || tool.name === "fetch_auto" || tool.name === "search_pool_status";
  const server1 = createProtocolServer(toolkit, {
    allowTool: allowSearchAndFetch,
    policyCacheKey: "policy-digest-abc",
    principalScope: "http:0123456789abcdef",
    policyDigest: "policy-digest-abc",
  });
  const countAfterFirst = listToolsCalls;
  const server2 = createProtocolServer(toolkit, {
    allowTool: allowSearchAndFetch,
    policyCacheKey: "policy-digest-abc",
  });
  assert.equal(listToolsCalls, countAfterFirst, "policyCacheKey should hit instructionCache without recomputing listTools");

  // Verify server.onclose chaining preserves prior listeners alongside toolkit unsubscribe.
  let chainedCloseRan = false;
  let priorCloseRan = false;
  const existingOnClose = server2.onclose;
  server2.onclose = () => {
    priorCloseRan = true;
    existingOnClose?.();
  };
  const prevListeners = (toolkit as unknown as { listeners: Set<() => void> }).listeners.size;
  const server3 = createProtocolServer(toolkit, { listChanged: true });
  const wrappedOnClose = server3.onclose;
  server3.onclose = () => {
    chainedCloseRan = true;
    wrappedOnClose?.();
  };
  assert.equal((toolkit as unknown as { listeners: Set<() => void> }).listeners.size, prevListeners + 1);
  server3.onclose();
  assert.equal(chainedCloseRan, true);
  assert.equal((toolkit as unknown as { listeners: Set<() => void> }).listeners.size, prevListeners);
  server2.onclose();
  assert.equal(priorCloseRan, true);

  const client = new Client({ name: "sf-wave1b-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server1.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    // Instructions cover crossCheck and fetch_auto outline/section/find/cursor conventions.
    const instr = client.getInstructions() ?? "";
    assert.match(instr, /crossCheck/);
    assert.match(instr, /view="outline"/);
    assert.match(instr, /section\/find/);
    assert.match(instr, /cursor/);

    // principalScope and policyDigest are propagated to toolkit.callTool.
    const status = await client.callTool({ name: "search_pool_status", arguments: {} });
    assert.equal(status.isError, undefined);
    assert.equal(capturedPrincipal, "http:0123456789abcdef");
    assert.equal(capturedPolicyDigest, "policy-digest-abc");

    // Structured actionable error payload is attached at _meta.searchToolkit.error.
    nextError = new InvalidRequestError("Invalid arguments for search_auto: bad query");
    const invalidErr = await client.callTool({ name: "search_auto", arguments: { query: "q" } });
    assert.equal(invalidErr.isError, true);
    const invalidPayload = (invalidErr._meta as { searchToolkit?: { error?: ActionableErrorPayload } } | undefined)?.searchToolkit?.error;
    assert.equal(invalidPayload?.code, "INVALID_ARGUMENT");
    assert.equal(invalidPayload?.retryable, false);

    nextError = new HttpError("Rate limited by upstream", 429, 4_200);
    const rateErr = await client.callTool({ name: "search_auto", arguments: { query: "q" } });
    const ratePayload = (rateErr._meta as { searchToolkit?: { error?: ActionableErrorPayload } } | undefined)?.searchToolkit?.error;
    assert.equal(ratePayload?.code, "RATE_LIMITED");
    assert.equal(ratePayload?.retryable, true);
    assert.equal(ratePayload?.retryAfterSec, 5);

    nextError = new TargetPageError("Origin refused access", 403);
    const targetErr = await client.callTool({ name: "fetch_auto", arguments: { url: "https://example.com" } });
    const targetPayload = (targetErr._meta as { searchToolkit?: { error?: ActionableErrorPayload } } | undefined)?.searchToolkit?.error;
    assert.equal(targetPayload?.code, "TARGET_BLOCKED");
    assert.equal(targetPayload?.retryable, false);
  } finally {
    toolkit.callTool = origCallTool;
    toolkit.listTools = origListTools;
    await client.close();
    await server1.close();
    await server2.close();
    await server3.close();
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
