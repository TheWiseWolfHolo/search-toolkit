import { createHmac, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { MonidError } from "./errors.js";
import { DEFAULT_MAX_JSON_BYTES, parseRateLimitResetMs, readLimitedText } from "./rest/base.js";
import { objectRecord } from "./rest/normalize.js";
import { keyFingerprint } from "./rotation.js";

// Only audited, numeric zero-price operations. Do not infer a paid path from offer.regularEndpoint.
const ENDPOINTS = {
  monid_tinyfish_search: { provider: "tinyfish", endpoint: "/free/search", method: "GET", billing: "PER_CALL" },
  monid_tinyfish_fetch: { provider: "tinyfish", endpoint: "/free/fetch", method: "POST", billing: "PER_RESULT" },
  monid_keenable_search: { provider: "keenable", endpoint: "/promo/v1/search", method: "POST", billing: "PER_CALL" },
  monid_keenable_fetch: { provider: "keenable", endpoint: "/promo/v1/fetch", method: "GET", billing: "PER_CALL" },
  monid_youtube_search: { provider: "sft", endpoint: "/free/youtube/search", method: "POST", billing: "PER_CALL" },
  monid_x_search: { provider: "sft", endpoint: "/free/x/search", method: "POST", billing: "PER_CALL" },
} as const;

export type MonidTool = keyof typeof ENDPOINTS;
type Endpoint = (typeof ENDPOINTS)[MonidTool];
type JsonObject = Record<string, unknown>;
type Reply = { status: number; body: JsonObject; retryAfterMs: number | undefined };
const ACTIVE = new Set(["READY", "RUNNING", "STOPPING"]);
const TERMINAL = new Set(["BLOCKED", "COMPLETED", "FAILED", "STOPPED", "TIMED_OUT"]);
const RETAIN_MS = 7 * 24 * 60 * 60 * 1_000;
const initialized = new WeakSet<DatabaseSync>();

function initialize(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS monid_runs (
      operation TEXT PRIMARY KEY,
      key_ref TEXT NOT NULL,
      tool TEXT NOT NULL,
      digest TEXT NOT NULL,
      state TEXT NOT NULL,
      run_id TEXT,
      reported_micros INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monid_run_age ON monid_runs(updated_at);
    CREATE INDEX IF NOT EXISTS monid_run_pending ON monid_runs(key_ref, tool, digest, state);
    CREATE TABLE IF NOT EXISTS monid_limits (
      key_ref TEXT NOT NULL,
      bucket TEXT NOT NULL,
      reset_at INTEGER NOT NULL,
      PRIMARY KEY(key_ref, bucket)
    );
  `);
  initialized.add(db);
}

function zeroPrice(value: unknown, endpoint: Endpoint): boolean {
  const price = objectRecord(value);
  const amount = objectRecord(price.amount);
  // maxCost caps the estimate only. Any new pricing rule or additional meter needs review.
  return price.type === endpoint.billing && amount.currency === "USD" && amount.value === 0
    && Object.keys(price).length === 2 && Object.keys(amount).length === 2;
}

function reportedMicros(run: JsonObject): number | null {
  const cost = objectRecord(objectRecord(run.billing).reportedCost);
  const scale = cost.unit === "MICRO_DOLLAR" ? 1 : cost.unit === "CENT" ? 10_000 : cost.unit === "DOLLAR" ? 1_000_000 : 0;
  return cost.currency === "USD" && scale && typeof cost.value === "number" && cost.value >= 0
    && Number.isSafeInteger(cost.value) && Number.isSafeInteger(cost.value * scale)
    ? cost.value * scale : null;
}

// A non-2xx response can still carry a run. Never turn its body into an HTTP error string.
async function request(
  key: string, path: string, signal: AbortSignal, body?: JsonObject, operation?: string,
): Promise<Reply> {
  signal.throwIfAborted();
  const response = await fetch(`https://api.monid.ai/v1/${path}`, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(operation ? { "Idempotency-Key": operation } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data: unknown = JSON.parse(await readLimitedText(response, DEFAULT_MAX_JSON_BYTES));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Monid envelope");
  return { status: response.status, body: objectRecord(data), retryAfterMs: parseRateLimitResetMs(response.headers) };
}

function rejection(reply: Reply, inspecting: boolean): MonidError {
  const { body, status, retryAfterMs } = reply;
  // Authorization errors inside a run belong to the downstream provider. Even a
  // malformed or partial run precludes treating the response as a key failure.
  const runEvidence = ["runId", "status", "providerResponse", "output", "billing", "resultCount", "billedUnits"]
    .some((field) => Object.hasOwn(body, field));
  if (!runEvidence && body.code === status) {
    if (status === 401 && body.errorCode === "UNAUTHENTICATED") {
      return new MonidError("Monid rejected this API key before execution", "key", "not_accepted", 401, retryAfterMs, "auth");
    }
    if (status === 403) {
      return new MonidError("Monid denied workspace or scope access", "policy", "not_accepted", status);
    }
    if (status === 402 || body.errorCode === "MAX_COST_EXCEEDED") {
      return new MonidError("Monid wallet or cost cap refused the run", "workspace", "not_accepted", status);
    }
    if (status === 429 && body.errorCode === "RATE_LIMITED") {
      return new MonidError("Monid request limit reached", "workspace", "not_accepted", status, retryAfterMs);
    }
    if ([400, 404, 410, 422].includes(status)) {
      return new MonidError(status === 422 ? "Monid idempotency conflict" : "Monid rejected the endpoint or input",
        "request", "not_accepted", status);
    }
  }
  return inspecting
    ? new MonidError("Unable to verify Monid pricing", "gateway", "not_accepted", status, retryAfterMs)
    : new MonidError("Monid acceptance unknown. Do not resubmit", "unknown", "unknown", status, retryAfterMs);
}

function verifyEndpoint(reply: Reply, spec: Endpoint, input: JsonObject): void {
  if (reply.status !== 200) throw rejection(reply, true);
  const card = reply.body;
  const tag = spec.provider === "keenable" ? "promotion" : "free";
  const section = spec.method === "GET" ? "queryParams" : "body";
  const schema = objectRecord(objectRecord(card.input)[section]);
  const fields = objectRecord(schema.properties);
  if (card.provider !== spec.provider || card.endpoint !== spec.endpoint || card.method !== spec.method
    || card.deprecation != null || !Array.isArray(card.tags) || !card.tags.includes(tag)
    || !zeroPrice(card.price, spec) || schema.type !== "object"
    || !Object.keys(input).every((field) => Object.hasOwn(fields, field))
    || (Array.isArray(schema.required) && schema.required.some((field) => typeof field !== "string" || !Object.hasOwn(input, field)))) {
    throw new MonidError("Monid free offer, pricing or input contract changed. Run withheld", "policy", "not_accepted");
  }
}

function isOwned(run: JsonObject, spec: Endpoint, tag: string, id?: string): run is JsonObject & { runId: string; status: string } {
  return typeof run.runId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(run.runId)
    && (!id || run.runId === id) && run.provider === spec.provider && run.endpoint === spec.endpoint
    && run.tag === tag && (run.tenantId === undefined || run.tenantId === "main")
    && typeof run.status === "string" && (ACTIVE.has(run.status) || TERMINAL.has(run.status));
}

function safeOutput(reply: Reply, spec: Endpoint): JsonObject {
  const { body: run, status } = reply;
  if (run.status === "BLOCKED") throw new MonidError("Monid workspace blocked the run", "policy", "accepted");
  if (run.status === "STOPPED") throw new MonidError("Monid run stopped", "cancelled", "accepted");
  if (run.status !== "COMPLETED") throw new MonidError(`Monid run ${run.status}`, "gateway", "accepted", status);
  const upstream = objectRecord(run.providerResponse);
  const http = upstream.httpStatus;
  if (status < 200 || status >= 300 || typeof http !== "number" || !Number.isInteger(http)
    || http < 200 || http >= 300 || upstream.error != null || run.error != null) {
    throw new MonidError(`Monid ${spec.provider} returned a downstream error`, "provider", "accepted",
      typeof http === "number" ? http : status);
  }
  if (!zeroPrice(run.price, spec) || reportedMicros(run) !== 0) {
    throw new MonidError("Monid did not confirm zero cost. Check billing before another call", "policy", "accepted");
  }
  const output = objectRecord(run.output);
  if (Array.isArray(run.output) || output.error != null || output.billingBasis === "ESTIMATED") {
    throw new MonidError("Monid returned no usable provider output", "provider", "accepted");
  }
  return output;
}

// Cancellation has its own small, bounded reconciliation window. Never use a caller-supplied
// run id, and never stop a task whose tag, route and live stoppable flag were not verified.
async function cancelRun(key: string, spec: Endpoint, tag: string, id: string, observe: (run: JsonObject) => void): Promise<void> {
  const signal = AbortSignal.timeout(2_500);
  const path = `runs/${id}`;
  const current = await request(key, path, signal);
  if (current.status !== 200 || !isOwned(current.body, spec, tag, id)) return;
  observe(current.body);
  if (!ACTIVE.has(current.body.status) || current.body.status === "STOPPING" || current.body.stoppable !== true) return;
  const stop = await request(key, `${path}/stop`, signal, {});
  if (stop.status !== 202 && stop.status !== 409) return;
  if (stop.status === 202) {
    observe({ status: "STOPPING" });
    await wait(Math.max(250, stop.retryAfterMs ?? 0), undefined, { signal });
  }
  const after = await request(key, path, signal);
  if (after.status === 200 && isOwned(after.body, spec, tag, id)) observe(after.body);
}

/** One logical attempt. The only Run POST is below. Polls and stop requests stay on this key. */
export async function executeMonid(
  db: DatabaseSync, key: string, tool: MonidTool, fields: JsonObject, timeoutMs: number, caller?: AbortSignal,
): Promise<JsonObject> {
  const spec = ENDPOINTS[tool];
  const signal = caller ? AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const ref = keyFingerprint(key);
  // SFT limits are shared. Treat Keenable promotions as shared until the provider documents separate buckets.
  const bucket = spec.provider === "tinyfish" ? tool : spec.provider;
  const operation = randomUUID();
  const tag = `search-${operation}`;
  const route = { provider: spec.provider, endpoint: spec.endpoint };
  const input = spec.method === "GET" ? { queryParams: fields } : { body: fields };
  const payload = { ...route, input, maxCost: 0 };
  let submitted = false;
  let id: string | undefined;
  let terminal = false;
  function update(state: string, micros: number | null = null): void {
    db.prepare("UPDATE monid_runs SET state = ?, run_id = ?, reported_micros = ?, updated_at = ? WHERE operation = ?")
      .run(state, id ?? null, micros, Date.now(), operation);
  }
  function observe(run: JsonObject): void {
    const state = String(run.status);
    update(state, reportedMicros(run));
    terminal = TERMINAL.has(state);
  }
  try {
    signal.throwIfAborted();
    initialize(db);
    const limit = db.prepare("SELECT reset_at FROM monid_limits WHERE key_ref = ? AND bucket = ?").get(ref, bucket);
    const remainingMs = Number(limit?.reset_at) - Date.now();
    if (remainingMs > 0) {
      throw new MonidError("Monid rate limit is still active", "workspace", "not_accepted", 429, remainingMs);
    }
    const digest = createHmac("sha256", key).update(JSON.stringify(payload)).digest("hex");
    // Fail closed if an unresolved prior submission exists for the same (key_ref, tool, digest).
    // Never replay a SUBMITTING, UNKNOWN, or active run under a fresh Idempotency-Key.
    const prior = db.prepare(`SELECT state, run_id FROM monid_runs
      WHERE key_ref = ? AND tool = ? AND digest = ?
        AND state NOT IN ('COMPLETED','STOPPED','FAILED','BLOCKED','TIMED_OUT','REJECTED')
      ORDER BY updated_at DESC LIMIT 1`).get(ref, tool, digest) as { state?: string; run_id?: string | null } | undefined;
    if (prior) {
      const priorAccepted = prior.run_id ? "accepted" : "unknown";
      throw new MonidError(
        `Monid has an unresolved prior submission (${prior.state ?? "UNKNOWN"}) for this request. Do not resubmit`,
        "unknown",
        priorAccepted,
      );
    }
    // Check the actual authenticated price before sending any query. A promotion can end without notice.
    verifyEndpoint(await request(key, "inspect", signal, route), spec, fields);
    signal.throwIfAborted();
    const now = Date.now();
    db.prepare("DELETE FROM monid_runs WHERE updated_at < ? AND state IN ('COMPLETED','STOPPED','FAILED','BLOCKED','TIMED_OUT','REJECTED')")
      .run(now - RETAIN_MS);
    // Persist before the network boundary. A process crash in SUBMITTING is ambiguous, never permission to replay.
    db.prepare(`INSERT INTO monid_runs (operation, key_ref, tool, digest, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'SUBMITTING', ?, ?)`).run(operation, ref, tool, digest, now, now);
    submitted = true;
    let reply = await request(key, "run", signal, { ...payload, tag }, operation);
    for (;;) {
      const run = reply.body;
      if (!isOwned(run, spec, tag, id)) {
        if (!id) throw rejection(reply, false);
        throw new MonidError("Monid status could not be verified. Do not resubmit", "unknown", "accepted", reply.status);
      }
      id = run.runId;
      observe(run);
      if (terminal) return safeOutput(reply, spec);
      if (reply.status !== 202 && reply.status !== 200) {
        throw new MonidError("Monid accepted the run but status is unavailable", "unknown", "accepted", reply.status);
      }
      const delay = Math.max(500, reply.retryAfterMs ?? 1_000);
      if (delay > timeoutMs) throw new MonidError("Monid poll deferred beyond deadline", "unknown", "accepted");
      await wait(delay, undefined, { signal });
      reply = await request(key, `runs/${id}`, signal);
    }
  } catch (error) {
    const accepted = id ? "accepted" : submitted ? "unknown" : "not_accepted";
    const failure = signal.aborted
      ? new MonidError(caller?.aborted ? "Monid caller cancelled" : "Monid deadline elapsed",
        caller?.aborted ? "cancelled" : "unknown", accepted)
      : error instanceof MonidError ? error
        : new MonidError(submitted ? "Monid outcome unavailable. Do not resubmit" : "Monid preflight unavailable",
          submitted ? "unknown" : "gateway", accepted);
    try {
      if (submitted && !id) update(failure.acceptance === "not_accepted" ? "REJECTED" : "UNKNOWN");
      if (failure.scope === "workspace" && failure.status === 429) {
        const reset = Date.now() + Math.max(1_000, failure.retryAfterMs ?? 60_000);
        db.prepare(`INSERT INTO monid_limits (key_ref, bucket, reset_at) VALUES (?, ?, ?)
          ON CONFLICT(key_ref, bucket) DO UPDATE SET reset_at = max(reset_at, excluded.reset_at)`).run(ref, bucket, reset);
      }
      if (signal.aborted && id && !terminal) await cancelRun(key, spec, tag, id, observe);
    } catch {
      // A failed receipt write or interrupted stop does not prove a rejection. Preserve the prior journal state.
      throw new MonidError("Monid reconciliation incomplete. Do not resubmit",
        caller?.aborted ? "cancelled" : "unknown", accepted);
    }
    throw failure;
  }
}
