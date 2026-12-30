import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { REST_ADAPTER_NAMES } from "../src/rest/adapter-names.js";
import { loadAdapter } from "../src/rest/adapter-loader.js";

test("loadAdapter loads every registered REST adapter and preserves unknown-adapter errors", async () => {
  const brave = await loadAdapter("brave");
  assert.ok(brave.tools("brave").length > 0);
  await assert.rejects(() => loadAdapter("nonexistent_adapter"), {
    message: "Unknown REST adapter: nonexistent_adapter",
  });
  await assert.rejects(() => loadAdapter("toString"), {
    message: "Unknown REST adapter: toString",
  });
  assert.equal(REST_ADAPTER_NAMES.length, 21);
});

test("importing dist/src/toolkit.js and initializing a REST-only config skips unused adapters, AJV, and upstream MCP", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-lazy-load-"));
  const configPath = join(dir, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      brave: {
        enabled: true,
        auto: ["search"],
        keys: ["dummy-brave-key"],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  }));

  const toolkitUrl = new URL("../src/toolkit.js", import.meta.url).href;
  const hookSource = `
    let port;
    export function initialize(data) {
      port = data.port;
      port.on("message", (msg) => {
        if (msg === "__FLUSH__") port.postMessage("__FLUSHED__");
      });
    }
    export async function load(url, context, nextLoad) {
      port.postMessage(url);
      return nextLoad(url, context);
    }
  `;
  const hookUrl = `data:text/javascript;base64,${Buffer.from(hookSource, "utf8").toString("base64")}`;

  const script = `
    import { register } from "node:module";
    import { MessageChannel } from "node:worker_threads";

    const { port1, port2 } = new MessageChannel();
    const loaded = new Set();
    let flushResolve;
    port1.on("message", (msg) => {
      if (msg === "__FLUSHED__") {
        const resolve = flushResolve;
        flushResolve = undefined;
        resolve?.();
      } else {
        loaded.add(String(msg));
      }
    });
    const flush = () => new Promise((resolve) => {
      flushResolve = resolve;
      port1.postMessage("__FLUSH__");
    });

    register(${JSON.stringify(hookUrl)}, ${JSON.stringify(pathToFileURL(join(dir, "entry.mjs")).href)}, {
      data: { port: port2 },
      transferList: [port2],
    });

    const { SearchToolkit } = await import(${JSON.stringify(toolkitUrl)});
    const toolkit = new SearchToolkit(${JSON.stringify(configPath)}, { profile: "lean" });
    await toolkit.initialize();
    const tools = toolkit.listTools();
    await flush();
    const loadedAtStartup = [...loaded];

    await toolkit.callTool("search_pool_status", {});
    let invalidError = "";
    try {
      await toolkit.callTool("search_pool_status", { verbose: "not-a-boolean" });
    } catch (error) {
      invalidError = error instanceof Error ? error.message : String(error);
    }
    await flush();
    const loadedAfterValidation = [...loaded];

    await toolkit.close();
    port1.close();
    console.log(JSON.stringify({ toolCount: tools.length, loadedAtStartup, loadedAfterValidation, invalidError }));
  `;

  try {
    const raw = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const report = JSON.parse(raw.trim()) as {
      toolCount: number;
      loadedAtStartup: string[];
      loadedAfterValidation: string[];
      invalidError: string;
    };

    assert.equal(report.toolCount, 7);

    const startupProviderModules = report.loadedAtStartup.filter((url) => /\/dist\/src\/rest\/providers\/[^/]+\.js$/.test(url));
    assert.equal(startupProviderModules.length, 1, `Expected only brave adapter to load, got: ${startupProviderModules.join(", ")}`);
    assert.match(startupProviderModules[0]!, /\/dist\/src\/rest\/providers\/brave\.js$/);

    assert.equal(
      report.loadedAtStartup.some((url) => /\/dist\/src\/rest\/adapters\.js$/.test(url)),
      false,
      "Eager adapters registry dist/src/rest/adapters.js should not load at startup",
    );
    assert.equal(
      report.loadedAtStartup.some((url) => /\/dist\/src\/upstream\.js$/.test(url)),
      false,
      "dist/src/upstream.js should not load for REST-only config",
    );
    assert.equal(
      report.loadedAtStartup.some((url) => /\/validation\/ajv|\/node_modules\/ajv\//.test(url)),
      false,
      "AJV should not load before the first argument validation",
    );
    assert.equal(
      report.loadedAtStartup.some((url) => /\/@modelcontextprotocol\/sdk\/dist\/esm\/client\//.test(url)),
      false,
      "MCP client transports should not load for REST-only config",
    );

    assert.equal(
      report.loadedAfterValidation.some((url) => /\/validation\/ajv/.test(url)),
      true,
      "AJV should load lazily on the first tool argument validation",
    );
    assert.match(report.invalidError, /^Invalid arguments for search_pool_status:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
