import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultConfigPath, exampleConfigPath, loadBillingCredential, migrateConfig, normalizeConfig, parseLoopbackHushkeyUrl,
  readConfigFile, sanitizedConfig, validateConfig, validateConfigReport,
} from "../src/config.js";
import type { ToolkitConfig } from "../src/types.js";

function config(keys: string[]): ToolkitConfig {
  return {
    version: 2,
    statePath: "state.db",
    providers: {
      querit: {
        enabled: true,
        auto: ["search"],
        keys,
        integration: { kind: "rest", adapter: "querit" },
      },
    },
  };
}

test("validates a provider key pool", () => {
  assert.doesNotThrow(() => validateConfig(config(["one", "two"])));
});

test("rejects duplicate or blank keys", () => {
  assert.throws(() => validateConfig(config(["same", "same"])), /duplicates/);
  assert.throws(() => validateConfig(config(["ok", ""])), /blanks/);
});

test("validates provider tool policies", () => {
  const value = config(["one"]);
  const provider = value.providers.querit;
  assert.ok(provider);
  provider.toolPolicy = { allow: ["querit_search"], deny: ["legacy_tool"] };
  assert.doesNotThrow(() => validateConfig(value));
  provider.toolPolicy.allow = ["querit_search", "querit_search"];
  assert.throws(() => validateConfig(value), /toolPolicy\.allow contains duplicates/);
});

test("uses a non-virtualized shared config path on Windows", (t) => {
  if (process.platform !== "win32" || process.env.SEARCH_TOOLKIT_CONFIG) {
    t.skip("Windows default path check applies only on win32 without SEARCH_TOOLKIT_CONFIG");
    return;
  }
  assert.equal(defaultConfigPath(), resolve(homedir(), ".config/search-toolkit/providers.json"));
});

test("v1 configs load with automatic/manualOnly translated to capabilities", () => {
  const { config, notes } = normalizeConfig({
    version: 1,
    statePath: "state.db",
    providers: {
      brave: { enabled: true, automatic: true, keys: ["k"], integration: { kind: "rest", adapter: "brave" } },
      doubao: { enabled: true, automatic: true, manualOnly: true, keys: ["k"], integration: { kind: "rest", adapter: "doubao" } },
      exa: { enabled: true, automatic: true, keys: ["k"], integration: { kind: "remote_mcp", url: "https://example.com", auth: { kind: "none" } } },
      firecrawl: { enabled: true, automatic: false, keys: ["k"], integration: { kind: "stdio_mcp", command: "npx", args: [], envKey: "K" } },
      linkup: { enabled: true, automatic: false, keys: ["k"], integration: { kind: "remote_mcp", url: "https://example.com", auth: { kind: "none" } } },
    },
  });
  assert.equal(config.version, 2);
  assert.deepEqual(config.providers.brave?.auto, ["search", "images"]);
  assert.deepEqual(config.providers.doubao?.auto, []);
  assert.deepEqual(config.providers.exa?.auto, ["search", "images", "fetch"]);
  assert.deepEqual(config.providers.firecrawl?.auto, ["fetch"]);
  assert.deepEqual(config.providers.linkup?.auto, []);
  assert.ok(notes.some((note) => /v1 format/.test(note)));
});

test("v2 configs require explicit, valid auto capabilities", () => {
  const base = { version: 2, statePath: "state.db" };
  const brave = { enabled: true, keys: ["k"], integration: { kind: "rest", adapter: "brave" } };
  assert.throws(() => normalizeConfig({ ...base, providers: { brave } }), /auto must be an array/);
  assert.throws(() => normalizeConfig({ ...base, providers: { brave: { ...brave, auto: ["browse"] } } }), /auto must be an array/);
  assert.deepEqual(normalizeConfig({ ...base, providers: { brave: { ...brave, auto: ["search"] } } }).config.providers.brave?.auto, ["search"]);
});

