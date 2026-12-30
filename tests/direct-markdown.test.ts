import assert from "node:assert/strict";
import { Agent as HttpAgent, createServer, globalAgent, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import test from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { InvalidRequestError, isTerminalPageError, TargetPageError } from "../src/errors.js";
import {
  createFetchTransport,
  DirectMarkdownAdapter,
  HostMarkdownCache,
  isDeprecatedIpv4CompatibleIpv6,
  isPrivateIp,
  parseContentSignal,
  pinnedHttpGet,
  resolvePublicFetchTarget,
  type DirectHttpResponse,
  type DirectMarkdownTransport,
  type DnsLookupFn,
  type ResolvedPublicTarget,
} from "../src/rest/providers/direct-markdown.js";
import type { ProviderConfig } from "../src/types.js";

const VALID_MARKDOWN = "# Documentation Guide\n\nThis page serves clean native Markdown with enough content to pass the usable fetch threshold easily.";

function directConfig(options?: Record<string, unknown>): ProviderConfig {
  return {
    enabled: true,
    auto: ["fetch"],
    keys: ["direct"],
    integration: { kind: "rest", adapter: "direct_markdown" },
    ...(options ? { options } : {}),
  };
}

function makeResponse(
  body: string,
  extra: { status?: number; headers?: Record<string, string>; onDiscard?: () => void; bodyText?: () => Promise<string> } = {},
): DirectHttpResponse {
  return {
    status: extra.status ?? 200,
    headers: new Headers({ "content-type": "text/markdown; charset=utf-8", ...(extra.headers ?? {}) }),
    bodyText: extra.bodyText ?? (async () => body),
    discard: async () => {
      extra.onDiscard?.();
    },
  };
}

test("isPrivateIp blocks IPv4 and IPv6 special-use, mapped, translated, and private ranges while allowing public IPs", () => {
  const blocked = [
    // IPv4 private / loopback / CGNAT / link-local / TUN fake-ip / 6to4 relay / multicast
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    // IPv6 loopback / ULA / link-local / site-local / NAT64 / discard / Teredo / docs / bench / ORCHID / mapped / translated / 6to4
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:192.88.99.1",
    "::ffff:0:0:1",
    "::ffff:0:93.184.216.34",
    "64:ff9b::1",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:2::1",
    "2001:10::1",
    "2001:20::1",
    "2001:db8::1",
    "3fff::1",
    "3fff:0fff:ffff:ffff::1",
    "2002:7f00:0001::1",
    "fc00::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "not-an-ip",
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} to be blocked`);
  }

  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "2606:2800:220:1:248:1893:25c8:1946",
    "3fff:1000::1",
    "::ffff:93.184.216.34",
  ];
  for (const ip of allowed) {
    assert.equal(isPrivateIp(ip), false, `expected ${ip} to be allowed`);
  }
});

test("resolvePublicFetchTarget rejects credentials, non-http schemes, local/internal hosts, and disallowed ports", async () => {
  const publicLookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];

  for (const bad of [
    "not a url",
    "file:///etc/passwd",
    "ftp://docs.example.com/guide",
    "https://user:pass@docs.example.com/guide",
    "https://localhost/docs",
    "https://sub.localhost/docs",
    "https://printer.local/docs",
    "https://metadata.internal/docs",
    "https://router.home.arpa/docs",
    "https://intranet/docs",
    "http://127.0.0.1/docs",
    "http://[fec0::1]/docs",
    "http://[::ffff:0:0:1]/docs",
    "https://docs.example.com:6379/guide",
    "http://93.184.216.34:8080/guide",
  ]) {
    await assert.rejects(
      resolvePublicFetchTarget(bad, publicLookup),
      (err: unknown) => err instanceof InvalidRequestError,
      `expected InvalidRequestError for ${bad}`,
    );
  }

  // Ports 80 and 443 (explicit or implicit) are permitted by default.
  const implicit = await resolvePublicFetchTarget("https://docs.example.com/guide", publicLookup);
  assert.deepEqual(implicit.addresses, [{ address: "93.184.216.34", family: 4 }]);
  await resolvePublicFetchTarget("http://docs.example.com:80/guide", publicLookup);
  await resolvePublicFetchTarget("https://docs.example.com:443/guide", publicLookup);

  // Explicit allowedPorts overrides permit listed ports without opening others.
  const custom = await resolvePublicFetchTarget("https://docs.example.com:8443/guide", publicLookup, {
    allowedPorts: new Set(["", "80", "443", "8443"]),
  });
  assert.equal(custom.url.port, "8443");

  // Mixed public + private DNS records fail closed with TargetPageError so remote readers can still try.
  await assert.rejects(
    resolvePublicFetchTarget("https://split.example.com/guide", async () => [
      { address: "93.184.216.34" },
      { address: "198.18.0.5" },
    ]),
    (err: unknown) => err instanceof TargetPageError && /non-public IP/.test(err.message),
  );

  // DNS failure fails closed with TargetPageError.
  await assert.rejects(
    resolvePublicFetchTarget("https://nxdomain.example.com/guide", async () => {
      throw new Error("ENOTFOUND");
    }),
    (err: unknown) => err instanceof TargetPageError && /could not resolve public IP/.test(err.message),
  );
});

test("DirectMarkdownAdapter pins resolved IPs per hop, follows safe redirects, and blocks redirect SSRF and loops", async () => {
  // 1. Safe redirect: DNS resolved once per hop, validated addresses handed to transport, metadata parsed.
  const dnsCalls: string[] = [];
  const seenTargets: ResolvedPublicTarget[] = [];
  const lookupFn: DnsLookupFn = async (hostname) => {
    dnsCalls.push(hostname);
    if (hostname === "start.example.com") return [{ address: "93.184.216.34" }];
    if (hostname === "final.example.com") return [{ address: "1.1.1.1" }];
    throw new Error(`unexpected lookup ${hostname}`);
  };
  let discarded = 0;
  const transport: DirectMarkdownTransport = async (target) => {
    seenTargets.push(target);
    if (target.url.hostname === "start.example.com") {
      return makeResponse("", {
        status: 302,
        headers: { location: "https://final.example.com/docs/intro" },
        onDiscard: () => { discarded += 1; },
      });
    }
    return makeResponse(VALID_MARKDOWN, {
      headers: {
        "x-markdown-tokens": "420",
        "content-signal": "ai-input=yes",
      },
    });
  };
  const adapter = new DirectMarkdownAdapter(lookupFn, transport);
  const result = await adapter.call(
    "direct_markdown_fetch",
    { url: "https://start.example.com/old" },
    "direct",
    directConfig(),
  ) as { text: string; url: string; markdownTokens?: number; contentSignal?: string };

  assert.deepEqual(dnsCalls, ["start.example.com", "final.example.com"]);
  assert.deepEqual(seenTargets[0]?.addresses, [{ address: "93.184.216.34", family: 4 }]);
  assert.deepEqual(seenTargets[1]?.addresses, [{ address: "1.1.1.1", family: 4 }]);
  assert.equal(discarded, 1);
  assert.equal(result.url, "https://final.example.com/docs/intro");
  assert.equal(result.markdownTokens, 420);
  assert.equal(result.contentSignal, "ai-input=yes");
  assert.match(result.text, /^URL: https:\/\/final\.example\.com\/docs\/intro\n\n# Documentation Guide/);

  // 2. Redirect to private literal IP is refused with InvalidRequestError and never invokes transport for hop 1.
  let transportCalls = 0;
  const ssrfLiteral = new DirectMarkdownAdapter(
    async () => [{ address: "93.184.216.34" }],
    async () => {
      transportCalls += 1;
      return makeResponse("", { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    },
  );
  await assert.rejects(
    ssrfLiteral.call("direct_markdown_fetch", { url: "https://public.example.com/go" }, "direct", directConfig()),
    (err: unknown) => err instanceof InvalidRequestError,
  );
  assert.equal(transportCalls, 1);

  // 3. Redirect to hostname resolving to private IP fails closed before hop 1 transport.
  let dnsHopCalls = 0;
  let rebindTransportCalls = 0;
  const ssrfDns = new DirectMarkdownAdapter(
    async (host) => {
      dnsHopCalls += 1;
      return host === "internal-alias.example.com" ? [{ address: "10.0.0.8" }] : [{ address: "93.184.216.34" }];
    },
    async () => {
      rebindTransportCalls += 1;
      return makeResponse("", { status: 302, headers: { location: "https://internal-alias.example.com/secret" } });
    },
  );
  await assert.rejects(
    ssrfDns.call("direct_markdown_fetch", { url: "https://public.example.com/start" }, "direct", directConfig()),
    (err: unknown) => err instanceof TargetPageError && /non-public IP/.test(err.message),
  );
  assert.equal(dnsHopCalls, 2);
  assert.equal(rebindTransportCalls, 1);

  // 4. Redirect loop (>3 hops) stops and discards every intermediate response.
  let loopDiscards = 0;
  const loopAdapter = new DirectMarkdownAdapter(
    async () => [{ address: "93.184.216.34" }],
    async (target) => makeResponse("", {
      status: 302,
      headers: { location: `${target.url.origin}/hop-${loopDiscards + 1}` },
      onDiscard: () => { loopDiscards += 1; },
    }),
  );
  await assert.rejects(
    loopAdapter.call("direct_markdown_fetch", { url: "https://loop.example.com/hop-0" }, "direct", directConfig()),
    (err: unknown) => err instanceof TargetPageError && /exceeded redirect limit/.test(err.message),
  );
  assert.equal(loopDiscards, 4);

  // 5. Custom allowedPorts option is respected by the adapter.
  const customPortAdapter = new DirectMarkdownAdapter(
    async () => [{ address: "93.184.216.34" }],
    async () => makeResponse(VALID_MARKDOWN),
  );
  const customPortRes = await customPortAdapter.call(
    "direct_markdown_fetch",
    { url: "https://docs.example.com:8443/guide" },
    "direct",
    directConfig({ allowedPorts: [8443] }),
  ) as { url: string };
  assert.equal(customPortRes.url, "https://docs.example.com:8443/guide");
});

test("DirectMarkdownAdapter enforces one total deadline across DNS, redirects, and body reads", async () => {
  // 1. Signal aborted while waiting on DNS fails immediately.
  const dnsAbort = new AbortController();
  const slowDnsAdapter = new DirectMarkdownAdapter(
    async () => await new Promise(() => {
      setTimeout(() => dnsAbort.abort(), 15);
    }),
    async () => {
      throw new Error("transport must not run after DNS abort");
    },
  );
  await assert.rejects(
    slowDnsAdapter.call("direct_markdown_fetch", { url: "https://slow-dns.example.com/doc" }, "direct", directConfig(), { signal: dnsAbort.signal }),
    { name: "AbortError" },
  );

  // 2. Signal aborted during redirect prevents the next hop from starting.
  const hopAbort = new AbortController();
  let hopTransportCalls = 0;
  const redirectAbortAdapter = new DirectMarkdownAdapter(
    async () => [{ address: "93.184.216.34" }],
    async () => {
      hopTransportCalls += 1;
      hopAbort.abort();
      return makeResponse("", { status: 302, headers: { location: "https://next.example.com/doc" } });
    },
  );
  await assert.rejects(
    redirectAbortAdapter.call("direct_markdown_fetch", { url: "https://first.example.com/doc" }, "direct", directConfig(), { signal: hopAbort.signal }),
    { name: "AbortError" },
  );
  assert.equal(hopTransportCalls, 1);

  // 3. Signal propagated to transport stays aborted during body streaming.
  const bodyAbort = new AbortController();
  const bodyAbortAdapter = new DirectMarkdownAdapter(
    async () => [{ address: "93.184.216.34" }],
    async (_target, _headers, signal) => makeResponse("", {
      bodyText: () => new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted while reading body")), { once: true });
        setTimeout(() => bodyAbort.abort(), 10);
      }),
    }),
  );
  await assert.rejects(
    bodyAbortAdapter.call("direct_markdown_fetch", { url: "https://slow-body.example.com/doc" }, "direct", directConfig(), { signal: bodyAbort.signal }),
    { name: "AbortError" },
  );
});

test("DirectMarkdownAdapter rejects non-2xx, HTML, binary payloads, and thin or challenge markdown", async () => {
  const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];
  const cases: Array<{ name: string; response: DirectHttpResponse; pattern: RegExp; status?: number }> = [
    {
      name: "3xx missing location",
      response: makeResponse("", { status: 301 }),
      pattern: /without Location header/,
    },
    ...[401, 403, 404, 410, 429, 451].map((status) => ({
      name: `target HTTP ${status}`,
      response: makeResponse("refused", { status }),
      pattern: new RegExp(`got HTTP ${status}`),
      status,
    })),
    {
      name: "non-markdown content-type",
      response: makeResponse("<html><body>hi</body></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
      pattern: /non-markdown content-type/,
    },
    {
      name: "binary null byte",
      response: makeResponse(`${VALID_MARKDOWN}\0binary`),
      pattern: /binary content/,
    },
    {
      name: "thin markdown",
      response: makeResponse("# Hi"),
      pattern: /thin or challenge markdown/,
    },
    {
      name: "cloudflare challenge markdown",
      response: makeResponse("# Just a moment...\n\nChecking your browser before accessing docs.example.com. Enable JavaScript and cookies to continue."),
      pattern: /thin or challenge markdown/,
      status: 403,
    },
  ];
  for (const item of cases) {
    const adapter = new DirectMarkdownAdapter(lookup, async () => item.response);
    await assert.rejects(
      adapter.call("direct_markdown_fetch", { url: "https://docs.example.com/page" }, "direct", directConfig()),
      (err: unknown) => err instanceof TargetPageError && item.pattern.test(err.message) && err.pageStatus === item.status,
      item.name,
    );
  }
});

test("pinnedHttpGet connects to the pinned IP while preserving Host, decompresses gzip/br/deflate, and enforces byte limits", async () => {
  const hugePayload = "a".repeat(1_300_000);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? "/";
    if (path === "/pinned") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      res.end(`# Pinned\n\nhost=${req.headers.host ?? ""}\naccept-encoding=${req.headers["accept-encoding"] ?? ""}`);
      return;
    }
    if (path === "/gzip") {
      res.writeHead(200, { "content-type": "text/markdown", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from(VALID_MARKDOWN, "utf8")));
      return;
    }
    if (path === "/br") {
      res.writeHead(200, { "content-type": "text/markdown", "content-encoding": "br" });
      res.end(brotliCompressSync(Buffer.from(VALID_MARKDOWN, "utf8")));
      return;
    }
    if (path === "/deflate") {
      res.writeHead(200, { "content-type": "text/markdown", "content-encoding": "deflate" });
      res.end(deflateSync(Buffer.from(VALID_MARKDOWN, "utf8")));
      return;
    }
    if (path === "/huge") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      res.end(hugePayload);
      return;
    }
    if (path === "/huge-gzip") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-encoding": "gzip" });
      res.end(gzipSync(Buffer.from("z".repeat(1_300_000), "utf8")));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const targetFor = (path: string): ResolvedPublicTarget => ({
    url: new URL(`http://rebind.example.test:${port}${path}`),
    addresses: [{ address: "127.0.0.1", family: 4 }],
  });

  try {
    const signal = AbortSignal.timeout(5_000);
    const pinnedRes = await pinnedHttpGet(targetFor("/pinned"), { Accept: "text/markdown" }, signal);
    assert.equal(pinnedRes.status, 200);
    const pinnedBody = await pinnedRes.bodyText();
    assert.match(pinnedBody, new RegExp(`host=rebind\\.example\\.test:${port}`));
    assert.match(pinnedBody, /accept-encoding=gzip, br, deflate/);

    for (const path of ["/gzip", "/br", "/deflate"]) {
      const encodedRes = await pinnedHttpGet(targetFor(path), { Accept: "text/markdown" }, signal);
      assert.equal(encodedRes.status, 200, path);
      assert.equal(await encodedRes.bodyText(), VALID_MARKDOWN, path);
    }

    const hugeRes = await pinnedHttpGet(targetFor("/huge"), { Accept: "text/markdown" }, signal);
    let cuts = 0;
    const hugeBody = await hugeRes.bodyText(() => { cuts += 1; });
    assert.equal(cuts, 1);
    assert.equal(Buffer.byteLength(hugeBody, "utf8"), 1_000_000);

    // Decompressed stream truncation resolves the capped prefix cleanly even after destroying gunzip + socket.
    const hugeGzipRes = await pinnedHttpGet(targetFor("/huge-gzip"), { Accept: "text/markdown" }, signal);
    const hugeGzipBody = await hugeGzipRes.bodyText(() => { cuts += 1; });
    assert.equal(cuts, 2);
    assert.equal(Buffer.byteLength(hugeGzipBody, "utf8"), 1_000_000);
    assert.equal(hugeGzipBody.startsWith("zzzzzz"), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DirectMarkdownAdapter isolates pinned sockets from globalAgent and strictly uses pinnedHttpGet unless explicit transport is injected", async () => {
  const originalFetch = globalThis.fetch;
  const originalGlobalCreateConnection = globalAgent.createConnection;
  let globalFetchCalls = 0;
  let globalAgentCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls += 1;
    return new Response("# Unexpected global fetch fallback\n\nThis body must never be returned by default DirectMarkdownAdapter.", {
      status: 200,
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  };
  (globalAgent as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection = (...args: unknown[]) => {
    globalAgentCalls += 1;
    return (originalGlobalCreateConnection as (...a: unknown[]) => unknown).apply(globalAgent, args);
  };
  let seenHostHeader = "";
  const localServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    seenHostHeader = req.headers.host ?? "";
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    res.end(VALID_MARKDOWN);
  });
  await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
  const { port: localPort } = localServer.address() as AddressInfo;

  const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];
  let pinnedAgentCalls = 0;
  let lookupWasAsync = false;
  let resolvedPinned: unknown = undefined;

  const isolatedTestAgent = new HttpAgent({ keepAlive: false });
  (isolatedTestAgent as unknown as { createConnection: (options: Record<string, unknown>, callback?: unknown) => unknown }).createConnection = (options, callback) => {
    pinnedAgentCalls += 1;
    const pinnedLookup = options.lookup as ((host: string, opts: { all: boolean }, cb: (err: Error | null, addrs: unknown) => void) => void) | undefined;
    assert.equal(typeof pinnedLookup, "function", "pinnedHttpGet must supply a custom lookup function");
    let syncReturned = false;
    let cbInvoked = false;
    pinnedLookup!("docs.example.com", { all: true }, (err, addrs) => {
      cbInvoked = true;
      lookupWasAsync = syncReturned;
      assert.equal(err, null);
      resolvedPinned = addrs;
    });
    syncReturned = true;
    if (cbInvoked) lookupWasAsync = false;
    return createConnection({ host: "127.0.0.1", port: localPort }, callback as (() => void) | undefined);
  };

  try {
    // 1. Default pinnedHttpGet uses its own isolated non-keepalive agent and NEVER touches http.globalAgent.
    const directRes = await pinnedHttpGet(
      { url: new URL(`http://isolated.example.test:${localPort}/guide`), addresses: [{ address: "127.0.0.1", family: 4 }] },
      { Accept: "text/markdown" },
      AbortSignal.timeout(5_000),
    );
    assert.equal(directRes.status, 200);
    assert.equal(await directRes.bodyText(), VALID_MARKDOWN);
    assert.equal(globalAgentCalls, 0, "default pinnedHttpGet must never touch http.globalAgent");

    // 2. Adapter with custom injected httpAgent routes through pinnedHttpGet and ignores monkey-patched globalThis.fetch.
    const defaultAdapter = new DirectMarkdownAdapter(lookup, undefined, { httpAgent: isolatedTestAgent });
    const defaultRes = await defaultAdapter.call(
      "direct_markdown_fetch",
      { url: "http://docs.example.com/guide" },
      "direct",
      directConfig(),
    ) as { url: string; text: string };
    assert.equal(defaultRes.url, "http://docs.example.com/guide");
    assert.match(defaultRes.text, /# Documentation Guide/);
    assert.equal(seenHostHeader, "docs.example.com");
    assert.equal(pinnedAgentCalls, 1);
    assert.equal(globalAgentCalls, 0);
    assert.equal(lookupWasAsync, true, "pinnedLookup must invoke its callback asynchronously to avoid Node 22 uncaught connect errors");
    assert.deepEqual(resolvedPinned, [{ address: "93.184.216.34", family: 4 }]);
    assert.equal(globalFetchCalls, 0, "default DirectMarkdownAdapter must never silently fall back to globalThis.fetch");

    // 3. Explicit createFetchTransport(...) opt-in works cleanly for offline tests.
    let explicitCalls = 0;
    const explicitAdapter = new DirectMarkdownAdapter(
      lookup,
      createFetchTransport(async () => {
        explicitCalls += 1;
        return new Response(VALID_MARKDOWN, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }),
    );
    const res = await explicitAdapter.call(
      "direct_markdown_fetch",
      { url: "https://docs.example.com/guide" },
      "direct",
      directConfig(),
    ) as { url: string; text: string };
    assert.equal(explicitCalls, 1);
    assert.equal(globalFetchCalls, 0);
    assert.equal(res.url, "https://docs.example.com/guide");
    assert.match(res.text, /# Documentation Guide/);
  } finally {
    isolatedTestAgent.destroy();
    globalAgent.createConnection = originalGlobalCreateConnection;
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
  }
});

test("pinnedHttpGet rejects cleanly on immediate connection refusal and pre-aborted signals without uncaught exceptions", async () => {
  const closedServer = createServer();
  await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", () => resolve()));
  const { port: closedPort } = closedServer.address() as AddressInfo;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));

  const closedTarget: ResolvedPublicTarget = {
    url: new URL(`http://closed.example.test:${closedPort}/guide`),
    addresses: [{ address: "127.0.0.1", family: 4 }],
  };

  await assert.rejects(
    pinnedHttpGet(closedTarget, { Accept: "text/markdown" }, AbortSignal.timeout(2_000)),
    (err: unknown) => err instanceof Error,
  );

  const aborted = new AbortController();
  aborted.abort(new Error("already aborted"));
  await assert.rejects(
    pinnedHttpGet(closedTarget, { Accept: "text/markdown" }, aborted.signal),
    (err: unknown) => err instanceof Error && /already aborted/.test(err.message),
  );
});

test("DirectMarkdownAdapter respects Content-Signal restrictions before reading any page text", async () => {
  assert.deepEqual(parseContentSignal("ai-train=no, search=yes, ai-input=NO"), {
    "ai-train": "no",
    search: "yes",
    "ai-input": "no",
  });
  assert.deepEqual(parseContentSignal(undefined), {});
  assert.deepEqual(parseContentSignal("malformed, =missing, ok=yes"), { ok: "yes" });

  const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];
  let signalHeader = "";
  let read = 0;
  let discarded = 0;
  const transport: DirectMarkdownTransport = async () => makeResponse(VALID_MARKDOWN, {
    headers: { "content-signal": signalHeader },
    bodyText: async () => { read += 1; return VALID_MARKDOWN; },
    onDiscard: () => { discarded += 1; },
  });
  const adapter = new DirectMarkdownAdapter(lookup, transport);

  const restrictions = ["ai-train=no, ai-input=no, search=no", "ai-input=no, ai-input=yes", "search=no"];
  for (const header of restrictions) {
    signalHeader = header;
    await assert.rejects(
      adapter.call("direct_markdown_fetch", { url: "https://docs.example.com/restricted" }, "", directConfig()),
      (error: unknown) => error instanceof TargetPageError && error.pageStatus === 403 && /Content-Signal/.test(error.message),
    );
  }
  assert.equal(read, 0);
  assert.equal(discarded, restrictions.length);

  // Permitted ai-input=yes and search=yes emit directives without warnings.
  signalHeader = "ai-train=no, ai-input=yes, search=yes";
  const allowed = await adapter.call(
    "direct_markdown_fetch",
    { url: "https://docs.example.com/allowed" },
    "",
    directConfig(),
  ) as {
    contentSignalDirectives?: Record<string, string>;
    warnings?: string[];
  };
  assert.deepEqual(allowed.contentSignalDirectives, {
    "ai-train": "no",
    "ai-input": "yes",
    search: "yes",
  });
  assert.equal(allowed.warnings, undefined);
  assert.equal(read, 1);
});

