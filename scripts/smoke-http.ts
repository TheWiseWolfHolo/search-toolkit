#!/usr/bin/env node
/**
 * Streamable HTTP MCP smoke verifier.
 *
 * Flags:
 *   --check-friend-policy  Verify friend-token argument policy denials (grok depth=max, linkup date validation).
 *   --offline-policy-only  Strictly zero-outbound mode: skips live `search_images` and skips potentially outbound
 *                          `grok_*` `depth=max` probes so no paid upstream call can fire even on misconfigured policies.
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseRouteHeader } from "../src/provenance.js";
import { PACKAGE_VERSION } from "../src/version.js";

const GROK_CANDIDATES = ["grok_web_search", "grok_x_search", "grok_web_x_search"] as const;
const LINKUP_CANDIDATES = ["linkup_search", "linkup_linkup_search"] as const;

const rawArgs = process.argv.slice(2);
const checkFriendPolicy = rawArgs.includes("--check-friend-policy");
const offlinePolicyOnly = rawArgs.includes("--offline-policy-only");
const positional = rawArgs.filter((arg) => !arg.startsWith("--"));
const endpoint = positional[0];
const tokenPath = positional[1];
if (!endpoint || !tokenPath) {
  throw new Error(
    "Usage: smoke-http <http://host:port/mcp> <token-file> [--check-friend-policy] [--offline-policy-only]\n" +
    "  --offline-policy-only runs strictly zero-outbound checks (skips live search_images and grok depth=max probe).",
  );
}

const token = readFileSync(tokenPath, "utf8").replace(/^\uFEFF/, "").trim();
if (!token) throw new Error("HTTP MCP token file is empty");

const TIMEOUT_MS = 30_000;
const client = new Client({ name: "search-toolkit-http-smoke", version: PACKAGE_VERSION });
const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});

const textOf = (output: unknown, index: number): string =>
  ((output as { content?: Array<{ text?: string }> })?.content?.[index]?.text ?? "");

const extractRoute = (output: unknown): { provider: string; tool?: string } | undefined => {
  const meta = (output as { _meta?: { searchToolkit?: { route?: { provider?: unknown; tool?: unknown } } } })?._meta?.searchToolkit?.route;
  if (meta && typeof meta.provider === "string") {
    return { provider: meta.provider, ...(typeof meta.tool === "string" ? { tool: meta.tool } : {}) };
  }
  return parseRouteHeader(textOf(output, 0));
};

const callWithTimeout = (name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });

async function discoverGatewayTool(
  provider: string,
  candidates: readonly string[],
  toolNames: ReadonlySet<string>,
): Promise<string | undefined> {
  if (!toolNames.has("provider_call") || !toolNames.has("provider_tools")) return undefined;
  const listed = await callWithTimeout("provider_tools", { provider });
  if (listed.isError === true) return undefined;
  const discovered = new Set(
    textOf(listed, 0)
      .split(/\r?\n/)
      .map((line) => line.trim().match(/^([a-z][a-z0-9_]*)\b/)?.[1])
      .filter((name): name is string => Boolean(name)),
  );
  return candidates.find((name) => discovered.has(name));
}

try {
  await client.connect(
    transport as unknown as Parameters<typeof client.connect>[0],
    { timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  const tools = await client.listTools(undefined, { timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const toolNames = new Set(tools.tools.map((tool) => tool.name));
  if (tools.tools.length === 0) throw new Error("HTTP MCP server returned zero tools");

  const poolStatusVisible = toolNames.has("search_pool_status");
  const status = poolStatusVisible ? await callWithTimeout("search_pool_status", {}) : undefined;
  if (status?.isError === true) {
    throw new Error(`search_pool_status failed: ${textOf(status, 0)}`);
  }
  let warnings: number | null = null;
  if (status) {
    const rawStatus = textOf(status, 0).trim();
    if (!rawStatus) {
      throw new Error("search_pool_status returned empty text payload");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStatus);
    } catch (error) {
      throw new Error(`search_pool_status returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("search_pool_status returned non-object JSON payload");
    }
    const record = parsed as Record<string, unknown>;
    warnings = Array.isArray(record.warnings) ? record.warnings.length : null;
  }

  let route: { provider: string; tool?: string } | undefined;
  let imageItems: number | null = null;
  if (!offlinePolicyOnly) {
    const imageSearch = await callWithTimeout("search_images", {
      query: "Singapore Marina Bay skyline",
      limit: 1,
    });
    if (imageSearch.isError === true) {
      throw new Error(`search_images failed: ${textOf(imageSearch, 0) || "unknown error"}`);
    }
    route = extractRoute(imageSearch);
    if (!route) {
      throw new Error(`search_images returned unrecognized route header: ${textOf(imageSearch, 0).slice(0, 200)}`);
    }
    imageItems = (textOf(imageSearch, 1).match(/^\d+\. /gm) ?? []).length;
    if (imageItems < 1) {
      throw new Error(`search_images returned 0 items (route=${route.provider}/${route.tool ?? "?"})`);
    }
  }

  const invalidImageSearch = await callWithTimeout("search_images", {
    query: "",
    limit: 9_999,
    bogusField: true,
  });
  if (invalidImageSearch.isError !== true) {
    throw new Error("Expected invalid search_images arguments to be rejected with isError=true");
  }

  let friendPolicyChecked: Record<string, boolean | string | null> | undefined;
  if (checkFriendPolicy) {
    friendPolicyChecked = {
      grokMaxDenied: null,
      grokTool: null,
      grokViaGateway: false,
      grokProbeSkippedOffline: false,
      linkupFlashAllowedByPolicy: null,
    };

    const directGrokTool = GROK_CANDIDATES.find((name) => toolNames.has(name));
    const gatewayGrokTool = directGrokTool
      ? undefined
      : await discoverGatewayTool("grok", GROK_CANDIDATES, toolNames);
    const grokTool = directGrokTool ?? gatewayGrokTool;
    const grokViaGateway = !directGrokTool && toolNames.has("provider_call");

    if (!grokTool && !grokViaGateway) {
      throw new Error("Expected friend policy token to expose at least one grok_* tool directly or via provider_call");
    }

    friendPolicyChecked.grokTool = grokTool ?? null;
    friendPolicyChecked.grokViaGateway = grokViaGateway;

    if (offlinePolicyOnly) {
      // Strictly zero-outbound mode: never risk firing a live grok depth=max call if the server policy is misconfigured.
      friendPolicyChecked.grokProbeSkippedOffline = true;
    } else {
      // Pass a whitespace-only query so even if token policy were misconfigured, native GrokAdapter rejects locally before any upstream call.
      const grokArgs = { query: "   ", depth: "max" };
      let grokTarget = grokTool;
      let grokMax: Awaited<ReturnType<typeof callWithTimeout>> | undefined;
      if (directGrokTool) {
        grokMax = await callWithTimeout(directGrokTool, grokArgs);
      } else if (gatewayGrokTool) {
        grokMax = await callWithTimeout("provider_call", { name: gatewayGrokTool, arguments: grokArgs });
      } else {
        for (const candidate of GROK_CANDIDATES) {
          const attempt = await callWithTimeout("provider_call", { name: candidate, arguments: grokArgs });
          const attemptMsg = textOf(attempt, 0);
          if (attempt.isError === true && /unknown(?: provider)? tool|not available for this token/i.test(attemptMsg)) {
            continue;
          }
          grokTarget = candidate;
          grokMax = attempt;
          break;
        }
      }
      if (!grokMax || !grokTarget) {
        throw new Error("Expected friend policy token to allow at least one grok_* tool via provider_call");
      }
      const grokMsg = textOf(grokMax, 0);
      if (grokMax.isError !== true || !/not allowed for this token/i.test(grokMsg)) {
        throw new Error(`Expected friend ${grokTarget}(depth=max) denial, got: ${grokMsg}`);
      }
      friendPolicyChecked.grokTool = grokTarget;
      friendPolicyChecked.grokMaxDenied = true;
    }

    const directLinkupTool = LINKUP_CANDIDATES.find((name) => toolNames.has(name));
    const gatewayLinkupTool = directLinkupTool
      ? undefined
      : await discoverGatewayTool("linkup", LINKUP_CANDIDATES, toolNames);
    const linkupTool = directLinkupTool ?? gatewayLinkupTool;
    if (linkupTool) {
      // Valid schema arguments pass AJV and policy checks, then trigger Linkup's local date-range validation with zero upstream quota spent.
      const linkupArgs = {
        query: "policy smoke check",
        depth: "flash",
        fromDate: "2026-12-31",
        toDate: "2026-01-01",
      };
      const linkupFlash = directLinkupTool
        ? await callWithTimeout(directLinkupTool, linkupArgs)
        : await callWithTimeout("provider_call", { name: linkupTool, arguments: linkupArgs });
      const msg = textOf(linkupFlash, 0);
      const isPolicyDenial = /not allowed for this token|not available for this token|POLICY_BLOCKED/i.test(msg);
      const isAuthOrRateFault = /RATE_LIMITED|AUTH_OR_SECRET_ERROR|QUOTA_EXHAUSTED|POOL_EXHAUSTED|HTTP\s*(?:401|402|403|429)/i.test(msg);
      const isExpectedDateValidation = /fromDate|toDate|must not be after|\bdate\b/i.test(msg)
        && (/INVALID_ARGUMENT/i.test(msg) || /fromDate.*toDate|must not be after/i.test(msg));
      if (linkupFlash.isError !== true || isPolicyDenial || isAuthOrRateFault || !isExpectedDateValidation) {
        throw new Error(
          `Expected friend ${linkupTool}(depth=flash) to pass argument policy and hit local date-range validation, got: ${msg}`,
        );
      }
      friendPolicyChecked.linkupFlashAllowedByPolicy = true;
    }
  }

  console.log(JSON.stringify({
    connected: true,
    toolCount: tools.tools.length,
    warnings,
    poolStatusVisible,
    imageRoute: route ? `${route.provider}/${route.tool ?? "?"}` : null,
    imageItems,
    inputValidation: true,
    ...(friendPolicyChecked ? { friendPolicyChecked } : {}),
  }));
} finally {
  await client.close();
}
