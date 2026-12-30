import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { BlockList, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { cacheKey, ResultCache } from "../src/cache.js";
import {
  abortError, classifyFailure, HttpError, InvalidRequestError, isAbortError,
  shouldFailoverProvider, TargetPageError, ToolResultError, type ToolIntent,
} from "../src/errors.js";
import { focusExcerpt } from "../src/excerpt.js";
import { createSearchToolkitHttpApp, parseHttpTokenPolicies, type HttpTokenPolicy } from "../src/http.js";
import { failureFlags } from "../src/keys.js";
import { canonicalUrl, mergeItems } from "../src/merge.js";
import { clearKnownSecretsForTest, redact } from "../src/provenance.js";
import { isPrivateIp } from "../src/rest/providers/direct-markdown.js";
import { keyFingerprint, RotationStore } from "../src/rotation.js";
import { createProtocolServer } from "../src/server-factory.js";
import { safeSlice } from "../src/shape.js";
import { SearchToolkit } from "../src/toolkit.js";
import type { KeySelection, KeyStrategy, RoutingPreset } from "../src/types.js";
import { cleanDomains } from "../src/url-utils.js";

const seed = Number(process.env.SEARCH_TOOLKIT_PROP_SEED ?? 0x5ea2_c032);

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function randomSource() {
  const next = mulberry32(seed);
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(values: readonly T[]) => values[int(values.length)]!;
  const coin = () => next() < 0.5;
  const shuffle = <T>(values: readonly T[]) => {
    const output = [...values];
    for (let index = output.length - 1; index > 0; index -= 1) {
      const other = int(index + 1);
      [output[index], output[other]] = [output[other]!, output[index]!];
    }
    return output;
  };
  return { int, pick, coin, shuffle };
}

type Random = ReturnType<typeof randomSource>;

function property(
  name: string,
  run: (t: TestContext, random: Random, sample: (input: unknown) => void) => void | Promise<void>,
): void {
  test(name, async (t) => {
    let input: unknown = null;
    try {
      assert.ok(Number.isSafeInteger(seed), "SEARCH_TOOLKIT_PROP_SEED must be an integer");
      await run(t, randomSource(), (value) => { input = value; });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      assert.fail(`SEARCH_TOOLKIT_PROP_SEED=${seed}; input=${JSON.stringify(input)}\n${detail}`);
    }
  });
}

property("failure matrix preserves cancellation, key attribution, and retry guarantees", (_t, _random, sample) => {
  const statuses = [undefined, 400, 401, 402, 403, 404, 408, 410, 422, 425, 429, 432, 433, 434, 451, 500, 502, 503];
  const bodies = {
    generic: "provider returned an error",
    quota: "insufficient credits",
    planLimit: "not allowed for free accounts",
    policyBlock: "blocked by safety policy",
    targetPage: "page unreadable",
    authKey: "invalid API key",
    rateLimit: "API key rate limit",
  };
  const intents: ToolIntent[] = ["search", "fetch", "other"];
  const genericKinds = {
    400: "invalid_request", 401: "key_auth", 402: "quota_exhausted", 403: "key_auth", 404: "invalid_request",
    408: "timeout", 410: "transient_upstream", 422: "invalid_request", 425: "transient_upstream", 429: "rate_limit",
    432: "account_exhausted", 433: "account_exhausted", 434: "shared_rate_limit", 451: "policy_block",
    500: "transient_upstream", 502: "transient_upstream", 503: "transient_upstream",
  } as Record<number, ReturnType<typeof classifyFailure>["kind"]>;
  const quiet = { benchKey: false, retryNextKey: false, failoverProvider: false, penalizeProvider: false };
  const actions = ({ benchKey, retryNextKey, failoverProvider, penalizeProvider }: ReturnType<typeof classifyFailure>) =>
    ({ benchKey, retryNextKey, failoverProvider, penalizeProvider });
  const active = new AbortController().signal;
  const cancelled = AbortSignal.abort();
  for (const status of statuses) {
    for (const [bodyClass, text] of Object.entries(bodies)) {
      const error = bodyClass === "targetPage" ? new TargetPageError(text, status)
        : status === undefined ? new ToolResultError(text, [])
          : new HttpError(text, status);
      for (const intent of intents) {
        for (const idempotent of [true, false]) {
          for (const callerAborted of [false, true]) {
            sample({ status: status ?? null, bodyClass, intent, idempotent, callerAborted });
            const signal = callerAborted ? cancelled : active;
            const context = { signal, intent, idempotent };
            const classified = classifyFailure(error, context);
            const flags = failureFlags(error, context);
            assert.equal(isAbortError(error, signal), callerAborted);
            assert.equal(classified.retryNextKey, classified.maxKeyRetries > 0);
            assert.equal(shouldFailoverProvider(error), classifyFailure(error).failoverProvider);
            if (!callerAborted && bodyClass === "generic") {
              assert.equal(classified.kind, status === undefined ? "tool_error" : genericKinds[status]);
              assert.equal(classified.failoverProvider, idempotent && status !== undefined && ![400, 404, 410, 422, 451].includes(status));
            }
            if (classified.kind === "quota_exhausted" || classified.kind === "account_exhausted") assert.deepEqual(flags, { exhausted: true });
            if (classified.kind === "plan_limit") assert.deepEqual(flags, { planLimit: true });
            if (callerAborted) {
              assert.equal(classified.kind, "caller_abort");
              assert.deepEqual(actions(classified), quiet);
              assert.deepEqual(flags, {});
            } else if (classified.kind === "shared_rate_limit") {
              assert.equal(classified.benchKey, false);
              assert.equal(classified.retryNextKey, false);
              assert.deepEqual(flags, { nonKeyError: true });
            } else if ((bodyClass === "policyBlock" && status === 403) || (bodyClass !== "targetPage" && status === 451)) {
              assert.equal(classified.kind, "policy_block");
              assert.deepEqual(actions(classified), quiet);
              assert.deepEqual(flags, { nonKeyError: true });
              assert.equal(shouldFailoverProvider(error), false);
            } else if (bodyClass !== "targetPage" && status === 433) {
              assert.equal(classified.kind, "account_exhausted");
              assert.equal(classified.benchKey, true);
              assert.equal(classified.retryNextKey, false);
              assert.equal(classified.failoverProvider, idempotent);
              assert.deepEqual(flags, { exhausted: true });
            } else if (error instanceof TargetPageError) {
              assert.equal(classified.kind, "target_page");
              const terminal = status !== undefined && [401, 403, 404, 410, 429, 451].includes(status);
              assert.deepEqual(actions(classified), { ...quiet, failoverProvider: idempotent && !terminal });
              assert.deepEqual(flags, { nonKeyError: true });
            } else if (status !== undefined && status >= 500 && !idempotent) {
              assert.equal(classified.retryNextKey, false);
            }
          }
        }
      }
    }
  }
  for (const intent of intents) {
    sample({ error: "InvalidRequestError", intent });
    const error = new InvalidRequestError("Invalid request");
    assert.equal(classifyFailure(error, { intent, signal: active }).kind, "invalid_request");
    assert.deepEqual(actions(classifyFailure(error, { intent, signal: active })), quiet);
    assert.deepEqual(failureFlags(error, { intent }), { nonKeyError: true });
    assert.equal(shouldFailoverProvider(error), false);

    sample({ error: "internal AbortError", intent });
    const internalAbort = abortError("provider stopped waiting");
    assert.equal(isAbortError(internalAbort, active), false);
    assert.equal(classifyFailure(internalAbort, { intent, signal: active }).failoverProvider, true);
    for (const message of ["socket hang up", "fetch failed", "connection closed", "ECONNRESET"]) {
      sample({ error: message, intent, idempotent: false });
      const failure = classifyFailure(new Error(message), { intent, signal: active, idempotent: false });
      assert.equal(failure.retryNextKey, false);
      assert.equal(failure.failoverProvider, false);
      assert.equal(classifyFailure(new Error(message), { intent, signal: active, idempotent: true }).failoverProvider, true);
    }
  }
});

type Slot = {
  status: "healthy" | "exhausted" | "cooldown" | "disabled";
  cooldown_until: number | null;
  strikes: number;
  last_penalty_at: number | null;
  probe_until: number | null;
  health_version: number;
  health_changed_at: number | null;
  quota_checked_at: number | null;
  last_success_at: number | null;
};
const healthySlot = (): Slot => ({
  status: "healthy", cooldown_until: null, strikes: 0, last_penalty_at: null, probe_until: null,
  health_version: 0, health_changed_at: null, quota_checked_at: null, last_success_at: null,
});
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const testPenalties = {
  429: { status: "cooldown", windows: [MINUTE, 5 * MINUTE, 15 * MINUTE] },
  401: { status: "disabled", windows: [HOUR, 6 * HOUR, 24 * HOUR] },
  402: { status: "exhausted", windows: [30 * MINUTE, 6 * HOUR, 24 * HOUR] },
} as const;

property("rotation agrees with a seeded state machine across all strategies", (t, random, sample) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const store = new RotationStore(":memory:");
  t.after(() => store.close());
  const read = store.database().prepare(
    "SELECT status, cooldown_until, strikes, last_penalty_at, probe_until, health_version, health_changed_at, quota_checked_at, last_success_at FROM key_state WHERE provider = ? AND fp = ?",
  );
  function changeHealth(row: Slot, status: Slot["status"]) {
    row.health_version += 1;
    row.health_changed_at = now;
    row.probe_until = null;
    row.status = status;
    if (status === "healthy") {
      row.cooldown_until = null;
      row.strikes = 0;
    }
  }
  const keys = ["test-slot-1", "test-slot-2", "test-slot-3", "test-slot-4"];
  const strategies: KeyStrategy[] = ["round_robin", "sticky", "drain"];
  for (const strategy of strategies) {
    const provider = `property-${strategy}`;
    const model = keys.map(healthySlot);
    const slots = keys.map((_, index) => index);
    const selections: KeySelection[] = keys.map((key, slot) => ({ provider, slot, key, fingerprint: keyFingerprint(key), masked: "test" }));
    const leases: KeySelection[] = [];
    let cursor = 0;
    const recordKinds = ["success", "preserveExhausted", "rate", "auth", "quota", "upstream", "nonKeyError", "planLimit"] as const;
    const coverage = { stalePositive: 0, onlyRecovering: 0, canaryLeases: 0 };
    // Exhaustion waits behind healthy keys in round-robin/sticky; use an expired 429 for the shared canary case.
    const setup = ["record", "quota", "clock", "select", "record", "clock", "select", "release", "clock", "record"];
    for (let step = 0; step < 180; step += 1) {
      const op = setup[step] ?? random.pick(["select", "select", "record", "record", "quota", "quotaAuth", "release", "reset", "clock"]);
      const slot = step < setup.length ? 0 : random.pick(slots);
      const state = model[slot]!;
      const selection = selections[slot]!;
      const before = { ...state };
      sample({ strategy, step, op, slot, now, before });

      if (op === "select") {
        const allowExhausted = step >= setup.length && random.coin();
        const eligible = step === 3 ? [0] : step === 6 ? [0, 1] : random.coin() ? undefined : slots.filter(() => random.coin());
        const exclude = step >= setup.length ? slots.filter(() => random.int(5) === 0) : [];
        const candidates = (eligible ?? slots).filter((index) => {
          const row = model[index]!;
          return !exclude.includes(index) && ((allowExhausted && row.status === "exhausted")
            || Math.max(row.cooldown_until ?? 0, row.probe_until ?? 0) <= now);
        });
        const ranked = strategy === "drain" ? [...candidates] : candidates.toSorted((left, right) => {
          const priority = (index: number) => Number(!allowExhausted && model[index]!.status === "exhausted") * keys.length
            + (index + keys.length - cursor) % keys.length;
          return priority(left) - priority(right);
        });
        const expected = ranked[0];
        const opts = { strategy, allowExhausted, exclude: new Set(exclude), ...(eligible ? { eligible } : {}) };
        sample({ strategy, step, op, now, eligible, exclude, allowExhausted, cursor, model: model.map((row) => ({ ...row })) });
        if (expected === undefined) {
          assert.throws(() => store.select(provider, keys, opts), /no healthy key slots/);
        } else {
          const chosen = store.select(provider, keys, opts);
          const selected = model[expected]!;
          assert.equal(chosen.slot, expected);
          assert.ok((selected.cooldown_until ?? 0) <= now || (allowExhausted && selected.status === "exhausted"));
          const recovering = selected.status !== "healthy" && !(allowExhausted && selected.status === "exhausted");
          const lease = recovering ? now + 30_000 : undefined;
          assert.equal(chosen.probeUntil, lease);
          if (recovering && candidates.length === 1) coverage.onlyRecovering += 1;
          if (lease !== undefined) {
            coverage.canaryLeases += 1;
            selected.probe_until = lease;
            selected.health_version += 1;
            leases.push(chosen);
          }
          assert.equal(chosen.healthVersion, selected.health_version);
          if (!eligible || eligible.length === keys.length) {
            if (strategy === "sticky") cursor = expected;
            if (strategy === "round_robin") cursor = (expected + 1) % keys.length;
          }
        }
      } else if (op === "record" || op === "quotaAuth") {
        const kind = step === 0 ? "quota" : step === 4 ? "rate" : step === 9 ? "nonKeyError" : random.pick(recordKinds);
        const status = op === "quotaAuth" ? random.pick([401, 402, 500] as const)
          : kind === "rate" ? 429 : kind === "auth" ? 401 : kind === "quota" ? 402 : 500;
        const ok = op === "record" && (kind === "success" || kind === "preserveExhausted");
        const nonKeyError = op === "record" && kind === "nonKeyError";
        const planLimit = op === "record" && kind === "planLimit";
        sample({ strategy, step, op, kind, slot, status, now, before });
        if (op === "quotaAuth") store.recordQuotaAuthError(provider, selection.key, status, "advisory billing error");
        else store.record(selection, { ok, latencyMs: 1, httpStatus: status, planLimit, nonKeyError, preserveExhausted: kind === "preserveExhausted" });

        if (ok) state.last_success_at = now;
        if (!nonKeyError && now - (state.last_penalty_at ?? now) > 24 * HOUR) state.strikes = 0;
        if (ok && !(kind === "preserveExhausted" && before.status === "exhausted")) {
          if (before.status !== "healthy") changeHealth(state, "healthy");
        } else if (status !== 500) {
          const penalty = testPenalties[status];
          const until = now + penalty.windows[Math.min(state.strikes, 2)]!;
          const severity = { healthy: 0, cooldown: 1, exhausted: 2, disabled: 3 };
          if ((before.cooldown_until ?? 0) <= now || severity[penalty.status] >= severity[before.status]) {
            changeHealth(state, penalty.status);
            state.strikes += 1;
            state.cooldown_until = Math.max(before.cooldown_until ?? 0, until);
            state.last_penalty_at = now;
          }
        }
      } else if (op === "quota") {
        const remaining = step === 1 ? 1 : random.coin() ? 0 : random.int(50) + 1;
        const exhaustOnZero = random.coin();
        const preserveStatusOnPositive = step !== 1 && random.coin();
        const readStartedAt = (before.last_penalty_at ?? now) + (step === 1 || random.coin() ? -1 : 1);
        sample({ strategy, step, op, slot, now, before, remaining, exhaustOnZero, preserveStatusOnPositive, readStartedAt });
        store.recordQuota(provider, selection.key, remaining, { exhaustOnZero, preserveStatusOnPositive, readStartedAt });
        const checkedAt = Math.min(readStartedAt, now);
        const current = checkedAt >= Math.max(before.health_changed_at ?? 0, before.quota_checked_at ?? 0);
        state.quota_checked_at = Math.max(before.quota_checked_at ?? 0, checkedAt);
        if (remaining === 0 && exhaustOnZero && current && checkedAt >= (before.last_success_at ?? 0) && (before.status === "healthy" || before.status === "exhausted")) {
          changeHealth(state, "exhausted");
          state.cooldown_until = Math.max(before.cooldown_until ?? 0, now + 6 * HOUR);
          state.last_penalty_at = now;
          state.strikes = Math.max(1, before.strikes);
        } else if (remaining > 0 && before.status === "exhausted" && !preserveStatusOnPositive) {
          if (current) {
            changeHealth(state, "healthy");
          } else {
            coverage.stalePositive += 1;
          }
        }
      } else if (op === "release") {
        const lease = leases.length ? random.pick(leases) : selection;
        store.releaseProbeLease(lease);
        const row = model[lease.slot]!;
        if (row.probe_until === lease.probeUntil && row.health_version === lease.healthVersion) {
          row.probe_until = null;
          row.health_version += 1;
        }
      } else if (op === "reset") {
        const resetSlot = random.coin() ? slot : undefined;
        store.reset(provider, keys, resetSlot);
        for (const index of resetSlot === undefined ? slots : [resetSlot]) {
          const row = model[index]!;
          if (row.status !== "healthy" || row.probe_until !== null || row.cooldown_until !== null || row.strikes > 0) {
            changeHealth(row, "healthy");
          }
        }
      } else {
        now += step === 2 ? HOUR : step === 5 ? 6 * MINUTE : step === 8 ? 25 * HOUR : random.pick([1, 30_001, MINUTE, HOUR, 25 * HOUR]);
      }
      for (const entry of selections) {
        const row = read.get(provider, entry.fingerprint);
        assert.deepEqual(row ? { ...row } : healthySlot(), model[entry.slot], `slot ${entry.slot}`);
      }
      assert.equal(store.status(provider, keys).nextSlot, cursor);
    }
    sample({ strategy, coverage });
    assert.ok(Object.values(coverage).every((count) => count > 0));
  }
});