test("DirectMarkdownAdapter checks cf-mitigated and Content-Signal BEFORE status >= 400 and preserves terminal status codes", async () => {
  const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];

  // 503 with cf-mitigated: challenge must stop terminally with 403 rather than falling over as transient 503.
  let discarded = 0;
  const cfChallenge503 = new DirectMarkdownAdapter(
    lookup,
    async () => makeResponse("challenge", {
      status: 503,
      headers: { "cf-mitigated": "challenge" },
      onDiscard: () => { discarded += 1; },
    }),
  );
  await assert.rejects(
    cfChallenge503.call("direct_markdown_fetch", { url: "https://cf.example.com/doc" }, "", directConfig()),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === 403 && isTerminalPageError(err) && /browser verification/.test(err.message),
  );
  assert.equal(discarded, 1);

  // 503 with Content-Signal: ai-input=no must stop terminally with 403 rather than failing over.
  const signal503 = new DirectMarkdownAdapter(
    lookup,
    async () => makeResponse("error", {
      status: 503,
      headers: { "content-signal": "ai-input=no, search=yes" },
      onDiscard: () => { discarded += 1; },
    }),
  );
  await assert.rejects(
    signal503.call("direct_markdown_fetch", { url: "https://signal.example.com/doc" }, "", directConfig()),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === 403 && isTerminalPageError(err) && /Content-Signal/.test(err.message),
  );
  assert.equal(discarded, 2);

  // Bare 503 without challenge/Content-Signal remains non-terminal so fetch_auto can fail over.
  const bare503 = new DirectMarkdownAdapter(
    lookup,
    async () => makeResponse("busy", { status: 503 }),
  );
  await assert.rejects(
    bare503.call("direct_markdown_fetch", { url: "https://busy.example.com/doc" }, "", directConfig()),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === 503 && !isTerminalPageError(err),
  );

  // Bare 401/403/404/410/429/451 remain terminal.
  for (const status of [401, 403, 404, 410, 429, 451]) {
    const adapter = new DirectMarkdownAdapter(lookup, async () => makeResponse("denied", { status }));
    await assert.rejects(
      adapter.call("direct_markdown_fetch", { url: `https://status-${status}.example.com/doc` }, "", directConfig()),
      (err: unknown) => err instanceof TargetPageError && err.pageStatus === status && isTerminalPageError(err),
    );
  }
});