test("migration drops options no adapter reads and keeps Grok's", () => {
  const raw = {
    version: 1,
    statePath: "state.db",
    providers: {
      serper: { enabled: true, automatic: true, keys: ["k"], integration: { kind: "rest", adapter: "serper" }, options: { gl: "", page: 1 } },
      grok: {
        enabled: true, automatic: false, keys: ["k"], integration: { kind: "rest", adapter: "grok" },
        options: { model: "grok-x", systemPrompt: "be brief", store: true, legacy: true },
      },
      bogus: { enabled: false, automatic: false, keys: [], integration: { kind: "rest", adapter: "jina" }, extra: 1 },
    },
  };
  const { document, changes } = migrateConfig(raw);
  const providers = document.providers as Record<string, Record<string, unknown>>;
  assert.equal(document.version, 2);
  assert.equal("options" in (providers.serper ?? {}), false);
  assert.deepEqual((providers.grok?.options as Record<string, unknown>).model, "grok-x");
  assert.equal((providers.grok?.options as Record<string, unknown>).store, true);
  assert.equal("extra" in (providers.bogus ?? {}), false);
  assert.ok(changes.some((change) => change.includes("serper.options")));
  assert.ok(changes.some((change) => change.includes("bogus.extra")));
  // The migrated document must itself be a valid, note-free v2 config.
  assert.deepEqual(normalizeConfig(document).notes.filter((note) => !note.startsWith("grok.options")), []);
});

test("the shipped example config is a clean v2 document", () => {
  const { config, notes } = normalizeConfig(readConfigFile(exampleConfigPath()));
  assert.deepEqual(notes, []);
  assert.equal(config.version, 2);
  assert.deepEqual(config.providers.doubao?.auto, []);
  assert.ok(config.providers.firecrawl?.auto.includes("fetch"));
  assert.equal(typeof config.providers.anysearch?.toolPolicy?.descriptions?.search, "string");
});

test("statePath expands ~/ and resolves relative paths against baseDir", () => {
  const base = {
    version: 2,
    providers: {
      brave: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "brave" } },
    },
  };
  const tildeLoaded = normalizeConfig({ ...base, statePath: "~/search-toolkit-test/state.db" });
  assert.equal(tildeLoaded.config.statePath, resolve(homedir(), "search-toolkit-test/state.db"));

  const baseDir = resolve(homedir(), "st-base-dir");
  const relLoaded = normalizeConfig({ ...base, statePath: "data/state.db" }, baseDir);
  assert.equal(relLoaded.config.statePath, resolve(baseDir, "data/state.db"));
});

test("rejects unknown toolPolicy keys and warns on unknown top-level config fields", () => {
  const withBadPolicy = {
    version: 2,
    statePath: "state.db",
    providers: {
      querit: {
        enabled: true,
        auto: ["search"],
        keys: ["k1"],
        integration: { kind: "rest", adapter: "querit" },
        toolPolicy: { allows: ["querit_search"] },
      },
    },
  };
  assert.throws(
    () => normalizeConfig(withBadPolicy),
    /toolPolicy\.allows is not a recognised field \(expected allow, deny, or descriptions\)/,
  );

  const withUnknownTop = {
    version: 2,
    statePath: "state.db",
    extraSetting: true,
    providers: {
      querit: { enabled: true, auto: ["search"], keys: ["k1"], integration: { kind: "rest", adapter: "querit" } },
    },
  };
  const { notes } = normalizeConfig(withUnknownTop);
  assert.ok(notes.some((note) => note.includes("config.extraSetting is not a recognised field")));
});

test("disabled providers allow blank placeholder keys while still rejecting duplicate non-blank keys", () => {
  const withBlanks = {
    version: 2,
    statePath: "state.db",
    providers: {
      brave: { enabled: false, auto: ["search"], keys: ["", "   "], integration: { kind: "rest", adapter: "brave" } },
    },
  };
  assert.doesNotThrow(() => normalizeConfig(withBlanks));

  const withDups = {
    version: 2,
    statePath: "state.db",
    providers: {
      brave: { enabled: false, auto: ["search"], keys: ["", "dup-key", "dup-key"], integration: { kind: "rest", adapter: "brave" } },
    },
  };
  assert.throws(() => normalizeConfig(withDups), /brave\.keys contains duplicates/);
});