type Cidr = readonly [string, number];
const reservedIpv4: readonly Cidr[] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const reservedIpv6: readonly Cidr[] = [
  ["::", 128], ["::1", 128], ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  // The direct reader intentionally blocks the whole enclosing NAT64 prefix.
  ["64:ff9b::", 32], ["100::", 64], ["2001::", 32], ["2001:2::", 48], ["2001:10::", 28],
  ["2001:20::", 28], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
];

function randomizedPrefix(prefix: number[], width: number, bits: number, random: Random): number[] {
  return prefix.map((part, index) => {
    const hostBits = width - Math.min(width, Math.max(0, bits - index * width));
    const space = 2 ** hostBits;
    return part - (part % space) + random.int(space);
  });
}

property("private IP detection agrees with BlockList across address families and spellings", (_t, random, sample) => {
  const ipv4 = new BlockList();
  const ipv6 = new BlockList();
  for (const [address, prefix] of reservedIpv4) ipv4.addSubnet(address, prefix, "ipv4");
  for (const [address, prefix] of reservedIpv6) ipv6.addSubnet(address, prefix, "ipv6");
  const toV4 = (parts: number[]) => parts.join(".");
  const toV6 = (parts: number[]) => parts.map((part) => part.toString(16)).join(":");
  function compare(address: string, expected: boolean, embedded?: string): void {
    const withCase = random.coin() ? address.toUpperCase() : address;
    const input = random.coin() ? `[${withCase}]` : withCase;
    sample({ address: input, embedded, expected });
    assert.equal(isPrivateIp(input), expected);
  }
  for (let index = 0; index < 180; index += 1) {
    const [network4, width4] = reservedIpv4[index % reservedIpv4.length]!;
    const octets = index % 2 === 0 ? randomizedPrefix(network4.split(".").map(Number), 8, width4, random)
      : Array.from({ length: 4 }, () => random.int(256));
    const address = toV4(octets);
    const deniedV4 = ipv4.check(address, "ipv4");
    const hex = toV6([octets[0]! * 256 + octets[1]!, octets[2]! * 256 + octets[3]!]);
    compare(address, deniedV4);
    compare(`::ffff:${address}`, ipv4.check(`::ffff:${address}`, "ipv6"), address);
    compare(`::ffff:${hex}`, deniedV4, address);
    // Deprecated RFC 4291 IPv4-compatible ::/96 addresses are always treated as non-public.
    compare(`::${random.coin() ? address : hex}`, true, address);
    compare(`2002:${hex}::${random.int(0x10000).toString(16)}`, deniedV4, address);

    // Expand the fixture prefix before varying its host bits.
    const [network6, width6] = reservedIpv6[index % reservedIpv6.length]!;
    const [left, right] = network6.split("::") as [string, string];
    const head = left ? left.split(":").map((part) => Number.parseInt(part, 16)) : [];
    const tail = right ? right.split(":").map((part) => Number.parseInt(part, 16)) : [];
    const base = [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
    const local = toV6(randomizedPrefix(base, 16, width6, random));
    compare(local, ipv6.check(local, "ipv6"));
    const publicNetwork = random.pick([0x2606, 0x2620, 0x2a00, 0x2400]);
    const global = toV6([publicNetwork, ...Array.from({ length: 7 }, () => random.int(0x10000))]);
    compare(global, ipv6.check(global, "ipv6"));
  }
});

const braveProvider = { enabled: true, auto: ["search"], keys: ["fixture-brave-key"], integration: { kind: "rest", adapter: "brave" } };
const deepseekProvider = { enabled: true, auto: ["fetch"], keys: ["fixture-deepseek-key"], integration: { kind: "rest", adapter: "deepseek" } };
const grokProvider = { enabled: true, auto: [], keys: ["fixture-grok-key"], integration: { kind: "rest", adapter: "grok" } };
const presets: RoutingPreset[] = ["economy", "balanced", "quality", "thorough"];
const pageText = "This readable document explains the example in a complete paragraph with enough detail for the offline fetch check.";
const braveResponse = () => Response.json({ web: { results: [{
  url: "https://docs.example.com/guide", title: "Example guide", description: pageText,
}] } });
const jsonResult = (value: unknown) => value as { isError?: boolean; content?: Array<{ text?: string }> };
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function configFixture() {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-property-"));
  const path = join(directory, "providers.json");
  return {
    path,
    write: (providers: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
      writeFileSync(path, JSON.stringify({ version: 2, statePath: join(directory, "state.db"), providers, ...overrides }));
    },
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

type HttpRuntime = ReturnType<typeof createSearchToolkitHttpApp>;
async function listen(runtime: HttpRuntime) {
  const listener = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    listener.once("listening", resolve);
    listener.once("error", reject);
  });
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  return {
    base,
    listener,
    stop: () => new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
      listener.closeAllConnections();
    }),
  };
}