test("DirectMarkdownAdapter stops decompression bombs and discards unsupported Content-Encoding without garbage output", async () => {
  const gzipBomb = gzipSync(Buffer.alloc(20_000_000, 0x41));
  const brBomb = brotliCompressSync(Buffer.alloc(4_000_000, 0x42));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? "/";
    if (path === "/gzip-bomb") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-encoding": "gzip" });
      res.end(gzipBomb);
      return;
    }
    if (path === "/br-bomb") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-encoding": "br" });
      res.end(brBomb);
      return;
    }
    if (path === "/zstd") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-encoding": "zstd" });
      res.end(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]));
      return;
    }
    if (path === "/chained") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-encoding": "gzip, br" });
      res.end(Buffer.from("garbage"));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const targetFor = (path: string): ResolvedPublicTarget => ({
    url: new URL(`http://bomb.example.test:${port}${path}`),
    addresses: [{ address: "127.0.0.1", family: 4 }],
  });

  try {
    const signal = AbortSignal.timeout(5_000);
    // 20 MB gzip bomb and 4 MB brotli bomb are bounded cleanly at 1,000,000 bytes without OOM.
    for (const [path, char] of [["/gzip-bomb", "A"], ["/br-bomb", "B"]] as const) {
      const res = await pinnedHttpGet(targetFor(path), { Accept: "text/markdown" }, signal);
      let truncated = false;
      const body = await res.bodyText(() => { truncated = true; });
      assert.equal(truncated, true, path);
      assert.equal(Buffer.byteLength(body, "utf8"), 1_000_000, path);
      assert.equal(body.startsWith(char.repeat(16)), true, path);
    }

    // Unsupported encodings (zstd, chained gzip, br) reject with non-terminal TargetPageError.
    for (const path of ["/zstd", "/chained"]) {
      const res = await pinnedHttpGet(targetFor(path), { Accept: "text/markdown" }, signal);
      await assert.rejects(
        res.bodyText(),
        (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err) && /unsupported content-encoding/.test(err.message),
        path,
      );
    }

    // Adapter-level check also discards unsupported Content-Encoding before reading body.
    let discarded = 0;
    let bodyRead = 0;
    const zstdAdapter = new DirectMarkdownAdapter(
      async () => [{ address: "93.184.216.34" }],
      async () => makeResponse("raw-zstd", {
        headers: { "content-type": "text/markdown", "content-encoding": "zstd" },
        onDiscard: () => { discarded += 1; },
        bodyText: async () => { bodyRead += 1; return "raw-zstd"; },
      }),
    );
    await assert.rejects(
      zstdAdapter.call("direct_markdown_fetch", { url: "https://zstd.example.com/doc" }, "", directConfig()),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err) && /unsupported content-encoding: zstd/.test(err.message),
    );
    assert.equal(discarded, 1);
    assert.equal(bodyRead, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("resolvePublicFetchTarget blocks RFC 9637 3fff::/20 and deprecated ::/96 IPv4-compatible addresses", async () => {
  assert.equal(isDeprecatedIpv4CompatibleIpv6("::93.184.216.34"), true);
  assert.equal(isDeprecatedIpv4CompatibleIpv6("::5db8:d822"), true);
  assert.equal(isDeprecatedIpv4CompatibleIpv6("::ffff:93.184.216.34"), false);
  assert.equal(isDeprecatedIpv4CompatibleIpv6("2606:2800:220:1::1"), false);

  const publicLookup: DnsLookupFn = async () => [{ address: "93.184.216.34" }];
  for (const url of [
    "http://[3fff::1]/doc",
    "http://[3fff:0fff::1]/doc",
    "http://[::93.184.216.34]/doc",
    "http://[::5db8:d822]/doc",
  ]) {
    await assert.rejects(
      resolvePublicFetchTarget(url, publicLookup),
      (err: unknown) => err instanceof InvalidRequestError,
      `literal ${url} must be rejected`,
    );
  }

  for (const badRecord of ["3fff::42", "::93.184.216.34", "::5db8:d822"]) {
    await assert.rejects(
      resolvePublicFetchTarget("https://docs.example.com/page", async () => [{ address: badRecord }]),
      (err: unknown) => err instanceof TargetPageError && /non-public IP/.test(err.message),
      `DNS record ${badRecord} must be rejected`,
    );
  }
});

test("DirectMarkdownAdapter pre-skips binary extensions and enforces bounded LRU host capability negative/positive cache", async () => {
  let dnsCalls = 0;
  let httpCalls = 0;
  const lookup: DnsLookupFn = async () => {
    dnsCalls += 1;
    return [{ address: "93.184.216.34" }];
  };

  let nextType = "text/html; charset=utf-8";
  const cache = new HostMarkdownCache({ maxEntries: 512, negativeTtlMs: 30 * 60_000, positiveTtlMs: 24 * 60 * 60_000 });
  const adapter = new DirectMarkdownAdapter(
    lookup,
    async () => {
      httpCalls += 1;
      return makeResponse(nextType.includes("markdown") ? VALID_MARKDOWN : "<html>no</html>", {
        headers: { "content-type": nextType },
      });
    },
    { hostCache: cache },
  );

  // 1. Obvious non-markdown extensions skip before DNS or HTTP without terminal status.
  for (const ext of ["pdf", "png", "jpg", "jpeg", "webp", "gif", "zip", "tar", "gz", "mp4", "mp3"]) {
    await assert.rejects(
      adapter.call("direct_markdown_fetch", { url: `https://assets.example.com/file.${ext}?v=1` }, "", directConfig()),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err) && /skipped non-markdown extension/.test(err.message),
    );
  }
  assert.equal(dnsCalls, 0);
  assert.equal(httpCalls, 0);

  // Private URL with binary extension still fails with InvalidRequestError (SSRF check precedes extension skip).
  await assert.rejects(
    adapter.call("direct_markdown_fetch", { url: "http://127.0.0.1/secret.pdf" }, "", directConfig()),
    (err: unknown) => err instanceof InvalidRequestError,
  );

  // 2. Host returning non-markdown is negatively cached; second request skips without DNS or HTTP.
  nextType = "text/html; charset=utf-8";
  await assert.rejects(
    adapter.call("direct_markdown_fetch", { url: "https://html-only.example.com/a" }, "", directConfig()),
    (err: unknown) => err instanceof TargetPageError && /non-markdown content-type/.test(err.message),
  );
  assert.equal(dnsCalls, 1);
  assert.equal(httpCalls, 1);
  assert.equal(adapter.cachedHostCapability("html-only.example.com"), "negative");

  await assert.rejects(
    adapter.call("direct_markdown_fetch", { url: "https://html-only.example.com/b" }, "", directConfig()),
    (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err) && /cached non-markdown host/.test(err.message),
  );
  assert.equal(dnsCalls, 1, "negative cache hit must skip DNS");
  assert.equal(httpCalls, 1, "negative cache hit must skip HTTP");

  // clearHostCache() resets isolation cleanly.
  adapter.clearHostCache();
  assert.equal(adapter.cachedHostCapability("html-only.example.com"), undefined);

  // 3. Host returning usable text/markdown is positively cached (24h) and resists poisoning by an isolated HTML page.
  nextType = "text/markdown; charset=utf-8";
  const ok = await adapter.call("direct_markdown_fetch", { url: "https://md-native.example.com/docs" }, "", directConfig()) as { url: string };
  assert.equal(ok.url, "https://md-native.example.com/docs");
  assert.equal(adapter.cachedHostCapability("md-native.example.com"), "positive");

  nextType = "text/html; charset=utf-8";
  await assert.rejects(
    adapter.call("direct_markdown_fetch", { url: "https://md-native.example.com/marketing" }, "", directConfig()),
    /non-markdown content-type/,
  );
  assert.equal(adapter.cachedHostCapability("md-native.example.com"), "positive");

  // 4. Bounded LRU evicts oldest entries past capacity and respects TTL expiry.
  const smallCache = new HostMarkdownCache({ maxEntries: 3, negativeTtlMs: 1_000, positiveTtlMs: 5_000 });
  smallCache.markNegative("a.example.com", 100);
  smallCache.markNegative("b.example.com", 100);
  smallCache.markNegative("c.example.com", 100);
  assert.equal(smallCache.get("a.example.com", 200), "negative"); // refresh a as MRU
  smallCache.markNegative("d.example.com", 200); // evicts b (LRU)
  assert.equal(smallCache.size, 3);
  assert.equal(smallCache.get("b.example.com", 250), undefined);
  assert.equal(smallCache.get("a.example.com", 250), "negative");
  assert.equal(smallCache.get("a.example.com", 1_100), undefined, "negative entry expires after TTL");

  smallCache.markPositive("pos.example.com", 100);
  assert.equal(smallCache.get("pos.example.com", 4_999), "positive");
  assert.equal(smallCache.get("pos.example.com", 5_100), undefined, "positive entry expires after TTL");

  // 5. hostCache: false bypasses caching completely.
  let bypassHits = 0;
  const bypassAdapter = new DirectMarkdownAdapter(
    lookup,
    async () => {
      bypassHits += 1;
      return makeResponse("<html></html>", { headers: { "content-type": "text/html" } });
    },
    { hostCache: false },
  );
  await assert.rejects(bypassAdapter.call("direct_markdown_fetch", { url: "https://nocache.example.com/1" }, "", directConfig()));
  await assert.rejects(bypassAdapter.call("direct_markdown_fetch", { url: "https://nocache.example.com/2" }, "", directConfig()));
  assert.equal(bypassHits, 2);
});