test("migrateConfig preserves unresolvable env:/file: refs on enabled providers and keeps raw statePath", () => {
  const raw = {
    version: 1,
    statePath: "~/portable/state.db",
    providers: {
      brave: {
        enabled: true,
        automatic: true,
        keys: [
          "env:SEARCH_TOOLKIT_UNSET_PORTABLE_KEY_999",
          { key: "file:/nonexistent/portable-secret.txt", tier: "paid", label: "vault" },
        ],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  };
  const { document, changes } = migrateConfig(raw, resolve(homedir(), "some-dir"));
  assert.equal(document.version, 2);
  assert.equal(document.statePath, "~/portable/state.db");
  const providers = document.providers as Record<string, { keys: unknown[] }>;
  assert.deepEqual(providers.brave?.keys, [
    "env:SEARCH_TOOLKIT_UNSET_PORTABLE_KEY_999",
    { key: "file:/nonexistent/portable-secret.txt", tier: "paid", label: "vault" },
  ]);
  assert.ok(changes.length >= 1);
});

test("validates grok customUrl, cache bounds, and MCP integration settings", () => {
  const make = (overrides: Record<string, unknown>) => ({
    version: 2,
    statePath: "state.db",
    providers: {
      grok: { enabled: true, auto: [], keys: ["k1"], integration: { kind: "rest", adapter: "grok" } },
    },
    ...overrides,
  });

  assert.throws(
    () => normalizeConfig(make({
      providers: {
        grok: {
          enabled: true,
          auto: [],
          keys: ["k1"],
          integration: { kind: "rest", adapter: "grok" },
          options: { customUrl: "ftp://bad.example/v1" },
        },
      },
    })),
    /grok\.options\.customUrl must be a valid http\(s\) URL/,
  );
  assert.doesNotThrow(() => normalizeConfig(make({
    providers: {
      grok: {
        enabled: true,
        auto: [],
        keys: ["k1"],
        integration: { kind: "rest", adapter: "grok" },
        options: { customUrl: "https://api.x.ai/v1/responses" },
      },
    },
  })));

  assert.throws(() => normalizeConfig(make({ cache: { maxEntries: -1 } })), /cache\.maxEntries/);
  assert.throws(() => normalizeConfig(make({ cache: { maxTotalBytes: 2_000_000_000 } })), /cache\.maxTotalBytes/);

  assert.throws(
    () => normalizeConfig(make({
      providers: {
        exa: {
          enabled: true,
          auto: ["search"],
          keys: ["k1"],
          integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "bearer" }, headers: { "X-Bad": "a\nb" } },
        },
      },
    })),
    /must not contain newline/,
  );
  assert.throws(
    () => normalizeConfig(make({
      providers: {
        exa: {
          enabled: true,
          auto: ["search"],
          keys: ["k1"],
          integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "bearer" }, timeoutMs: 500 },
        },
      },
    })),
    /timeoutMs must be an integer from 1000 to 300000/,
  );
  assert.throws(
    () => normalizeConfig(make({
      providers: {
        fc: {
          enabled: true,
          auto: ["fetch"],
          keys: ["k1"],
          integration: { kind: "stdio_mcp", command: "node", args: [], envKey: "FC_KEY", idleTimeoutMs: -5 },
        },
      },
    })),
    /idleTimeoutMs must be an integer from 0 to 86400000/,
  );
  assert.throws(
    () => normalizeConfig(make({
      providers: {
        fc: {
          enabled: true,
          auto: ["fetch"],
          keys: ["k1"],
          integration: { kind: "stdio_mcp", command: "node", args: [], envKey: "FC_KEY", env: { BAD: 123 } },
        },
      },
    })),
    /integration\.env\.BAD must be a string/,
  );

  // direct_markdown.options.allowedPorts and tinyfish.options.{searchBaseUrl,fetchBaseUrl}
  const dmOk = normalizeConfig({
    version: 2,
    statePath: "state.db",
    providers: {
      direct_markdown: {
        enabled: true,
        auto: ["fetch"],
        keys: [],
        integration: { kind: "rest", adapter: "direct_markdown" },
        options: { allowedPorts: [8080, 8443] },
      },
      tinyfish: {
        enabled: true,
        auto: ["search", "fetch"],
        keys: ["tf-key"],
        integration: { kind: "rest", adapter: "tinyfish" },
        options: { searchBaseUrl: "https://search.tinyfish.example/v1", fetchBaseUrl: "https://fetch.tinyfish.example" },
      },
    },
  });
  assert.deepEqual(dmOk.notes, []);
  assert.deepEqual(dmOk.config.providers.direct_markdown?.options?.allowedPorts, [8080, 8443]);

  assert.throws(
    () => normalizeConfig({
      version: 2,
      statePath: "state.db",
      providers: {
        direct_markdown: {
          enabled: true,
          auto: ["fetch"],
          keys: [],
          integration: { kind: "rest", adapter: "direct_markdown" },
          options: { allowedPorts: [0] },
        },
      },
    }),
    /allowedPorts must be an array of integer ports from 1 to 65535/,
  );
  assert.throws(
    () => normalizeConfig({
      version: 2,
      statePath: "state.db",
      providers: {
        tinyfish: {
          enabled: true,
          auto: ["search"],
          keys: ["tf-key"],
          integration: { kind: "rest", adapter: "tinyfish" },
          options: { searchBaseUrl: "ftp://bad.example" },
        },
      },
    }),
    /tinyfish\.options\.searchBaseUrl must be a valid http\(s\) URL/,
  );
  assert.throws(
    () => normalizeConfig({
      version: 2,
      statePath: "state.db",
      providers: {
        tinyfish: {
          enabled: true,
          auto: ["fetch"],
          keys: ["tf-key"],
          integration: { kind: "rest", adapter: "tinyfish" },
          options: { fetchBaseUrl: "not-a-url" },
        },
      },
    }),
    /tinyfish\.options\.fetchBaseUrl must be a valid http\(s\) URL/,
  );
});