const initParams = {
  protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "seeded-property", version: "1.0.0" },
};
type RpcReply = { result?: unknown; error?: { message?: string } };

async function rpc(
  base: string,
  token: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  options: { signal?: AbortSignal; session?: string } = {},
) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(options.session ? { "MCP-Session-Id": options.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await response.text();
  const payload = body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6) ?? body;
  return { status: response.status, session: response.headers.get("MCP-Session-Id"), reply: JSON.parse(payload) as RpcReply };
}

async function checkTokenPolicies(
  t: TestContext, random: Random, sample: (input: unknown) => void, serverPreset: "quality" | "thorough",
): Promise<void> {
  const trials = Array.from({ length: 44 }, (_, index) => {
    const token = `property-token-${index}`;
    const name = (["search_auto", "fetch_auto", "grok_x_search", "provider_call"] as const)[index % 4]!;
    const target = name === "provider_call" ? "grok_x_search" : name;
    const policy: HttpTokenPolicy = {
      hash: sha256(token),
      role: random.pick(["owner", "client"]),
      profile: index < 8 ? "curated" : random.pick(["full", "curated", "lean"]),
      ...(index >= 8 && random.coin() ? { routingPreset: random.pick(presets) } : {}),
      ...(index >= 8 && random.coin() ? { tools: ["search_auto", "fetch_auto", "grok_x_search", "provider_call"].filter(() => random.int(4) > 0) } : {}),
    };
    const args: Record<string, unknown> = target === "fetch_auto"
      ? { url: `https://docs.example.com/${index}` }
      : { query: `offline property ${index}` };
    const globalQuality = index === 0 ? ["balanced"] : random.pick([["balanced"], ["max"], ["balanced", "max"]]);
    const scopedCrossCheck = random.pick([["true"], ["false"], ["true", "false"]]);
    const globalDepth = index === 2 ? ["deep"] : random.pick([["fast"], ["deep"], ["max"], ["fast", "deep", "max"]]);
    const scopedDepth = index === 3 ? ["max"] : random.pick([["fast"], ["deep", "max"], ["fast", "deep", "max"]]);
    if (index >= 8 && random.coin() && target !== "grok_x_search") args.quality = random.pick(["balanced", "max"]);
    if (index >= 8 && random.coin() && target === "search_auto") args.crossCheck = random.coin();
    if (index >= 8 && random.coin() && target === "grok_x_search") args.depth = random.pick(["fast", "deep", "max"]);

    // Four passing controls, and separate omissions for server quality, scoped crossCheck, and direct/gateway depth.
    if (index >= 4 && index < 8) {
      if (target === "grok_x_search") args.depth = "fast";
      else args.quality = "balanced";
      if (target === "search_auto") args.crossCheck = false;
    } else {
      if (target !== "grok_x_search") policy.allowedArgumentValues = { quality: globalQuality };
      if (target === "search_auto") policy.allowedToolArguments = { search_auto: { crossCheck: scopedCrossCheck } };
      if (target === "grok_x_search") {
        policy.allowedArgumentValues = { depth: index === 3 ? ["fast"] : globalDepth };
        policy.allowedToolArguments = { [random.pick(["grok_x_search", "grok_*"])]: { depth: scopedDepth } };
      }
    }
    return { token, name, target, policy, args };
  });
  // Check omitted crossCheck against the config when thorough is active, otherwise a token override.
  trials[1]!.policy.allowedArgumentValues = { quality: [serverPreset === "thorough" ? "balanced" : "max"] };
  const omittedCrossCheck = trials[8]!;
  omittedCrossCheck.policy = {
    hash: omittedCrossCheck.policy.hash, role: "client", profile: "lean",
    ...(serverPreset === "quality" ? { routingPreset: "thorough" } : {}),
    allowedArgumentValues: { quality: ["max"] }, allowedToolArguments: { search_auto: { crossCheck: ["false"] } },
  };
  omittedCrossCheck.args = { query: "offline cross check" };

  for (let index = 0; index < 20; index += 1) {
    const hash = sha256(`duplicate-${random.int(1_000_000)}`);
    const pattern = [`*tool${index}`, `a${index}_*_b`, `tool${index}_**`][index % 3]!;
    sample({ hash, pattern });
    assert.throws(() => parseHttpTokenPolicies(JSON.stringify([{ hash }, { hash: hash.toUpperCase() }])), /Duplicate HTTP token hash/);
    assert.throws(() => parseHttpTokenPolicies(JSON.stringify([
      { hash, allowedToolArguments: { [pattern]: { depth: ["fast"] } } },
    ])), /allowedToolArguments/);
  }

  const fixture = configFixture();
  fixture.write({ brave: braveProvider, grok: grokProvider, deepseek: deepseekProvider }, { routing: { preset: serverPreset } });
  const toolkit = new SearchToolkit(fixture.path, { cache: false });
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  let runtime: HttpRuntime | undefined;
  let restoreFetch: (() => void) | undefined;
  try {
    await toolkit.initialize();
    runtime = createSearchToolkitHttpApp(toolkit, {
      stateless: true, tokens: parseHttpTokenPolicies(JSON.stringify(trials.map(({ policy }) => policy))),
    });
    server = await listen(runtime);
    const realFetch = globalThis.fetch;
    const base = server.base;
    let providerCalls = 0;
    const mock = t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
      if (String(input).startsWith(`${base}/`)) return realFetch(input, init);
      providerCalls += 1;
      if (String(input).includes("api.x.ai")) {
        return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "Offline answer" }] }] });
      }
      if (String(input).includes("api.deepseek.com")) return Response.json({ content: pageText });
      assert.match(String(input), /api\.search\.brave\.com/);
      return braveResponse();
    });
    restoreFetch = () => mock.mock.restore();
    for (const [index, { token, name, target, policy, args }] of trials.entries()) {
      const preset = policy.routingPreset ?? serverPreset;
      const effective = target === "grok_x_search" ? { depth: args.depth ?? "fast" }
        : target === "fetch_auto" ? { quality: args.quality ?? (preset === "thorough" ? "max" : "balanced") }
          : { quality: args.quality ?? (preset === "quality" || preset === "thorough" ? "max" : "balanced"),
              crossCheck: args.crossCheck ?? (preset === "thorough") };
      const rules = [policy.allowedArgumentValues, ...Object.values(policy.allowedToolArguments ?? {})];
      const valuesAllowed = rules.every((rule) => Object.entries(effective).every(([key, value]) => {
        const allowed = rule?.[key];
        return allowed === undefined || allowed.includes(String(value));
      }));
      const visible = (name !== "provider_call" || policy.profile !== "full") && (name !== "grok_x_search" || policy.profile !== "lean");
      const toolAllowed = !policy.tools || (policy.tools.includes(name) && policy.tools.includes(target));
      const expected = visible && toolAllowed && valuesAllowed;
      sample({ index, name, target, policy, args, effective, serverPreset, expected });
      const before = providerCalls;
      const { status, reply } = await rpc(base, token, index, "tools/call", {
        name, arguments: name === "provider_call" ? { name: target, arguments: args } : args,
      });
      assert.equal(status, 200);
      assert.ok(reply.result, JSON.stringify(reply));
      assert.equal(jsonResult(reply.result).isError === true, !expected);
      assert.equal(providerCalls > before, expected, "provider access must match the effective allowlists");
      if (visible && toolAllowed && !valuesAllowed) {
        assert.match(jsonResult(reply.result).content?.[0]?.text ?? "", /is not allowed for this token/);
      }
    }
  } finally {
    restoreFetch?.();
    await runtime?.close();
    await server?.stop();
    await toolkit.close();
    fixture.remove();
  }
}

