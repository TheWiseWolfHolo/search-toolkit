#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseRouteHeader } from "../src/provenance.js";

const rawArgs = process.argv.slice(2);
const checkFriendPolicy = rawArgs.includes("--check-friend-policy");
const offlinePolicyOnly = rawArgs.includes("--offline-policy-only");
const positional = rawArgs.filter((arg) => !arg.startsWith("--"));
const endpoint = positional[0];
const tokenPath = positional[1];
if (!endpoint || !tokenPath) {
  throw new Error("Usage: smoke-http <http://host:port/mcp> <token-file> [--check-friend-policy] [--offline-policy-only]");
}

const token = readFileSync(tokenPath, "utf8").replace(/^\uFEFF/, "").trim();
if (!token) throw new Error("HTTP MCP token file is empty");

const TIMEOUT_MS = 30_000;
const client = new Client({ name: "search-toolkit-http-smoke", version: "0.5.0" });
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
    try {
      const parsed = JSON.parse(textOf(status, 0) || "{}") as Record<string, unknown>;
      warnings = Array.isArray(parsed.warnings) ? parsed.warnings.length : null;
    } catch {
      warnings = null;
    }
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

  let friendPolicyChecked: Record<string, boolean | null> | undefined;
  if (checkFriendPolicy) {
    friendPolicyChecked = { grokMaxDenied: null, linkupFlashAllowedByPolicy: null };
    if (!toolNames.has("grok_web_search")) {
      throw new Error("Expected friend policy token to expose grok_web_search");
    }
    const grokMax = await callWithTimeout("grok_web_search", {
      query: "policy smoke check",
      depth: "max",
    });
    const grokMsg = textOf(grokMax, 0);
    if (grokMax.isError !== true || !/not allowed for this token/i.test(grokMsg)) {
      throw new Error(`Expected friend grok_web_search(depth=max) denial, got: ${grokMsg}`);
    }
    friendPolicyChecked.grokMaxDenied = true;

    const linkupTool = toolNames.has("linkup_search")
      ? "linkup_search"
      : toolNames.has("linkup_linkup_search")
        ? "linkup_linkup_search"
        : undefined;
    if (linkupTool) {
      // Valid schema arguments pass AJV and policy checks, then trigger Linkup's local date-range validation with zero upstream quota spent.
      const linkupFlash = await callWithTimeout(linkupTool, {
        query: "policy smoke check",
        depth: "flash",
        fromDate: "2026-12-31",
        toDate: "2026-01-01",
      });
      const msg = textOf(linkupFlash, 0);
      if (linkupFlash.isError !== true || /not allowed for this token/i.test(msg)) {
        throw new Error(`Expected friend ${linkupTool}(depth=flash) to pass argument policy, got: ${msg}`);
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