test("billingAccounts validates provider support, account names, and secret refs while preserving refs in migration and redacting sanitizedConfig", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-billing-cfg-"));
  const secretFile = join(dir, "parallel-admin.key");
  writeFileSync(secretFile, "par-billing-secret-value\n");
  const envName = "SEARCH_TOOLKIT_TEST_EXA_BILLING_KEY";
  const prevEnv = process.env[envName];
  process.env[envName] = "exa-billing-secret-value";
  try {
    const raw = {
      version: 2,
      statePath: "state.db",
      providers: {
        exa: {
          enabled: true,
          auto: ["search"],
          keys: ["exa-search-key"],
          billingAccounts: { main_team: `env:${envName}` },
          integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "query", name: "exaApiKey" } },
        },
        parallel: {
          enabled: true,
          auto: ["search"],
          keys: ["par-search-key"],
          billingAccounts: { "corp-1": "file:parallel-admin.key" },
          integration: { kind: "rest", adapter: "parallel" },
        },
      },
    };
    const { config, notes } = normalizeConfig(raw, dir);
    assert.deepEqual(notes, []);
    assert.deepEqual(config.providers.exa?.billingAccounts, { main_team: `env:${envName}` });
    assert.deepEqual(config.providers.parallel?.billingAccounts, { "corp-1": "file:parallel-admin.key" });
    assert.equal(config.providers.parallel?.billingBaseDir, dir);

    assert.equal(loadBillingCredential(config.providers.exa!, "main_team", `env:${envName}`), "exa-billing-secret-value");
    assert.equal(loadBillingCredential(config.providers.parallel!, "corp-1", "file:parallel-admin.key"), "par-billing-secret-value");

    // migrateConfig preserves billingAccounts refs without resolving them.
    const migrated = migrateConfig(raw, dir).document as {
      providers: { exa: { billingAccounts?: Record<string, string> }; parallel: { billingAccounts?: Record<string, string> } };
    };
    assert.deepEqual(migrated.providers.exa.billingAccounts, { main_team: `env:${envName}` });
    assert.deepEqual(migrated.providers.parallel.billingAccounts, { "corp-1": "file:parallel-admin.key" });

    // sanitizedConfig exposes account names only, never refs or resolved values.
    const summary = sanitizedConfig(config) as {
      providers: { exa: { billingAccounts?: string[] }; parallel: { billingAccounts?: string[] } };
    };
    assert.deepEqual(summary.providers.exa.billingAccounts, ["main_team"]);
    assert.deepEqual(summary.providers.parallel.billingAccounts, ["corp-1"]);
    const serialized = JSON.stringify(summary);
    assert.ok(!serialized.includes("exa-billing-secret-value") && !serialized.includes("par-billing-secret-value"));
    assert.ok(!serialized.includes(envName) && !serialized.includes("parallel-admin.key"));

    // Unsupported provider rejected.
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        providers: {
          brave: {
            enabled: true,
            auto: ["search"],
            keys: ["b-key"],
            billingAccounts: { main: `env:${envName}` },
            integration: { kind: "rest", adapter: "brave" },
          },
        },
      }),
      /brave\.billingAccounts is supported by Exa and Parallel/,
    );

    // Invalid account name regex rejected.
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        providers: {
          exa: {
            enabled: true,
            auto: ["search"],
            keys: ["e-key"],
            billingAccounts: { "bad name!": `env:${envName}` },
            integration: { kind: "remote_mcp", url: "https://mcp.exa.ai/mcp", auth: { kind: "bearer" } },
          },
        },
      }),
      /exa\.billingAccounts\.bad name! must be an env:, file:, or hushkey: reference/,
    );

    // Non-string reference rejected.
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        providers: {
          parallel: {
            enabled: true,
            auto: ["search"],
            keys: ["p-key"],
            billingAccounts: { main: 123 },
            integration: { kind: "rest", adapter: "parallel" },
          },
        },
      }),
      /parallel\.billingAccounts\.main must be an env:, file:, or hushkey: reference/,
    );

    // Plaintext credential rejected (must be env: or file:).
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        providers: {
          parallel: {
            enabled: true,
            auto: ["search"],
            keys: ["p-key"],
            billingAccounts: { main: "plaintext-admin-secret" },
            integration: { kind: "rest", adapter: "parallel" },
          },
        },
      }),
      /parallel\.billingAccounts\.main must be an env:, file:, or hushkey: reference/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env[envName];
    else process.env[envName] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keyless REST adapters (tavily_keyless and direct_markdown) allow empty keys and reject non-empty keys", () => {
  for (const adapter of ["tavily_keyless", "direct_markdown"] as const) {
    assert.doesNotThrow(() => normalizeConfig({
      version: 2,
      statePath: "state.db",
      providers: {
        [adapter]: {
          enabled: true,
          auto: ["fetch"],
          keys: [],
          integration: { kind: "rest", adapter },
        },
      },
    }));
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        providers: {
          [adapter]: {
            enabled: true,
            auto: ["fetch"],
            keys: ["unexpected-key"],
            integration: { kind: "rest", adapter },
          },
        },
      }),
      new RegExp(`${adapter}\\.keys must be empty for keyless REST adapter ${adapter}`),
    );
  }
});