property("HTTP token policy checks effective defaults before any provider call", async (t, random, sample) => {
  await checkTokenPolicies(t, random, sample, "quality");
  await checkTokenPolicies(t, random, sample, "thorough");
});

property("result-cache writes retain the new row while respecting entry and UTF-8 byte caps", (_t, random, sample) => {
  const db = new DatabaseSync(":memory:");
  const maxEntries = 5 + random.int(11);
  const maxTotalBytes = 550 + random.int(350);
  const cache = new ResultCache(db, { maxEntries, maxTotalBytes });
  const measure = db.prepare("SELECT COUNT(*) count, COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) bytes FROM result_cache");
  try {
    for (let index = 0; index < 180; index += 1) {
      const key = `result-${random.int(25)}`;
      const value = { index, text: random.pick(["x", "測", "🚀"]).repeat(random.int(300)) };
      const bytes = Buffer.byteLength(JSON.stringify(value));
      sample({ index, key, value, bytes, maxEntries, maxTotalBytes });
      if (index % 6 === 0) {
        const hit = cache.get(key);
        if (hit) assert.ok((hit.value as typeof value).index < index && hit.ageMs >= 0);
      } else {
        const before = cache.get(key)?.value;
        cache.set(key, value, 60_000);
        assert.deepEqual(cache.get(key)?.value, bytes <= maxTotalBytes ? value : before);
      }
      const stats = measure.get() as { count: number; bytes: number };
      assert.ok(stats.count <= maxEntries, `count=${stats.count}`);
      assert.ok(stats.bytes <= maxTotalBytes, `bytes=${stats.bytes}`);
    }
  } finally {
    cache.close();
    db.close();
  }
});

property("search and fetch share equivalent cache keys and isolate different keyless policies", async (t, random, sample) => {
  const fixture = configFixture();
  fixture.write({ brave: braveProvider, deepseek: deepseekProvider });
  const toolkit = new SearchToolkit(fixture.path);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    requests += 1;
    return String(input).includes("api.deepseek.com") ? Response.json({ content: pageText }) : braveResponse();
  });
  try {
    await toolkit.initialize();
    for (let index = 0; index < 12; index += 1) {
      const include = ["docs.example.com/guide", "alternate.example.org/Case"];
      const exclude = ["excluded.example.com", "other.example.org/Skip"];
      const variant = (domains: string[]) => random.shuffle([...domains, ...domains]).map((domain) => {
        const [host, path] = domain.split("/", 2);
        return random.coin() ? `https://${host!.toUpperCase()}${path ? `/${path}` : ""}/` : domain;
      });
      const search = { query: `offline cache case ${index}`, quality: "balanced", crossCheck: false, includeDomains: include, excludeDomains: exclude };
      const searchVariant = { ...search, includeDomains: variant(include), excludeDomains: variant(exclude) };
      const fetchArgs = { url: `https://docs.example.com/guide?case=${index}`, quality: "balanced" };
      const searchKey = (args: typeof search, keylessPolicy: string) => cacheKey("search_auto", {
        ...args, includeDomains: cleanDomains(args.includeDomains).sort(), excludeDomains: cleanDomains(args.excludeDomains).sort(), keylessPolicy,
      });
      const routeKeys = new Set<string>();
      for (const [preset, policy] of random.shuffle([
        ["economy", "prefer"], ["balanced", "standard"], ["quality", "fallback"],
      ] as const)) {
        sample({ index, preset, policy, search, searchVariant, fetchArgs });
        const key = searchKey(search, policy);
        assert.equal(key, searchKey(searchVariant, policy));
        routeKeys.add(key);
        const before = requests;
        assert.equal(jsonResult(await toolkit.callTool("search_auto", search, { routingPreset: preset })).isError, undefined);
        assert.equal(requests, before + 1);
        const cachedSearch = jsonResult(await toolkit.callTool("search_auto", searchVariant, { routingPreset: preset }));
        assert.match(cachedSearch.content?.[0]?.text ?? "", /\| cached \d+[sm]\]$/);
        assert.equal(requests, before + 1);
        assert.equal(jsonResult(await toolkit.callTool("fetch_auto", fetchArgs, { routingPreset: preset })).isError, undefined);
        assert.equal(requests, before + 2);
        const cachedFetch = jsonResult(await toolkit.callTool("fetch_auto", { ...fetchArgs, url: `${fetchArgs.url}#section` }, { routingPreset: preset }));
        assert.match(cachedFetch.content?.[0]?.text ?? "", /\| cached \d+[sm]\]$/);
        assert.equal(requests, before + 2);
      }
      assert.equal(routeKeys.size, 3);
    }
  } finally {
    await toolkit.close();
    fixture.remove();
  }
});