test("offline config lint collects errors and warnings without resolving secret references", () => {
  const report = validateConfigReport({
    version: 2, cache: { enabled: 1, maxEntries: -1, other: true },
    shaping: { extra: true }, routing: { allowancePolicy: "no" }, secrets: { hushkeyTokenFile: "relative", hushkeyFallback: "remote" },
    providers: { grok: { enabled: true, auto: ["search"], keys: ["hushkey:DEMO", { key: "offline-value", renewable: 1 }],
      integration: { kind: "rest", adapter: "grok", extra: true } } },
  });
  for (const path of ["statePath", "cache.enabled", "cache.maxEntries", "routing.allowancePolicy", "secrets.hushkeyFallback",
    "secrets.hushkeyTokenFile", "providers.grok.auto", "providers.grok.keys[1]"]) {
    assert.ok(report.errors.some((error) => error.startsWith("$." + path)), path);
  }
  for (const field of ["cache.other", "shaping.extra", "integration.extra", "plaintext", "hushkeyCli"]) {
    assert.ok(report.warnings.some((warning) => warning.includes(field)), field);
  }
  assert.doesNotMatch(JSON.stringify(report), /offline-value/);
});

test("UTF-8 BOM is removed from config and file references and renewable survives migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-config-bom-"));
  try {
    const path = join(dir, "config.json");
    const raw = config([]);
    writeFileSync(join(dir, "key"), "\uFEFFsample-value\n");
    writeFileSync(path, "\uFEFF" + JSON.stringify({
      ...raw, routing: { allowancePolicy: "off" }, secrets: { hushkeyFallback: "none" },
      providers: { querit: { ...raw.providers.querit, keys: [{ key: "file:key", renewable: false }] } },
    }));
    const { config: loaded } = normalizeConfig(readConfigFile(path), dir);
    assert.deepEqual(loaded.providers.querit?.keys, ["sample-value"]);
    assert.equal(loaded.providers.querit?.keyMeta?.[0]?.renewable, false);
    assert.match(JSON.stringify(migrateConfig(readConfigFile(path)).document), /"renewable":false/);
    assert.doesNotMatch(JSON.stringify(sanitizedConfig(loaded)), /sample-value|file:key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseLoopbackHushkeyUrl and offline config validation reject query parameters and fragments", () => {
  assert.equal(parseLoopbackHushkeyUrl("http://127.0.0.1:18488/mcp").href, "http://127.0.0.1:18488/mcp");
  for (const badUrl of [
    "http://127.0.0.1:18488/mcp?token=abc",
    "http://localhost:18488/mcp#frag",
    "http://[::1]:18488/mcp?a=1#b",
    "http://127.0.0.1:18488/mcp?",
    "http://127.0.0.1:18488/mcp#",
  ]) {
    assert.throws(() => parseLoopbackHushkeyUrl(badUrl), /query parameters or a fragment/);
    assert.throws(
      () => normalizeConfig({
        version: 2,
        statePath: "state.db",
        secrets: { hushkeyUrl: badUrl },
        providers: {},
      }),
      /query parameters or a fragment/,
    );
    const report = validateConfigReport({
      version: 2,
      statePath: "state.db",
      secrets: { hushkeyUrl: badUrl },
      providers: {},
    });
    assert.ok(
      report.errors.some((err) => err.startsWith("$.secrets.hushkeyUrl:") && /query parameters or a fragment/.test(err)),
      `Expected validateConfigReport error for ${badUrl}, got: ${JSON.stringify(report.errors)}`,
    );
  }
});