property("canonical URLs, merged attribution, and Unicode excerpt boundaries stay stable", (_t, random, sample) => {
  for (let index = 0; index < 200; index += 1) {
    const path = random.pick(["/docs/Case", "/docs/index.md", "/docs/page.html", ""]);
    const value = random.int(10_000);
    const base = `https://www.example.com${path}`;
    const combined = `?a=${value}%26b%3D2`;
    const separate = `?a=${value}&b=2`;
    const tagged = `${base}${combined}&${random.pick(["utm_source", "gclid", "fbclid", "ref_src"])}=tracked#top`;
    sample({ base, tagged, combined, separate });
    const canonical = canonicalUrl(tagged);
    assert.equal(canonical, canonicalUrl(`${base}${combined}`));
    assert.equal(canonicalUrl(canonical), canonical);
    assert.notEqual(canonical, canonicalUrl(`${base}${separate}`));
    const merged = mergeItems([
      { provider: "one", items: [{ url: `${base}${separate}`, title: "Uncorroborated", text: "Excerpt" }, { url: tagged, title: "Corroborated", text: "Short" }] },
      { provider: "two", items: [{ url: `${base}${combined}`, title: "Corroborated", text: "A longer corroborating excerpt" }] },
      { provider: "one", items: [{ url: `${base}${combined}`, title: "Corroborated", text: "Short" }] },
    ], 3);
    assert.equal(merged.length, 2);
    assert.equal(canonicalUrl(merged[0]!.url!), canonical);
    assert.deepEqual(new Set(merged[0]!.foundBy), new Set(["one", "two"]));
    assert.deepEqual(merged[1]!.foundBy, ["one"]);

    const pieces = ["a", "some topic words", "文", "𠀀", "👨‍👩‍👧‍👦", "🚀", "。", ". ", "\n", " "];
    const text = Array.from({ length: 8 + random.int(45) }, () => random.pick(pieces)).join("");
    const start = random.int(text.length + 8) - 3;
    const end = random.int(text.length + 8) - 3;
    const max = random.int(text.length + 2);
    const query = random.pick(["topic words", "𠀀", "文", "absent", undefined]);
    sample({ text, start, end, max, query });
    assert.ok(safeSlice(text, start, end).isWellFormed());
    const excerpt = focusExcerpt(text, query, max);
    assert.ok(excerpt.isWellFormed());
    assert.ok(excerpt.length <= max, `excerpt length ${excerpt.length} exceeds ${max}`);
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Did not settle within ${ms}ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

property("HTTP lifecycle interleavings settle and retire every replaced toolkit", async (t, random, sample) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const stateless of random.shuffle([true, false, true, false])) {
      const fixture = configFixture();
      fixture.write({ brave: braveProvider });
      const token = "property-lifecycle-owner";
      const reloads = [deferred(), deferred(), deferred()];
      const reloadReady = [deferred(), deferred(), deferred()];
      const overlapping = deferred();
      const calls = new Map(["disconnect", "survivor", "shutdown"].map((query) => [
        query, { started: deferred(), aborted: deferred(), release: deferred() },
      ]));
      const created: SearchToolkit[] = [];
      const closed = new Map<SearchToolkit, number>();
      const holdOldCallUntilShutdown = random.coin();
      const startOrder = random.shuffle(["disconnect", "survivor"]);
      const overlapOrder = random.shuffle(["reload", "initialize", "reload"]);
      const trace: string[] = [];
      const mark = (step: string) => {
        trace.push(step);
        sample({ stateless, holdOldCallUntilShutdown, startOrder, overlapOrder, trace });
      };
      const makeToolkit = async () => {
        const tk = new SearchToolkit(fixture.path, { cache: false });
        created.push(tk);
        const close = tk.close.bind(tk);
        tk.close = async () => {
          await close();
          closed.set(tk, (closed.get(tk) ?? 0) + 1);
        };
        await tk.initialize();
        return tk;
      };
      const realFetch = globalThis.fetch;
      let server: Awaited<ReturnType<typeof listen>> | undefined;
      let runtime: HttpRuntime | undefined;
      let restoreFetch: (() => void) | undefined;
      mark("initialize runtime");
      try {
        const initial = await makeToolkit();
        let generation = 0;
        const active = createSearchToolkitHttpApp(initial, {
          stateless, tokens: [{ hash: sha256(token), role: "owner" }],
          onReload: async () => {
            const index = generation++;
            const next = await makeToolkit();
            reloadReady[index]?.resolve();
            await reloads[index]?.promise;
            return next;
          },
        });
        runtime = active;
        server = await listen(active);
        const { base, listener } = server;
        const mock = t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
          if (String(input).startsWith(`${base}/`)) return realFetch(input, init);
          const url = new URL(input);
          assert.equal(url.hostname, "api.search.brave.com");
          const call = calls.get(url.searchParams.get("q") ?? "");
          assert.ok(call);
          const signal = init?.signal;
          assert.ok(signal);
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => { call.aborted.resolve(); reject(signal.reason); };
            signal.addEventListener("abort", onAbort, { once: true });
            void call.release.promise.then(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
            if (signal.aborted) onAbort();
            call.started.resolve();
          });
          return braveResponse();
        });
        restoreFetch = () => mock.mock.restore();
        let rpcId = 0;
        const initialize = () => rpc(base, token, ++rpcId, "initialize", initParams);
        const reload = () => fetch(`${base}/admin/reload`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })
          .then(async (response) => ({ status: response.status, body: await response.json() as { tools?: number } }));
        const call = (query: string, session: string | null, signal?: AbortSignal) => rpc(base, token, ++rpcId, "tools/call", {
          name: "brave_web_search", arguments: { query },
        }, { ...(session ? { session } : {}), ...(signal ? { signal } : {}) });

        await within((async () => {
          const init = await initialize();
          assert.equal(init.status, 200);
          const disconnect = new AbortController();
          const started = Object.fromEntries(startOrder.map((query) => [
            query, Promise.allSettled([call(query, init.session, query === "disconnect" ? disconnect.signal : undefined)]),
          ]));
          await Promise.all(startOrder.map((query) => calls.get(query)!.started.promise));
          mark("calls in flight; first reload reads old config");
          const first = Promise.allSettled([reload()]);
          await reloadReady[0]!.promise;

          fixture.write({ brave: braveProvider, deepseek: deepseekProvider });
          let arrivals = 0;
          listener.on("request", (request) => {
            if (request.url === "/admin/reload" && ++arrivals === 2) overlapping.resolve();
          });
          const overlappingCalls = Promise.allSettled(overlapOrder.map((operation) => operation === "reload" ? reload() : initialize()));
          await overlapping.promise;
          fixture.write({ brave: braveProvider, grok: grokProvider }, { routing: { preset: "economy" } });
          mark("two reloads queued; latest config written");
          disconnect.abort();
          await calls.get("disconnect")!.aborted.promise;
          const [disconnected] = (await started.disconnect!)!;
          assert.equal(disconnected?.status, "rejected");
          reloads[0]!.resolve();
          await reloadReady[1]!.promise;
          reloads[1]!.resolve();
          const [initialReload] = await first;
          assert.ok(initialReload?.status === "fulfilled" && initialReload.value.status === 200);
          const overlapped = await overlappingCalls;
          const latest = active.currentToolkit();
          for (const [index, outcome] of overlapped.entries()) {
            assert.equal(outcome.status, "fulfilled");
            if (outcome.status === "fulfilled" && overlapOrder[index] === "reload") {
              assert.ok("body" in outcome.value);
              assert.equal(outcome.value.status, 200);
              assert.equal(outcome.value.body.tools, latest.listTools().length);
            }
          }
          assert.equal(generation, 2);
          assert.equal(latest.getTool("grok_x_search", "full")?.name, "grok_x_search");
          assert.equal(latest.getTool("deepseek_search", "full"), undefined);
          assert.equal(latest.effectiveRoutingPolicy().preset, "economy");
          assert.equal(closed.has(initial), false, "retired toolkit must remain open while the old tool call runs");
          if (!holdOldCallUntilShutdown) {
            calls.get("survivor")!.release.resolve();
            const [outcome] = (await started.survivor!)!;
            assert.ok(outcome?.status === "fulfilled" && outcome.value.reply.result);
          }

          const current = await initialize();
          const shutdownCall = Promise.allSettled([call("shutdown", current.session)]);
          await calls.get("shutdown")!.started.promise;
          const reloadDuringShutdown = Promise.allSettled([reload()]);
          await reloadReady[2]!.promise;
          mark("runtime closes with provider call and reload in flight");
          const closing = active.close();
          reloads[2]!.resolve();
          const [[stoppedCall], [stoppedReload]] = await Promise.all([shutdownCall, reloadDuringShutdown, closing]);
          await calls.get("shutdown")!.aborted.promise;
          assert.ok(stoppedCall?.status === "fulfilled" && /shutting down/i.test(stoppedCall.value.reply.error?.message ?? ""));
          assert.ok(stoppedReload?.status === "fulfilled" && stoppedReload.value.status === 500);
          if (holdOldCallUntilShutdown) await calls.get("survivor")!.aborted.promise;
          await started.survivor;
          // Allow asynchronous retirement to finish before comparing counts.
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(created.length, 4);
          assert.equal(closed.get(latest), undefined, "current toolkit remains owned by the HTTP server caller");
          assert.deepEqual(created.filter((tk) => tk !== latest).map((tk) => closed.get(tk)), [1, 1, 1]);
          assert.deepEqual(unhandled, []);
        })(), 5_000);
      } finally {
        for (const gate of reloads) gate.resolve();
        for (const call of calls.values()) call.release.resolve();
        try {
          await server?.stop();
          if (runtime) await within(runtime.close(), 300);
        } finally {
          restoreFetch?.();
          await Promise.all(created.filter((tk) => !closed.has(tk)).map((tk) => tk.close()));
          fixture.remove();
        }
      }
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

property("MCP strips internal output and redacts registered secrets without losing identifiers", async (t, random, sample) => {
  const fixture = configFixture();
  const secrets = Array.from({ length: 24 }, (_, index) => `fixture-${index}+/?@${random.int(10_000_000)}`);
  fixture.write({ brave: { ...braveProvider, keys: secrets } });
  const toolkit = new SearchToolkit(fixture.path);
  const client = new Client({ name: "property-output", version: "1.0.0" });
  let protocol: ReturnType<typeof createProtocolServer> | undefined;
  let output: unknown;
  let rejectedText: string | undefined;
  try {
    await toolkit.initialize();
    t.mock.method(toolkit, "callTool", async () => {
      if (rejectedText) throw new Error(rejectedText);
      return output;
    });
    protocol = createProtocolServer(toolkit);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await protocol.connect(serverTransport);
    await client.connect(clientTransport);
    const allRepresentations = [...secrets, ...secrets.map(encodeURIComponent)];
    sample({ allRepresentations });
    assert.equal(redact(allRepresentations.join(" ")), allRepresentations.map(() => "<redacted>").join(" "));

    for (const [index, secret] of secrets.entries()) {
      const uuid = [8, 4, 4, 4, 12].map((size) =>
        Array.from({ length: size }, () => random.int(16).toString(16)).join(""),
      ).join("-");
      const code = random.pick(["upstream_response_timeout", "target_page_access_denied", "provider_temporarily_unavailable"]);
      const visible = `${uuid} ${code}`;
      const encoded = encodeURIComponent(secret);
      const internal = `${visible} ${secret} ${encoded}`;
      const metaKey = `foreign_property_${index}`;
      const toolkitMeta = random.coin() ? { searchToolkit: { rank: random.int(12) } } : {};
      sample({ uuid, code, secret, encoded, metaKey, toolkitMeta });
      output = {
        content: [{ type: "text", text: visible }],
        structuredContent: { internal },
        _meta: { ...toolkitMeta, [metaKey]: internal },
      };
      rejectedText = undefined;
      const accepted = await client.callTool({ name: "search_pool_status", arguments: {} });
      assert.equal(Object.hasOwn(accepted, "structuredContent"), false);
      assert.deepEqual(accepted._meta, "searchToolkit" in toolkitMeta ? toolkitMeta : undefined);
      assert.deepEqual(accepted.content, [{ type: "text", text: visible }]);

      rejectedText = internal;
      const denied = await client.callTool({ name: "search_pool_status", arguments: {} });
      assert.equal(denied.isError, true);
      const deniedText = String((denied.content as Array<{ text?: string }>)[0]?.text ?? "");
      assert.match(deniedText, /^\[error: [A-Z_]+ \| retryable=(?:yes|no)\]\n/);
      assert.ok(deniedText.includes(`${visible} <redacted> <redacted>`), `missing redacted text in: ${deniedText}`);
      assert.equal(deniedText.includes(secret), false);
      assert.equal(deniedText.includes(encoded), false);
      assert.equal(redact(internal), `${visible} <redacted> <redacted>`);
    }
  } finally {
    await client.close();
    await protocol?.close();
    await toolkit.close();
    clearKnownSecretsForTest();
    fixture.remove();
  }
});
