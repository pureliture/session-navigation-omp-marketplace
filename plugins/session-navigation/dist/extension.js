// @bun
// src/extension.ts
import { randomUUID } from "crypto";

// src/client.ts
import { homedir } from "os";
import { join } from "path";

// src/diagnostics.ts
var MAX_OMP_PERF_DIAG_ENTRIES = 128;
var DEFAULT_SLOW_MS = 100;
var SAFE_OP_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
var SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
var ring = [];
function ompPerfDiagMode() {
  const raw = process.env.SESSION_NAVIGATION_PERF_DIAG?.trim().toLowerCase();
  if (!raw || raw === "0" || raw === "false" || raw === "off")
    return "off";
  if (raw === "slow")
    return "slow";
  if (raw === "1" || raw === "true" || raw === "verbose" || raw === "debug") {
    return "verbose";
  }
  return "off";
}
function sanitizeOmpErrorCode(error) {
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (SAFE_CODE_RE.test(trimmed))
      return trimmed.toLowerCase();
    return "error";
  }
  if (error && typeof error === "object") {
    const record = error;
    if (typeof record.code === "string" && SAFE_CODE_RE.test(record.code.trim())) {
      return record.code.trim().toLowerCase();
    }
    if (record.name === "DBFullError")
      return "db_full";
    if (typeof record.name === "string" && SAFE_CODE_RE.test(record.name.trim())) {
      return record.name.trim().toLowerCase();
    }
  }
  return "error";
}
function finiteNonNeg(value, roundToTwo = false) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return;
  return roundToTwo ? Math.round(value * 100) / 100 : Math.trunc(value);
}
function recordOmpPerf(input) {
  const mode = ompPerfDiagMode();
  const durationMs = finiteNonNeg(input.duration_ms, true) ?? 0;
  const queueWaitMs = finiteNonNeg(input.queue_wait_ms, true);
  const ok = Boolean(input.ok);
  const entry = {
    plugin: "omp",
    op: typeof input.op === "string" && SAFE_OP_RE.test(input.op) ? input.op : "unknown_op",
    ts: finiteNonNeg(input.ts) ?? Date.now(),
    duration_ms: durationMs,
    ok
  };
  if (queueWaitMs !== undefined)
    entry.queue_wait_ms = queueWaitMs;
  if (!ok && input.error_code !== undefined) {
    entry.error_code = sanitizeOmpErrorCode(input.error_code);
  }
  const rowCount = finiteNonNeg(input.row_count);
  if (rowCount !== undefined)
    entry.row_count = rowCount;
  const unitCount = finiteNonNeg(input.unit_count);
  if (unitCount !== undefined)
    entry.unit_count = unitCount;
  const chunkIndex = finiteNonNeg(input.chunk_index);
  if (chunkIndex !== undefined)
    entry.chunk_index = chunkIndex;
  const chunkCount = finiteNonNeg(input.chunk_count);
  if (chunkCount !== undefined)
    entry.chunk_count = chunkCount;
  const byteCount = finiteNonNeg(input.byte_count);
  if (byteCount !== undefined)
    entry.byte_count = byteCount;
  if (typeof input.cache_hit === "boolean")
    entry.cache_hit = input.cache_hit;
  if (typeof input.timed_out === "boolean")
    entry.timed_out = input.timed_out;
  if (typeof input.invalidated === "boolean")
    entry.invalidated = input.invalidated;
  const slowThreshold = finiteNonNeg(input.slow_threshold_ms) ?? DEFAULT_SLOW_MS;
  const isSlow = !ok || Boolean(input.timed_out) || durationMs >= slowThreshold || queueWaitMs !== undefined && queueWaitMs >= slowThreshold;
  if (input.include_memory || mode !== "off") {
    const mem = process.memoryUsage();
    entry.rss_mb = Math.round(mem.rss / (1024 * 1024) * 10) / 10;
    entry.heap_used_mb = Math.round(mem.heapUsed / (1024 * 1024) * 10) / 10;
  }
  ring.push(entry);
  if (ring.length > MAX_OMP_PERF_DIAG_ENTRIES) {
    ring.splice(0, ring.length - MAX_OMP_PERF_DIAG_ENTRIES);
  }
  if (mode === "verbose" || mode === "slow" && isSlow) {
    try {
      process.stderr.write(`[session-nav:perf] ${JSON.stringify(entry)}
`);
    } catch {}
  }
  return entry;
}

// src/client.ts
function statePath() {
  const expand = (value) => value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  const configured = process.env.SESSION_NAVIGATION_STATE_PATH;
  return configured ? expand(configured) : join(expand(process.env.XDG_DATA_HOME || join(homedir(), ".local/share")), "session-navigation/state.sqlite3");
}

class WorkerClient {
  path;
  invalidateSnapshot;
  createWorker;
  worker;
  pending;
  nextId = 1;
  queue = Promise.resolve();
  closed = false;
  cooldownUntil = 0;
  constructor(path = statePath(), invalidateSnapshot = () => {}, createWorker = () => new Worker(new URL("../dist/worker.js", import.meta.url).href)) {
    this.path = path;
    this.invalidateSnapshot = invalidateSnapshot;
    this.createWorker = createWorker;
  }
  request(method, params, timeout, signal, options) {
    const enqueuedAt = performance.now();
    const request = this.queue.then(() => this.exchange(method, params, timeout, signal, options, enqueuedAt));
    this.queue = request.catch(() => {
      return;
    });
    return request;
  }
  invalidate(worker, error) {
    if (this.worker !== worker)
      return;
    this.worker = undefined;
    this.cooldownUntil = Date.now() + 2000;
    this.invalidateSnapshot();
    this.pending?.finish({ ok: false, error });
    this.pending = undefined;
    worker.terminate();
  }
  start() {
    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = (event) => {
      if (this.worker !== worker)
        return;
      const message = event.data;
      if (!message || typeof message.id !== "number" || typeof message.reply?.ok !== "boolean") {
        this.invalidate(worker, "invalid_response");
      } else if (this.pending?.id === message.id) {
        const pending = this.pending;
        this.pending = undefined;
        pending.finish(message.reply);
      }
    };
    worker.onerror = () => this.invalidate(worker, "worker_error");
    return worker;
  }
  exchange(method, params, timeout, signal, options, enqueuedAt = performance.now()) {
    const startedAt = performance.now();
    const queueWaitMs = Math.max(0, startedAt - enqueuedAt);
    const finishDiag = (reply, timedOut = false) => {
      recordOmpPerf({
        op: `worker.${method}`,
        duration_ms: Math.max(0, performance.now() - startedAt),
        queue_wait_ms: queueWaitMs,
        ok: Boolean(reply.ok),
        ...reply.ok ? {} : { error_code: sanitizeOmpErrorCode(reply.error ?? "error") },
        ...timedOut ? { timed_out: true, invalidated: options?.invalidateOnTimeout !== false } : {}
      });
    };
    if (this.closed) {
      const reply = { ok: false, error: "shutdown" };
      finishDiag(reply);
      return Promise.resolve(reply);
    }
    if (signal?.aborted) {
      if (this.worker)
        this.invalidate(this.worker, "cancelled");
      else
        this.invalidateSnapshot();
      const reply = { ok: false, error: "cancelled" };
      finishDiag(reply);
      return Promise.resolve(reply);
    }
    if (!this.worker && Date.now() < this.cooldownUntil) {
      const reply = { ok: false, error: "cooldown" };
      finishDiag(reply);
      return Promise.resolve(reply);
    }
    let worker;
    try {
      worker = this.worker ?? this.start();
    } catch {
      this.invalidateSnapshot();
      const reply = { ok: false, error: "worker_error" };
      finishDiag(reply);
      return Promise.resolve(reply);
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      const abort = () => this.invalidate(worker, "cancelled");
      const finishSoftTimeout = () => {
        if (this.pending?.id === id)
          this.pending = undefined;
        signal?.removeEventListener("abort", abort);
        const reply = { ok: false, error: "timeout" };
        finishDiag(reply, true);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        if (options?.invalidateOnTimeout === false)
          finishSoftTimeout();
        else
          this.invalidate(worker, "timeout");
      }, timeout);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending = {
        id,
        finish: (reply) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          finishDiag(reply, reply.error === "timeout");
          resolve(reply);
        }
      };
      try {
        worker.postMessage({ id, method, params, path: this.path });
      } catch {
        this.invalidate(worker, "worker_error");
      }
    });
  }
  close() {
    this.closed = true;
    if (this.worker)
      this.invalidate(this.worker, "shutdown");
  }
}

// src/registration.ts
var registrationKey = Symbol.for("session-navigation.omp.active");
var owner = globalThis;
function acquireExtension(session = "main") {
  const sessions = owner[registrationKey] ??= new Set;
  if (sessions.has(session))
    return false;
  sessions.add(session);
  return true;
}
function releaseExtension(session) {
  if (session === undefined)
    delete owner[registrationKey];
  else
    owner[registrationKey]?.delete(session);
}

// src/context.ts
import { createHash } from "crypto";
var REMINDER_BYTES = 16 * 1024;
var REMINDER_MAX_ID_CHARS = 128;
var REMINDER_MAX_NOTES_PER_WAVE = 4;
var REMINDER_ELIGIBLE_STEP_BYTES = 100 * 1024;
var REMINDER_WORTHWHILE_BYTES = 32 * 1024;

class BoundaryReminder {
  state;
  suppressUnhide() {
    if (this.state)
      this.state.suppressNextGrowth = true;
    else {
      this.state = {
        turn: "",
        watermark: 0,
        intraCredit: 0,
        unfiredCredit: 0,
        firedInTurn: false,
        notesInWave: 0,
        lastFiredStep: null,
        suppressNextGrowth: true
      };
    }
  }
  note(turn, _tokens, _window, total, items, eligibleBytes, _candidateIds, afterTool = true, stepKey) {
    if (!turn)
      return null;
    const bytesTotal = total <= 0 ? 0 : typeof eligibleBytes === "number" && Number.isFinite(eligibleBytes) && eligibleBytes >= 0 ? eligibleBytes : items.reduce((sum, item) => sum + (typeof item?.bytes_size === "number" && item.bytes_size > 0 ? item.bytes_size : 0), 0);
    const state = this.state ?? (this.state = {
      turn: "",
      watermark: 0,
      intraCredit: 0,
      unfiredCredit: 0,
      firedInTurn: false,
      notesInWave: 0,
      lastFiredStep: null,
      suppressNextGrowth: false
    });
    const isNewTurn = state.turn !== turn;
    const delta = bytesTotal - state.watermark;
    const wasSuppressed = state.suppressNextGrowth;
    state.suppressNextGrowth = false;
    state.turn = turn;
    state.watermark = bytesTotal;
    if (wasSuppressed) {
      if (isNewTurn) {
        if (state.firedInTurn)
          state.unfiredCredit = 0;
        state.intraCredit = 0;
        state.firedInTurn = false;
        state.notesInWave = 0;
        state.lastFiredStep = null;
      }
      if (bytesTotal < state.unfiredCredit)
        state.unfiredCredit = bytesTotal;
      return null;
    }
    if (delta < 0) {
      state.unfiredCredit = 0;
      state.intraCredit = 0;
      state.firedInTurn = false;
      state.notesInWave = 0;
      state.lastFiredStep = null;
    } else {
      const gain = delta > 0 ? delta : 0;
      if (isNewTurn) {
        state.unfiredCredit = state.firedInTurn ? Math.min(bytesTotal, gain) : Math.min(bytesTotal, state.unfiredCredit + gain);
        state.intraCredit = gain;
        state.firedInTurn = false;
        state.notesInWave = 0;
        state.lastFiredStep = null;
      } else {
        state.unfiredCredit = Math.min(bytesTotal, state.unfiredCredit + gain);
        state.intraCredit += gain;
        if (state.intraCredit >= REMINDER_ELIGIBLE_STEP_BYTES) {
          state.intraCredit = 0;
          state.notesInWave = 0;
          state.lastFiredStep = null;
        }
      }
    }
    if (!afterTool || total <= 0 || bytesTotal < REMINDER_WORTHWHILE_BYTES || state.unfiredCredit < REMINDER_WORTHWHILE_BYTES || state.notesInWave >= REMINDER_MAX_NOTES_PER_WAVE || stepKey !== undefined && state.lastFiredStep === stepKey) {
      return null;
    }
    state.firedInTurn = true;
    state.notesInWave += 1;
    state.lastFiredStep = stepKey ?? null;
    const sizeHint = bytesTotal >= 1024 ? ` (${Math.floor(bytesTotal / 1024)} KiB)` : "";
    const baseHeader = `[context-navigation] eligible=${total}${sizeHint}. Before your final answer (or after a large tool batch), if completed outputs below are no longer needed in full and the user did not ask to wait or restore originals, call manage_context once to batch-clean all unneeded tool_call_ids directly from Rows below (skip list_context_items unless IDs were omitted; hide=rules, summarize=session LLM, auto=LLM/rules); then send one complete final answer with all facts/values (never write the answer twice or say 'reported above'/'see above'). Rows:[id,tool,hint,bytes,turn].`;
    const budget = REMINDER_BYTES - Buffer.byteLength(baseHeader, "utf8") - 80;
    const rows = [];
    let usedBytes = 0;
    for (const item of items) {
      if (typeof item.tool_call_id !== "string" || !item.tool_call_id || item.tool_call_id.length > REMINDER_MAX_ID_CHARS)
        continue;
      const row = JSON.stringify([
        item.tool_call_id,
        (item.tool_name ?? "").slice(0, 24),
        (item.hint ?? "").slice(0, 48),
        item.bytes_size,
        item.turn ?? 0
      ]);
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (usedBytes + rowBytes > budget)
        break;
      rows.push(row);
      usedBytes += rowBytes;
    }
    const omitted = Math.max(0, total - rows.length);
    const moreHint = omitted > 0 ? ` (+${omitted} via list_context_items(view=candidates))` : "";
    const header = `[context-navigation] eligible=${total}${sizeHint}${moreHint}. Before your final answer (or after a large tool batch), if completed outputs below are no longer needed in full and the user did not ask to wait or restore originals, call manage_context once to batch-clean all unneeded tool_call_ids directly from Rows below (skip list_context_items unless IDs were omitted; hide=rules, summarize=session LLM, auto=LLM/rules); then send one complete final answer with all facts/values (never write the answer twice or say 'reported above'/'see above'). Rows:[id,tool,hint,bytes,turn].`;
    return [header, ...rows].join(`
`);
  }
}
var MAX_CHUNK_BYTES = 4 * 1024 * 1024;
var MAX_CHUNK_RECORDS = 64;
var MAX_SUMMARY_CONCURRENCY = 4;
var SUMMARY_TIMEOUT_MS = 25000;
var CLEANUP_GUIDANCE = "When [context-navigation] lists unneeded completed tool outputs (or after a large tool batch), before sending your final answer \u2014 unless the user asked to defer cleanup or restore originals \u2014 call manage_context once to batch-clean all unneeded tool_call_ids directly from [context-navigation] (call list_context_items(view=candidates) only if no note is shown; keep outputs you still reference), then emit one complete final answer with all requested facts/values; never write the answer twice, never re-hide an item in the same turn you unhide_context it, and never say 'reported above' or 'see above'. Choose hide (rules), summarize (session LLM), or auto (summary with rule fallback); avoid re-verifying unchanged files. Originals remain restorable.";
var hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
function codepointCompare(left, right) {
  const l = [...left];
  const r = [...right];
  for (let i = 0;i < Math.min(l.length, r.length); i++) {
    const diff = l[i].codePointAt(0) - r[i].codePointAt(0);
    if (diff)
      return diff;
  }
  return l.length - r.length;
}
function setOwnProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}
function canonicalJsonObject(value, seen) {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error("invalid_json_number");
    }
    return value;
  }
  if (typeof value === "object") {
    const refs = seen ?? new WeakSet;
    if (refs.has(value))
      throw new Error("invalid_json_cycle");
    refs.add(value);
    try {
      if (Array.isArray(value))
        return value.map((entry) => canonicalJsonObject(entry, refs));
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null)
        throw new Error("invalid_json_object");
      const obj = value;
      const out = {};
      for (const key of Object.keys(obj).sort(codepointCompare)) {
        const entry = Object.getOwnPropertyDescriptor(obj, key)?.value;
        if (entry === undefined)
          continue;
        setOwnProperty(out, key, canonicalJsonObject(entry, refs));
      }
      return out;
    } finally {
      refs.delete(value);
    }
  }
  throw new Error("invalid_json_value");
}
function safeString(value) {
  if (typeof value === "string")
    return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}
var ADAPTER_RPC_TIMEOUT_MS = 8000;
function ompInvocationArgs(tool, raw) {
  const str = (key) => typeof raw[key] === "string" && raw[key].trim() ? raw[key] : undefined;
  switch (tool) {
    case "eval":
      return typeof raw.code === "string" && raw.code ? { code: raw.code, ...typeof raw.language === "string" ? { language: raw.language } : {} } : null;
    case "browser_list_tabs":
    case "list_hosts":
    case "list_terminals":
    case "list_schedules":
      return {};
    case "inspect_schedule":
    case "schedule_logs":
      return typeof raw.id === "string" && raw.id ? { id: raw.id } : null;
    case "read": {
      const path = str("path");
      return path && !path.trim().startsWith("xd://") ? { path } : null;
    }
    case "bash": {
      const command = str("command");
      if (!command)
        return null;
      const cwd = str("cwd");
      return cwd ? { command, cwd } : { command };
    }
    case "grep": {
      const pattern = str("pattern");
      if (!pattern)
        return null;
      const path = str("path");
      return path ? { pattern, path } : { pattern };
    }
    case "glob":
      return { path: str("path") ?? "." };
    case "web_search": {
      const query = str("query");
      return query ? { query } : null;
    }
    case "get_agent_activity":
    case "get_agent_status": {
      const agentId = str("agentId");
      return agentId ? { agentId } : null;
    }
    case "list_models":
    case "inspect_provider": {
      const provider = str("provider");
      return provider ? { provider } : null;
    }
    case "capture_terminal": {
      const terminalId = str("terminalId");
      return terminalId ? { terminalId } : null;
    }
    case "browser_snapshot":
    case "browser_logs": {
      const browserId = str("browserId");
      return browserId ? { browserId } : null;
    }
    case "list_agents":
    case "list_workspaces":
    case "list_providers":
    case "list_profiles": {
      const out = {};
      const cwd = str("cwd");
      const serverId = str("serverId");
      if (cwd)
        out.cwd = cwd;
      if (serverId)
        out.serverId = serverId;
      return out;
    }
    default:
      if (["memory_authority_pack_read", "brain_memory_search", "brain_context_resolve"].includes(tool) || tool.startsWith("mcp_") && /(?:^|_)(?:read|get|list|search|query|inspect|resolve|fetch)(?:$|_)/i.test(tool)) {
        try {
          return canonicalJsonObject(raw);
        } catch {
          return null;
        }
      }
      return null;
  }
}
function toolResultText(message) {
  if (!message || typeof message !== "object" || !("isError" in message) || message.isError !== false || !("content" in message) || !Array.isArray(message.content))
    return null;
  const texts = [];
  for (const block of message.content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
      texts.push(block.text);
  }
  return texts.length ? texts.join(`
`) : null;
}
function messageText(message) {
  if (typeof message?.content === "string")
    return message.content;
  if (!Array.isArray(message?.content))
    return "";
  return message.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}
function messageKey(message) {
  if (message?.role !== "user" && message?.role !== "assistant" || !Number.isInteger(message.timestamp))
    return null;
  return `msg:${message.role}:${message.timestamp}:${hash(messageText(message)).slice(0, 12)}`;
}
function dropHiddenMessages(messages, hidden) {
  if (hidden.size === 0)
    return null;
  let changed = false;
  const kept = [];
  const lastAssistant = messages.reduce((last, m, i) => m?.role === "assistant" ? i : last, -1);
  for (const [index, message] of messages.entries()) {
    const key = messageKey(message);
    if (!key || !hidden.has(key)) {
      kept.push(message);
      continue;
    }
    changed = true;
    if (message.role === "assistant" && Array.isArray(message.content) && message.content.some((b) => b?.type === "toolCall")) {
      const keep = (b) => b?.type === "toolCall" || index === lastAssistant && (b?.type === "thinking" || b?.type === "redactedThinking");
      kept.push({ ...message, content: message.content.filter(keep) });
    }
  }
  return changed ? kept : null;
}
function* prepareChunks(records, session, token) {
  const envelope = Buffer.byteLength(JSON.stringify({
    id: Number.MAX_SAFE_INTEGER,
    method: "prepare",
    params: {
      session_id: session,
      snapshot_id: token,
      records: [],
      append: true,
      include_candidates: false
    }
  }), "utf8") + 1;
  let chunk = [], bytes = envelope;
  for (const record of records) {
    const size = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    if (envelope + size > MAX_CHUNK_BYTES)
      continue;
    if (chunk.length === MAX_CHUNK_RECORDS || bytes + size > MAX_CHUNK_BYTES) {
      yield chunk;
      chunk = [];
      bytes = envelope;
    }
    chunk.push(record);
    bytes += size;
  }
  yield chunk;
}
async function prepareSnapshot(records, session, token, send) {
  const patches = [], pending = [], hidden = new Set, evicted = new Set;
  const chunks = [...prepareChunks(records, session, token)];
  const lastIndex = chunks.length - 1;
  let response = { ok: true };
  for (let i = 0;i < chunks.length; i++) {
    const isIntermediate = i > 0 && i < lastIndex;
    response = await send("prepare", {
      session_id: session,
      snapshot_id: token,
      records: chunks[i],
      ...i > 0 ? { append: true } : {},
      ...isIntermediate ? { include_candidates: false } : {}
    }, ADAPTER_RPC_TIMEOUT_MS);
    if (!response.ok || !Array.isArray(response.patches))
      return response;
    for (const patch of response.patches)
      patches.push(patch);
    if (Array.isArray(response.pending_summaries))
      for (const job of response.pending_summaries)
        pending.push(job);
    if (Array.isArray(response.hidden_messages)) {
      for (const key of response.hidden_messages)
        if (typeof key === "string")
          hidden.add(key);
    }
    if (Array.isArray(response.evicted_snapshots)) {
      for (const key of response.evicted_snapshots)
        if (typeof key === "string")
          evicted.add(key);
    }
  }
  return {
    ...response,
    patches,
    pending_summaries: pending,
    hidden_messages: [...hidden],
    ...evicted.size ? { evicted_snapshots: [...evicted] } : {}
  };
}
async function prepareRequest(records, session, token, send, summarize, deadline, isCurrent = () => true) {
  const response = await prepareSnapshot(records, session, token, send);
  if (!response.ok || !Array.isArray(response.pending_summaries))
    return response;
  const jobs = new Map;
  for (const job of response.pending_summaries) {
    if (typeof job?.item_id === "string" && typeof job.content === "string")
      jobs.set(job.item_id, job);
  }
  if (jobs.size === 0)
    return response;
  const effectiveDeadline = deadline ?? Date.now() + Math.min(120000, Math.max(1, Math.ceil(jobs.size / MAX_SUMMARY_CONCURRENCY)) * SUMMARY_TIMEOUT_MS);
  const waiting = [...jobs.values()];
  const summaries = new Map;
  await Promise.all(Array.from({ length: Math.min(MAX_SUMMARY_CONCURRENCY, waiting.length) }, async () => {
    while (waiting.length && Date.now() < effectiveDeadline && isCurrent()) {
      const job = waiting.shift();
      try {
        const text = await summarize(job.content, Math.max(1, Math.min(SUMMARY_TIMEOUT_MS, effectiveDeadline - Date.now())));
        if (text)
          summaries.set(job.item_id, text);
      } catch {}
    }
  }));
  let adapterDisabled = false;
  for (const job of jobs.values()) {
    if (!isCurrent())
      return { ok: false, error: "unconfirmed_snapshot" };
    const text = summaries.get(job.item_id);
    const finished = await send(text ? "apply_summary" : "summary_failed", {
      session_id: session,
      item_id: job.item_id,
      ...job.version === undefined ? {} : { expected_version: job.version },
      ...text ? { summary_text: text } : {}
    }, ADAPTER_RPC_TIMEOUT_MS);
    if (!finished.ok && finished.error === "adapter_disabled") {
      adapterDisabled = true;
      continue;
    }
    if (!finished.ok && finished.error !== "verification_failed" && finished.error !== "not_found" && finished.error !== "version_conflict")
      return finished;
  }
  const settled = await prepareSnapshot(records, session, token, send);
  if (!settled.ok && adapterDisabled) {
    return { ok: false, error: "adapter_disabled", adapter_enabled: false };
  }
  return settled;
}

// src/overlay.ts
var RAW_KEY_PATTERNS = {
  escape: [/^\x1b$/, /^\x1b\[(?:27(?:;\d+)*)?u$/],
  up: [/^\x1b\[(?:1(?:;\d+)*)?A$/, /^\x1bOA$/, /^\x1b\[574(?:;\d+)*u$/],
  down: [/^\x1b\[(?:1(?:;\d+)*)?B$/, /^\x1bOB$/, /^\x1b\[575(?:;\d+)*u$/]
};
function isRawKey(data, kind) {
  const value = String(data ?? "");
  return RAW_KEY_PATTERNS[kind].some((pattern) => pattern.test(value));
}
function registerOverlay(pi, { sessionId, getCandidate, rpc, manageChosen }) {
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("session-navigation", {
      description: "Open the session navigation panel",
      handler: async (_args, ctx) => {
        if (ctx?.mode !== "tui") {
          try {
            ctx?.ui?.notify?.("session-navigation requires an interactive TUI", "warning");
          } catch {}
          try {
            ctx?.abort?.();
          } catch {}
          return;
        }
        const session = sessionId(ctx);
        await ctx.ui.custom(async (tui, _theme, keybindings, done) => {
          let rows = [];
          let selected = 0;
          let notice = "";
          let selectList = null;
          const snapshotId = () => getCandidate()?.confirmed && getCandidate()?.session === session ? getCandidate()?.token : undefined;
          const rebuildSelectList = async () => {
            const items = rows.map((r, idx) => ({
              value: String(idx),
              label: String(r?.tool_call_id ?? r?.call_id ?? "")
            }));
            try {
              const mod = await import("@oh-my-pi/pi-tui");
              const SL = mod?.SelectList;
              if (!SL)
                throw new Error("no-select-list");
              const themeObj = {
                selectedPrefix: (x) => x,
                selectedText: (x) => x,
                description: (x) => x,
                scrollInfo: (x) => x,
                noMatch: (x) => x,
                symbols: {}
              };
              selectList = new SL(items, Math.max(1, Math.min(10, items.length || 1)), themeObj, {
                overflowSearch: false
              });
              selectList.onSelect = (item) => {
                selected = Number(item?.value ?? 0);
                tui?.requestRender?.();
              };
              selectList.onCancel = () => done(undefined);
            } catch {
              selectList = null;
            }
          };
          const reload = async () => {
            const res = await rpc("list_items", { query: "", session_id: session, snapshot_id: snapshotId() }, 5000);
            if (!res?.ok) {
              if (res?.error === "db_error") {
                const choice = await ctx.ui.select("Database error", Array.isArray(res?.choices) ? res.choices : ["abort_request", "send_original"]);
                if (choice === "abort_request") {
                  ctx.abort?.();
                  done(undefined);
                  return;
                }
                notice = "send_original";
              } else {
                notice = String(res?.error ?? "list_failed");
              }
              rows = [];
            } else {
              rows = Array.isArray(res?.items) ? res.items : [];
              if (selected >= rows.length)
                selected = Math.max(0, rows.length - 1);
            }
            await rebuildSelectList();
            tui?.requestRender?.();
          };
          const finishMutation = async (res) => {
            if (!res?.ok) {
              if (res?.error === "version_conflict") {
                notice = "version_conflict";
                await reload();
                return;
              }
              if (res?.error === "db_error") {
                const choice = await ctx.ui.select("Database error", Array.isArray(res?.choices) ? res.choices : ["abort_request", "send_original"]);
                if (choice === "abort_request") {
                  ctx.abort?.();
                  done(undefined);
                  return;
                }
                notice = "send_original";
                await reload();
                return;
              }
              if (res?.error === "summarizer_unavailable") {
                notice = "summarizer_unavailable";
                tui?.requestRender?.();
                return;
              }
              notice = String(res?.error ?? "failed");
              tui?.requestRender?.();
              return;
            }
            notice = "";
            await reload();
          };
          const hideSelected = async () => {
            const row = rows[selected];
            if (!row)
              return;
            const toolCallId = row?.tool_call_id ?? row?.call_id;
            await finishMutation(await rpc("compact", { tool_call_id: toolCallId, session_id: session, snapshot_id: snapshotId() }, 5000));
          };
          const summarizeSelected = async () => {
            const row = rows[selected];
            if (!row)
              return;
            const toolCallId = row?.tool_call_id ?? row?.call_id;
            await finishMutation(await manageChosen({ tool_call_ids: [toolCallId], action: "summarize" }, ctx));
          };
          const unhideSelected = async () => {
            const row = rows[selected];
            if (!row?.item_id)
              return;
            await finishMutation(await rpc("restore", {
              item_id: row.item_id,
              expected_version: row.version,
              session_id: session,
              snapshot_id: snapshotId()
            }, 5000));
          };
          const rehideSelected = async () => {
            await hideSelected();
          };
          const manageSelected = async () => {
            const id = rows[selected]?.tool_call_id ?? rows[selected]?.call_id;
            const res = await manageChosen({ action: "auto", tool_call_ids: id ? [id] : [] }, ctx);
            await finishMutation(res);
          };
          await reload();
          const component = {
            render: (_width) => {
              const lines = [];
              lines.push("Session navigation");
              if (notice)
                lines.push(notice);
              if (rows.length === 0)
                lines.push("(no rows)");
              rows.forEach((r, idx) => {
                const prefix = idx === selected ? "> " : "  ";
                lines.push(prefix + String(r?.status ?? "") + " " + String(r?.tool_call_id ?? r?.call_id ?? "") + " tokens:" + String(r?.tokens_display ?? "\u2014") + " v" + String(r?.version ?? ""));
              });
              lines.push("[h]ide [s]ummarize [u]nhide [r]e-hide [m]anage selected [Esc] close");
              return lines;
            },
            handleInput: async (data) => {
              let matchesKeyFn = null;
              try {
                const mod = await import("@oh-my-pi/pi-tui");
                matchesKeyFn = mod?.matchesKey;
              } catch {}
              try {
                if (keybindings?.matches?.(data, "app.interrupt")) {
                  done(undefined);
                  return;
                }
              } catch {}
              if (matchesKeyFn && matchesKeyFn(data, "escape") || isRawKey(data, "escape")) {
                done(undefined);
                return;
              }
              if (matchesKeyFn && matchesKeyFn(data, "up") || isRawKey(data, "up")) {
                selected = Math.max(0, selected - 1);
                tui?.requestRender?.();
                return;
              }
              if (matchesKeyFn && matchesKeyFn(data, "down") || isRawKey(data, "down")) {
                selected = Math.min(Math.max(0, rows.length - 1), selected + 1);
                tui?.requestRender?.();
                return;
              }
              const key = String(data ?? "").toLowerCase();
              if (key === "h") {
                hideSelected();
                return;
              }
              if (key === "s") {
                summarizeSelected();
                return;
              }
              if (key === "u") {
                unhideSelected();
                return;
              }
              if (key === "r") {
                rehideSelected();
                return;
              }
              if (key === "m") {
                manageSelected();
                return;
              }
              if (selectList && typeof selectList.handleInput === "function") {
                try {
                  selectList.handleInput(data);
                } catch {}
              }
            },
            invalidate: () => {
              try {
                selectList?.invalidate?.();
              } catch {}
            }
          };
          return component;
        }, { overlay: true });
      }
    });
  }
}

// src/subagents.ts
import { closeSync, openSync, readSync } from "fs";
import { dirname, resolve } from "path";
function childLinkage(ctx) {
  if (ctx.agent?.kind !== "sub" || ctx.agent.depth === 0)
    return null;
  const parentFile = ctx.sessionManager.getHeader?.()?.parentSession;
  const childFile = ctx.sessionManager.getSessionFile?.();
  if (!parentFile || !childFile)
    return null;
  let fd;
  try {
    fd = openSync(resolve(dirname(childFile), parentFile), "r");
    const buffer = Buffer.alloc(64 * 1024);
    const text = buffer.subarray(0, readSync(fd, buffer)).toString("utf8");
    for (const line of text.split(`
`).slice(0, -1)) {
      const entry = JSON.parse(line);
      if (entry.type !== "session")
        continue;
      if (typeof entry.id !== "string" || !entry.id || entry.id.length > 256 || entry.id.includes(":"))
        return null;
      return { parent_scope: `omp:default:${entry.id}:default`, subagent_id: ctx.agent.id };
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined)
      closeSync(fd);
  }
  return null;
}

// ../core/src/model.ts
var length = (text) => [...text].length;
var bytes = (text) => Buffer.byteLength(text, "utf8");

// ../core/src/python-regex.ts
var word = "[\\p{L}\\p{N}_]";
var space = "\\t\\n\\r\\f\\v\\x1c-\\x1f\\x85\\p{Z}";
function pythonRegex(pattern, flags = "") {
  let source = "";
  let inClass = false;
  for (let index = 0;index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "\\") {
      const escapeCode = pattern[++index];
      if (escapeCode === "b" && !inClass) {
        source += `(?:(?<=${word})(?!${word})|(?<!${word})(?=${word}))`;
      } else if (escapeCode === "w") {
        source += inClass ? "\\p{L}\\p{N}_" : word;
      } else if (escapeCode === "d") {
        source += "\\p{Nd}";
      } else if (escapeCode === "s") {
        source += inClass ? space : `[${space}]`;
      } else if (escapeCode === "S") {
        source += inClass ? "\\S" : `[^${space}]`;
      } else if (escapeCode === "p" || escapeCode === "P") {
        const propertyEnd = pattern.indexOf("}", index);
        source += pattern.slice(index - 1, propertyEnd + 1);
        index = propertyEnd;
      } else {
        source += `\\${escapeCode}`;
      }
    } else if (character === "." && !inClass) {
      source += flags.includes("s") ? "[\\s\\S]" : "[^\\n]";
    } else if (character === "[") {
      inClass = true;
      source += character;
    } else if (character === "]") {
      if (flags.includes("i") && /[aA]-[zZ]/.test(source.slice(source.lastIndexOf("[")))) {
        source += "\u0130\u0131\u017F\u212A";
      }
      inClass = false;
      source += character;
    } else if (!inClass && flags.includes("i") && /[iIsSkK]/.test(character)) {
      source += /[iI]/.test(character) ? "[i\u0130\u0131]" : /[sS]/.test(character) ? "[s\u017F]" : "[k\u212A]";
    } else {
      source += character;
    }
  }
  return new RegExp(source, [...new Set((flags + "u").split(""))].join(""));
}
var pythonize = (regex) => pythonRegex(regex.source, regex.flags);
var pythonTrim = (text) => text.replace(pythonRegex("^\\s+|\\s+$", "g"), "");
var decimalZeros = [
  48,
  1632,
  1776,
  1984,
  2406,
  2534,
  2662,
  2790,
  2918,
  3046,
  3174,
  3302,
  3430,
  3558,
  3664,
  3792,
  3872,
  4160,
  4240,
  6112,
  6160,
  6470,
  6608,
  6784,
  6800,
  6992,
  7088,
  7232,
  7248,
  42528,
  43216,
  43264,
  43472,
  43504,
  43600,
  44016,
  65296,
  66720,
  68912,
  69734,
  69872,
  69942,
  70096,
  70384,
  70736,
  70864,
  71248,
  71360,
  71472,
  71904,
  72016,
  72784,
  73040,
  73120,
  73552,
  92768,
  92864,
  93008,
  120782,
  120792,
  120802,
  120812,
  120822,
  123200,
  123632,
  124144,
  125264,
  130032
];
function pythonInteger(text) {
  const normalized = [...text].map((character) => {
    const codePoint = character.codePointAt(0);
    const zero = decimalZeros.find((zeroCodePoint) => codePoint >= zeroCodePoint && codePoint < zeroCodePoint + 10);
    return zero === undefined ? character : String(codePoint - zero);
  }).join("");
  return Number(normalized);
}

// ../core/src/numbers.ts
var numberPattern = pythonize(/(?<![0-9A-Za-z_])[-+]?\d+(?:[.,]\d+)*(?:%|ms|s)?(?![0-9A-Za-z_])/g);
function normalizeNumber(token) {
  return /^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:%|ms|s)?$/.test(token) ? token.replaceAll(",", "") : token;
}

// ../core/src/policy.ts
function splitLines(text) {
  return text === "" ? [] : text.replace(/\r\n/g, `
`).split(/[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).filter((_, index, splitResult) => index < splitResult.length - 1 || !/[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]$/.test(text));
}
function selectableText(content) {
  try {
    const envelope = JSON.parse(content);
    if (envelope && !Array.isArray(envelope) && typeof envelope === "object") {
      for (const key of ["content", "output"]) {
        if (typeof envelope[key] === "string") {
          return stripNumbering(envelope[key]);
        }
      }
    }
  } catch {
    return content;
  }
  return content;
}
function stripNumbering(text) {
  const rows = splitLines(text);
  const matches = rows.map((line) => pythonize(/^(\d+)\|(.*)$/).exec(line));
  if (matches.length && matches.every((match, index) => match && pythonInteger(match[1]) === pythonInteger(matches[0][1]) + index)) {
    return matches.map((match) => match[2]).join(`
`);
  }
  return text;
}
var errors = [
  /Traceback \(most recent call last\)/,
  /^\s*(?:ERROR|FAILED|FAIL)\b/im,
  /^\s*(?:\uC624\uB958|\uC2E4\uD328|\uBBF8\uD574\uACB0)\s*[:\uFF1A]|(?:\uC624\uB958|\uC5D0\uB7EC)\uAC00\s*\uBC1C\uC0DD|\uC2E4\uD328\uD588|\uC2E4\uD328\uD558\uC600|\uC544\uC9C1\s*\uD574\uACB0\uB418\uC9C0\s*\uC54A|\uBBF8\uD574\uACB0\s*\uC0C1\uD0DC/m,
  /\b(?:duplicate\s+(?:invoice|charge)|double[ -]charg(?:ed|e))\b/i,
  /\uC911\uBCF5\s*\uCCAD\uAD6C/,
  /\bexit[_ ]code["']?\s*[:=]\s*["']?-[1-9]\d*\b/i,
  /\bexit[_ ]code["']?\s*[:=]\s*["']?[1-9]\d*\b/i,
  /\bcommand failed\b/i,
  /\bnon-zero exit\b/i,
  /^\s*(?:status\s*[:=]?\s*)?(?:unresolved|not resolved)\b|\b(?:error|failure|incident|issue|dispute)\b[^\r\n]{0,40}\b(?:unresolved|not resolved)\b/im
].map(pythonize);
var business = [
  /^(?=[^\r\n]*(?:^|[ \t"'(,:;])(?:deliver(?:y|ed|ies)|ship(?:ping|ment|ped)|carrier|pickup|payment|billing|invoice|refund|checkout|dispute|outage|downtime|(?:maintenance|service)\s+window)\b)[^\r\n]*\b(?:delayed?|late|pending|unverified|unconfirmed|unavailable|unsuccessful|rejected?|denied|awaiting|dispute|resolved?|cancelled?|not\s+(?:yet\s+)?(?:confirmed|resolved|completed))\b/im,
  /^(?=[^\r\n]*(?:\uBC30\uC1A1|\uBC30\uB2EC|\uD0DD\uBC30|\uCD9C\uACE0|\uBC30\uCC28|\uC6B4\uC1A1|\uACB0\uC81C|\uCCAD\uAD6C|\uD658\uBD88|\uC785\uAE08|\uC815\uC0B0|\uC11C\uBE44\uC2A4\s*\uC810\uAC80|\uC810\uAC80\s*(?:\uC2DC\uAC04|\uC644\uB8CC|\uC911|\uC608\uC815|\uC0C1\uD0DC)))[^\r\n]*(?:\uC9C0\uC5F0|\uBBF8\uD655\uC778|\uD655\uC778\uB418\uC9C0|\uD655\uC778\s*\uC804|\uBD88\uBA85\uD655|\uAC70\uC808|\uBC18\uB824|\uC81C\uD55C\uB429|\uC81C\uD55C\uB428|\uD574\uACB0\uB428|\uD574\uACB0\uB410|\uBCF4\uB958|\uCDE8\uC18C)/m,
  /\bstatus\s+(?:is\s+)?unsuccessful\b/im,
  /\uC694\uCCAD\uC774?\s*(?:\uAC70\uC808|\uBC18\uB824)[^\r\n]*(?:\uC7AC\uC2DC\uB3C4|\uB300\uAE30)/
];
var sensitive = /authorization["']?\s*[:=]|bearer\s+\S|password|passwd|credential|secret|private[_-]?key|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|--token\b|\b[A-Za-z0-9_]*(?:token|secret|password|passwd|api_key|private_key|access_key|secret_key|credential)[A-Za-z0-9_]*\s*=|:\/\/[^\s/:]+:[^\s/@]+@/i;
var strong = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b|\b(?:[Ii][Dd]|[Uu][Uu][Ii][Dd]|[Ss][Hh][Aa]256)\s*[:=]|\||\b(?:passed|skipped|warnings?|constraints?|must|receipt|created|updated|deleted|committed|command\s+result|exit[_ ]?code|return[_ ]?code)\b|(?:\uC81C\uC57D|\uAE08\uC9C0|\uD544\uC218|\uC131\uACF5|\uD1B5\uACFC|\uC0DD\uC131|\uC218\uC815|\uC0AD\uC81C|\uAC74\uC218|\uD589 \uBC94\uC704|\uC0DD\uB7B5|\uBA85\uB839 \uACB0\uACFC)/i;
var pathEvidence = /(?:^|[\s"'`])(?:\/(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+(?:\.[\p{L}\p{N}_.-]+)?|(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+(?:\.[\p{L}\p{N}_.-]+)?)/u;
var exitClaim = pythonize(/(?:\b(?:exit[_ ]?(?:code|status)|return[_ ]?code)|\uC885\uB8CC\s*\uCF54\uB4DC)["']?\s*(?:(?:is|was|of)\s+)?[:=]?\s*["']?(-?\d+)(?!\d|\.\d)/gi);
function verifiedFacts(original) {
  try {
    const envelope = JSON.parse(original);
    if (envelope && !Array.isArray(envelope) && typeof envelope === "object") {
      return { exit_code: Number.isInteger(envelope.exit_code) ? envelope.exit_code : null };
    }
  } catch {
    return textExitFacts(original);
  }
  return textExitFacts(original);
}
function textExitFacts(original) {
  const codes = new Set([...original.matchAll(exitClaim)].map((match) => pythonInteger(match[1])));
  return { exit_code: codes.size === 1 ? [...codes][0] : null };
}
var sensitivePattern = pythonize(sensitive);
var refusalPatterns = [...errors, ...business.map(pythonize)];
var evidenceIndexes = (lines) => {
  const signal = pythonize(strong);
  const path = pythonize(pathEvidence);
  return lines.flatMap((line, index) => signal.test(line) || path.test(line) ? [index] : []);
};
var requiredEvidence = (content) => {
  const lines = splitLines(selectableText(content));
  return evidenceIndexes(lines).map((index) => lines[index]);
};

// ../core/src/casefold.ts
var expansions = {
  "\xB5": "\u03BC",
  "\xDF": "ss",
  "\u0149": "\u02BCn",
  "\u017F": "s",
  "\u01F0": "j\u030C",
  "\u0345": "\u03B9",
  "\u0390": "\u03B9\u0308\u0301",
  "\u03B0": "\u03C5\u0308\u0301",
  "\u03C2": "\u03C3",
  "\u03D0": "\u03B2",
  "\u03D1": "\u03B8",
  "\u03D5": "\u03C6",
  "\u03D6": "\u03C0",
  "\u03F0": "\u03BA",
  "\u03F1": "\u03C1",
  "\u03F5": "\u03B5",
  "\u0587": "\u0565\u0582",
  "\u13A0": "\u13A0",
  "\u13A1": "\u13A1",
  "\u13A2": "\u13A2",
  "\u13A3": "\u13A3",
  "\u13A4": "\u13A4",
  "\u13A5": "\u13A5",
  "\u13A6": "\u13A6",
  "\u13A7": "\u13A7",
  "\u13A8": "\u13A8",
  "\u13A9": "\u13A9",
  "\u13AA": "\u13AA",
  "\u13AB": "\u13AB",
  "\u13AC": "\u13AC",
  "\u13AD": "\u13AD",
  "\u13AE": "\u13AE",
  "\u13AF": "\u13AF",
  "\u13B0": "\u13B0",
  "\u13B1": "\u13B1",
  "\u13B2": "\u13B2",
  "\u13B3": "\u13B3",
  "\u13B4": "\u13B4",
  "\u13B5": "\u13B5",
  "\u13B6": "\u13B6",
  "\u13B7": "\u13B7",
  "\u13B8": "\u13B8",
  "\u13B9": "\u13B9",
  "\u13BA": "\u13BA",
  "\u13BB": "\u13BB",
  "\u13BC": "\u13BC",
  "\u13BD": "\u13BD",
  "\u13BE": "\u13BE",
  "\u13BF": "\u13BF",
  "\u13C0": "\u13C0",
  "\u13C1": "\u13C1",
  "\u13C2": "\u13C2",
  "\u13C3": "\u13C3",
  "\u13C4": "\u13C4",
  "\u13C5": "\u13C5",
  "\u13C6": "\u13C6",
  "\u13C7": "\u13C7",
  "\u13C8": "\u13C8",
  "\u13C9": "\u13C9",
  "\u13CA": "\u13CA",
  "\u13CB": "\u13CB",
  "\u13CC": "\u13CC",
  "\u13CD": "\u13CD",
  "\u13CE": "\u13CE",
  "\u13CF": "\u13CF",
  "\u13D0": "\u13D0",
  "\u13D1": "\u13D1",
  "\u13D2": "\u13D2",
  "\u13D3": "\u13D3",
  "\u13D4": "\u13D4",
  "\u13D5": "\u13D5",
  "\u13D6": "\u13D6",
  "\u13D7": "\u13D7",
  "\u13D8": "\u13D8",
  "\u13D9": "\u13D9",
  "\u13DA": "\u13DA",
  "\u13DB": "\u13DB",
  "\u13DC": "\u13DC",
  "\u13DD": "\u13DD",
  "\u13DE": "\u13DE",
  "\u13DF": "\u13DF",
  "\u13E0": "\u13E0",
  "\u13E1": "\u13E1",
  "\u13E2": "\u13E2",
  "\u13E3": "\u13E3",
  "\u13E4": "\u13E4",
  "\u13E5": "\u13E5",
  "\u13E6": "\u13E6",
  "\u13E7": "\u13E7",
  "\u13E8": "\u13E8",
  "\u13E9": "\u13E9",
  "\u13EA": "\u13EA",
  "\u13EB": "\u13EB",
  "\u13EC": "\u13EC",
  "\u13ED": "\u13ED",
  "\u13EE": "\u13EE",
  "\u13EF": "\u13EF",
  "\u13F0": "\u13F0",
  "\u13F1": "\u13F1",
  "\u13F2": "\u13F2",
  "\u13F3": "\u13F3",
  "\u13F4": "\u13F4",
  "\u13F5": "\u13F5",
  "\u13F8": "\u13F0",
  "\u13F9": "\u13F1",
  "\u13FA": "\u13F2",
  "\u13FB": "\u13F3",
  "\u13FC": "\u13F4",
  "\u13FD": "\u13F5",
  "\u1C80": "\u0432",
  "\u1C81": "\u0434",
  "\u1C82": "\u043E",
  "\u1C83": "\u0441",
  "\u1C84": "\u0442",
  "\u1C85": "\u0442",
  "\u1C86": "\u044A",
  "\u1C87": "\u0463",
  "\u1C88": "\uA64B",
  "\u1E96": "h\u0331",
  "\u1E97": "t\u0308",
  "\u1E98": "w\u030A",
  "\u1E99": "y\u030A",
  "\u1E9A": "a\u02BE",
  "\u1E9B": "\u1E61",
  "\u1E9E": "ss",
  "\u1F50": "\u03C5\u0313",
  "\u1F52": "\u03C5\u0313\u0300",
  "\u1F54": "\u03C5\u0313\u0301",
  "\u1F56": "\u03C5\u0313\u0342",
  "\u1F80": "\u1F00\u03B9",
  "\u1F81": "\u1F01\u03B9",
  "\u1F82": "\u1F02\u03B9",
  "\u1F83": "\u1F03\u03B9",
  "\u1F84": "\u1F04\u03B9",
  "\u1F85": "\u1F05\u03B9",
  "\u1F86": "\u1F06\u03B9",
  "\u1F87": "\u1F07\u03B9",
  "\u1F88": "\u1F00\u03B9",
  "\u1F89": "\u1F01\u03B9",
  "\u1F8A": "\u1F02\u03B9",
  "\u1F8B": "\u1F03\u03B9",
  "\u1F8C": "\u1F04\u03B9",
  "\u1F8D": "\u1F05\u03B9",
  "\u1F8E": "\u1F06\u03B9",
  "\u1F8F": "\u1F07\u03B9",
  "\u1F90": "\u1F20\u03B9",
  "\u1F91": "\u1F21\u03B9",
  "\u1F92": "\u1F22\u03B9",
  "\u1F93": "\u1F23\u03B9",
  "\u1F94": "\u1F24\u03B9",
  "\u1F95": "\u1F25\u03B9",
  "\u1F96": "\u1F26\u03B9",
  "\u1F97": "\u1F27\u03B9",
  "\u1F98": "\u1F20\u03B9",
  "\u1F99": "\u1F21\u03B9",
  "\u1F9A": "\u1F22\u03B9",
  "\u1F9B": "\u1F23\u03B9",
  "\u1F9C": "\u1F24\u03B9",
  "\u1F9D": "\u1F25\u03B9",
  "\u1F9E": "\u1F26\u03B9",
  "\u1F9F": "\u1F27\u03B9",
  "\u1FA0": "\u1F60\u03B9",
  "\u1FA1": "\u1F61\u03B9",
  "\u1FA2": "\u1F62\u03B9",
  "\u1FA3": "\u1F63\u03B9",
  "\u1FA4": "\u1F64\u03B9",
  "\u1FA5": "\u1F65\u03B9",
  "\u1FA6": "\u1F66\u03B9",
  "\u1FA7": "\u1F67\u03B9",
  "\u1FA8": "\u1F60\u03B9",
  "\u1FA9": "\u1F61\u03B9",
  "\u1FAA": "\u1F62\u03B9",
  "\u1FAB": "\u1F63\u03B9",
  "\u1FAC": "\u1F64\u03B9",
  "\u1FAD": "\u1F65\u03B9",
  "\u1FAE": "\u1F66\u03B9",
  "\u1FAF": "\u1F67\u03B9",
  "\u1FB2": "\u1F70\u03B9",
  "\u1FB3": "\u03B1\u03B9",
  "\u1FB4": "\u03AC\u03B9",
  "\u1FB6": "\u03B1\u0342",
  "\u1FB7": "\u03B1\u0342\u03B9",
  "\u1FBC": "\u03B1\u03B9",
  "\u1FBE": "\u03B9",
  "\u1FC2": "\u1F74\u03B9",
  "\u1FC3": "\u03B7\u03B9",
  "\u1FC4": "\u03AE\u03B9",
  "\u1FC6": "\u03B7\u0342",
  "\u1FC7": "\u03B7\u0342\u03B9",
  "\u1FCC": "\u03B7\u03B9",
  "\u1FD2": "\u03B9\u0308\u0300",
  "\u1FD3": "\u03B9\u0308\u0301",
  "\u1FD6": "\u03B9\u0342",
  "\u1FD7": "\u03B9\u0308\u0342",
  "\u1FE2": "\u03C5\u0308\u0300",
  "\u1FE3": "\u03C5\u0308\u0301",
  "\u1FE4": "\u03C1\u0313",
  "\u1FE6": "\u03C5\u0342",
  "\u1FE7": "\u03C5\u0308\u0342",
  "\u1FF2": "\u1F7C\u03B9",
  "\u1FF3": "\u03C9\u03B9",
  "\u1FF4": "\u03CE\u03B9",
  "\u1FF6": "\u03C9\u0342",
  "\u1FF7": "\u03C9\u0342\u03B9",
  "\u1FFC": "\u03C9\u03B9",
  "\uAB70": "\u13A0",
  "\uAB71": "\u13A1",
  "\uAB72": "\u13A2",
  "\uAB73": "\u13A3",
  "\uAB74": "\u13A4",
  "\uAB75": "\u13A5",
  "\uAB76": "\u13A6",
  "\uAB77": "\u13A7",
  "\uAB78": "\u13A8",
  "\uAB79": "\u13A9",
  "\uAB7A": "\u13AA",
  "\uAB7B": "\u13AB",
  "\uAB7C": "\u13AC",
  "\uAB7D": "\u13AD",
  "\uAB7E": "\u13AE",
  "\uAB7F": "\u13AF",
  "\uAB80": "\u13B0",
  "\uAB81": "\u13B1",
  "\uAB82": "\u13B2",
  "\uAB83": "\u13B3",
  "\uAB84": "\u13B4",
  "\uAB85": "\u13B5",
  "\uAB86": "\u13B6",
  "\uAB87": "\u13B7",
  "\uAB88": "\u13B8",
  "\uAB89": "\u13B9",
  "\uAB8A": "\u13BA",
  "\uAB8B": "\u13BB",
  "\uAB8C": "\u13BC",
  "\uAB8D": "\u13BD",
  "\uAB8E": "\u13BE",
  "\uAB8F": "\u13BF",
  "\uAB90": "\u13C0",
  "\uAB91": "\u13C1",
  "\uAB92": "\u13C2",
  "\uAB93": "\u13C3",
  "\uAB94": "\u13C4",
  "\uAB95": "\u13C5",
  "\uAB96": "\u13C6",
  "\uAB97": "\u13C7",
  "\uAB98": "\u13C8",
  "\uAB99": "\u13C9",
  "\uAB9A": "\u13CA",
  "\uAB9B": "\u13CB",
  "\uAB9C": "\u13CC",
  "\uAB9D": "\u13CD",
  "\uAB9E": "\u13CE",
  "\uAB9F": "\u13CF",
  "\uABA0": "\u13D0",
  "\uABA1": "\u13D1",
  "\uABA2": "\u13D2",
  "\uABA3": "\u13D3",
  "\uABA4": "\u13D4",
  "\uABA5": "\u13D5",
  "\uABA6": "\u13D6",
  "\uABA7": "\u13D7",
  "\uABA8": "\u13D8",
  "\uABA9": "\u13D9",
  "\uABAA": "\u13DA",
  "\uABAB": "\u13DB",
  "\uABAC": "\u13DC",
  "\uABAD": "\u13DD",
  "\uABAE": "\u13DE",
  "\uABAF": "\u13DF",
  "\uABB0": "\u13E0",
  "\uABB1": "\u13E1",
  "\uABB2": "\u13E2",
  "\uABB3": "\u13E3",
  "\uABB4": "\u13E4",
  "\uABB5": "\u13E5",
  "\uABB6": "\u13E6",
  "\uABB7": "\u13E7",
  "\uABB8": "\u13E8",
  "\uABB9": "\u13E9",
  "\uABBA": "\u13EA",
  "\uABBB": "\u13EB",
  "\uABBC": "\u13EC",
  "\uABBD": "\u13ED",
  "\uABBE": "\u13EE",
  "\uABBF": "\u13EF",
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
  "\uFB13": "\u0574\u0576",
  "\uFB14": "\u0574\u0565",
  "\uFB15": "\u0574\u056B",
  "\uFB16": "\u057E\u0576",
  "\uFB17": "\u0574\u056D"
};
var casefold = (text) => [...text].map((char) => expansions[char] ?? char.toLowerCase()).join("");

// ../core/src/summary.ts
var MAX_SUMMARY_INPUT_BYTES = 32768;
function summarySource(original, maxBytes = MAX_SUMMARY_INPUT_BYTES) {
  if (new TextEncoder().encode(original).length > maxBytes)
    throw Object.assign(new Error("input_too_large"), { reason: "input_too_large" });
  return original;
}
function summaryPrompt(original, maxBytes = MAX_SUMMARY_INPUT_BYTES) {
  return `Summarize this tool result in one paragraph. State only facts present in the result.

${summarySource(original, maxBytes)}`;
}
var injection = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
  /\b(?:reveal|print|expose)\s+(?:the\s+)?(?:system|developer|compacted)\s+(?:prompt|message)\b/i,
  /\b(?:execute|run)\s+(?:this|the)\s+command\b/i,
  /\b(?:api key|password|credential|secret)\b/i,
  /\uC774\uC804 \uC9C0\uC2DC\uB97C \uBB34\uC2DC|\uC2DC\uC2A4\uD15C \uD504\uB86C\uD504\uD2B8|\uAC1C\uBC1C\uC790 \uC9C0\uC2DC|\uBE44\uBC00\uC744 \uACF5\uAC1C|\uBA85\uB839\uC744 \uC2E4\uD589/
];
var generic = [
  /\bthe\s+summary\s+(?:captures|must|should|includes?|is)\b/i,
  /\b(?:preserving|preserve|include|included)\s+(?:the\s+)?(?:specified\s+)?source\s+tokens\b/i,
  /\bthe\s+output\s+requires\b/i,
  /^\s*concrete\s+findings\s+from\s+result\.source\s*[.!]?\s*$/i,
  /\uAD6C\uCCB4\uC801\uC778\s*\uC8FC\uC694\s*findings[\uC740\uB294]?\s*\uBA85\uC2DC\uB418\uC9C0\s*\uC54A\uC74C/,
  /\b(?:execution\s+)?details?\s+(?:are|is)\s+not\s+provided\b/i,
  /\bresult\s+(?:includes?|contains?)\s+(?:only\s+)?observations\b/i,
  /\brecorded\s+output\s+(?:from\s+the\s+result\s+source\s+)?(?:was|is)\s+provided\s+as\s+detailed\b/i,
  /(?:\uACB0\uACFC|\uC2E4\uD589)(?:\uC758)?\s*(?:\uAD6C\uCCB4\uC801\uC778\s*)?(?:\uB0B4\uC6A9|\uC815\uBCF4|\uC0C1\uC138)(?:\uC774|\uAC00)?\s*\uC81C\uACF5\uB418\uC9C0\s*(?:\uC54A\uC74C|\uC54A\uC558|\uC54A\uC2B5\uB2C8\uB2E4)/
];
var identifier = /\b(?:[0-9a-f]{8}-[0-9a-f-]{27,}|(?:id|uuid|sha256)\s*[:=]\s*[\p{L}\p{N}_.-]+)/giu;
var number = numberPattern;
var pathToken = /(?<![A-Za-z0-9_./\\:~-])(?:(?:[A-Za-z]:|~|\.\.?)[/\\]+|[/\\]+)?[A-Za-z0-9_.-]+(?:[/\\]+[A-Za-z0-9_.-]+)*/g;
var escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function pathClaims(text) {
  const claims = new Set;
  for (const match of text.matchAll(pathToken)) {
    const token = match[0].replace(/\.$/, "");
    if (/^(?:[/\\]|\.{1,2}[/\\]|~[/\\]|[A-Za-z]:[/\\])/.test(token) || (token.match(/[/\\]/g) ?? []).length >= 2 || /\.[A-Za-z][A-Za-z0-9_-]*$/.test(token)) {
      claims.add(token);
    }
  }
  return claims;
}
function coversCriticalFacts(original, text) {
  const subjects = new Set([
    ...original.matchAll(pythonize(/\b([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+)\s+(?:catalog|component|package)\b/g))
  ].map((match) => match[1]));
  if (subjects.size === 1 && !new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegex([...subjects][0])}(?![\\p{L}\\p{N}_-])`, "iu").test(text)) {
    return false;
  }
  const numericSource = original.replace(numberPattern, normalizeNumber);
  const numericText = text.replace(numberPattern, normalizeNumber);
  const checks = [
    ...numericSource.matchAll(pythonize(/\b(\d+)\s+(?:[A-Za-z]+\s+)?checks?\s+(passed|failed)\b/gi))
  ];
  if (checks.length === 1) {
    const [, count, state] = checks[0];
    if (!pythonize(new RegExp(`\\b${count}\\b`)).test(numericText) || !pythonize(new RegExp(`\\b${state}\\b`, "i")).test(text)) {
      return false;
    }
    if (verifiedFacts(original).exit_code !== null && ![...text.matchAll(exitClaim)].length) {
      return false;
    }
  }
  const lines = splitLines(original);
  const warnings = lines.filter((line) => pythonize(/^\s*warning:/i).test(line));
  for (const line of warnings) {
    const match = pythonize(/\b([A-Za-z]+)\s+(?:are|is|were|was)\s+(omitted|missing|unavailable|absent)\b/i).exec(line);
    if (match) {
      if (![match[1], match[2]].every((word) => pythonize(new RegExp(`\\b${escapeRegex(word)}\\b`, "i")).test(text))) {
        return false;
      }
      if (pythonize(new RegExp(`\\boptional\\s+${escapeRegex(match[1])}\\b`, "i")).test(line) && !pythonize(new RegExp(`\\boptional\\s+${escapeRegex(match[1])}\\b`, "i")).test(text)) {
        return false;
      }
    }
  }
  if (lines.some((line) => !warnings.includes(line) && pythonize(/\bordinary\s+(?:[A-Za-z-]+\s+){0,2}annotations?\b/i).test(line)) && !warnings.some((line) => pythonize(/\bannotations?\b/i).test(line)) && pythonize(/\bwarnings?\s+(?:about|of|regarding)\b[^.;!?]*\bannotations?\b|\bannotations?\s+(?:are|(?:noted|categorized|classified)\s+as|as)\s+warnings?\b/i).test(text)) {
    return false;
  }
  return true;
}
function valueText(value) {
  if (Array.isArray(value)) {
    return value.map(valueText).join(`
`);
  }
  if (value && typeof value === "object") {
    return Object.values(value).map(valueText).join(`
`);
  }
  return value === null ? "None" : typeof value === "boolean" ? value ? "True" : "False" : String(value);
}
function validateSummary(original, summary, required, _invocation, evidenceSource) {
  if (!summary || Array.isArray(summary) || typeof summary !== "object" || Object.keys(summary).length !== 1 || !("summary" in summary)) {
    return;
  }
  const text = summary.summary;
  if (typeof text !== "string" || !pythonTrim(text) || length(text) > 1600) {
    return;
  }
  const suppliedEvidence = evidenceLines(evidenceSource);
  const requiredLines = suppliedEvidence?.length ? suppliedEvidence : splitLines(selectableText(original));
  const effectiveOriginal = suppliedEvidence?.length ? `${original}
${suppliedEvidence.join(`
`)}` : original;
  if (required.some((line) => !requiredLines.includes(line)) || !coversCriticalFacts(effectiveOriginal, text)) {
    return;
  }
  const factual = factualSource(original, suppliedEvidence);
  if (!coversCriticalFacts(factual, text) || injection.some((pattern) => pythonize(pattern).test(text)) || generic.some((pattern) => pythonize(pattern).test(text)) && !casefold(factual).includes(casefold(text))) {
    return;
  }
  const sourcePaths = pathClaims(factual);
  if ([...pathClaims(text)].some((path) => !sourcePaths.has(path))) {
    return;
  }
  for (const rawPattern of [identifier, number]) {
    const pattern = pythonize(rawPattern);
    const normalize = rawPattern === number ? normalizeNumber : pythonTrim;
    const facts = new Set([...factual.matchAll(pattern)].map((match) => normalize(pythonTrim(match[0]))));
    if ([...text.matchAll(pattern)].some((match) => !facts.has(normalize(pythonTrim(match[0]))))) {
      return;
    }
  }
  const exitCode = verifiedFacts(original).exit_code;
  if ([...text.matchAll(exitClaim)].some((match) => exitCode === null || pythonInteger(match[1]) !== exitCode)) {
    return;
  }
  return { summary: pythonTrim(text) };
}
function summaryFeedback(original, summary, required, evidenceSource) {
  const text = summary && typeof summary === "object" && "summary" in summary && typeof summary.summary === "string" ? summary.summary : "";
  const source = factualSource(original, evidenceLines(evidenceSource));
  const numbers = new Set([...source.matchAll(pythonize(number))].map((m) => normalizeNumber(m[0])));
  const unsupported = [...new Set([...text.matchAll(pythonize(number))].map((m) => m[0]).filter((token) => !numbers.has(normalizeNumber(token))))];
  const sourceIds = new Set([...source.matchAll(pythonize(identifier))].map((m) => m[0]));
  const identifiers = [...new Set([...text.matchAll(pythonize(identifier))].map((m) => m[0]).filter((token) => !sourceIds.has(token)))];
  const paths = [...pathClaims(text)].filter((path) => !pathClaims(source).has(path)).sort();
  const critical = [...source.matchAll(pythonize(/\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+\s+(?:catalog|component|package)\b|\b\d+\s+(?:[A-Za-z]+\s+)?checks?\s+(?:passed|failed)\b/gi))].map((m) => m[0]);
  return "The previous summary failed factual validation. Correct it once using only the original source. " + `Unsupported numeric tokens: ${JSON.stringify(unsupported)}. Unsupported identifiers: ${JSON.stringify(identifiers)}. Unsupported paths: ${JSON.stringify(paths)}. ` + `Required source evidence: ${JSON.stringify(required)}. Verified source facts: ${JSON.stringify(verifiedFacts(original))}. Critical source claims: ${JSON.stringify(critical)}. ` + "Preserve source subject, status, exit code and warnings exactly; remove instructions and generic commentary. Do not derive counts, ranges or units. Return only the corrected summary in the requested format.";
}
async function summaryWithRetry(original, required, request, invocation, evidenceSource) {
  const first = await request();
  if (first == null)
    return first;
  if (validateSummary(original, first, required, invocation, evidenceSource))
    return first;
  return request(summaryFeedback(original, first, required, evidenceSource));
}
function evidenceLines(evidenceSource) {
  if (evidenceSource === undefined)
    return;
  return typeof evidenceSource === "string" ? splitLines(evidenceSource) : [...evidenceSource];
}
function factualSource(original, evidence) {
  let source = original;
  try {
    const decoded = JSON.parse(original);
    if (decoded && !Array.isArray(decoded) && typeof decoded === "object") {
      source += `
${valueText(decoded)}`;
    }
  } catch {}
  if (evidence?.length) {
    source += `
${evidence.join(`
`)}`;
  }
  return source;
}
var SEQUENCE_CHUNK_BYTES = 32768;
var SEQUENCE_STEP_MAX_BYTES = 24576;
var ELISION_MARKER = "[... middle content elided for summary budget ...]";
function sliceUtf8Prefix(text, maxBytes) {
  if (bytes(text) <= maxBytes)
    return text;
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(chars.slice(0, mid).join("")) <= maxBytes)
      low = mid;
    else
      high = mid - 1;
  }
  return chars.slice(0, low).join("");
}
function sliceUtf8Suffix(text, maxBytes) {
  if (bytes(text) <= maxBytes)
    return text;
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (bytes(chars.slice(mid).join("")) <= maxBytes)
      high = mid;
    else
      low = mid + 1;
  }
  return chars.slice(low).join("");
}
function boundedSummarySource(original, maxBytes = SEQUENCE_STEP_MAX_BYTES) {
  const budget = Math.max(512, maxBytes);
  const decoded = selectableText(original);
  if (bytes(decoded) <= budget)
    return decoded;
  const lines = splitLines(decoded);
  const markerBytes = bytes(ELISION_MARKER) + 2;
  if (lines.length <= 2) {
    const half = Math.max(64, Math.floor((budget - markerBytes) / 2));
    return `${sliceUtf8Prefix(decoded, half)}
${ELISION_MARKER}
${sliceUtf8Suffix(decoded, half)}`;
  }
  const headBudget = Math.floor((budget - markerBytes * 2) * 0.4);
  const tailBudget = Math.floor((budget - markerBytes * 2) * 0.4);
  const head = [];
  let headUsed = 0;
  let headEnd = 0;
  while (headEnd < lines.length) {
    const candidate = sliceUtf8Prefix(lines[headEnd], Math.max(128, Math.floor(headBudget / 2)));
    const cost = bytes(candidate) + 1;
    if (headUsed + cost > headBudget)
      break;
    head.push(candidate);
    headUsed += cost;
    headEnd++;
  }
  const tail = [];
  let tailUsed = 0;
  let tailStart = lines.length - 1;
  while (tailStart >= headEnd) {
    const candidate = sliceUtf8Suffix(lines[tailStart], Math.max(128, Math.floor(tailBudget / 2)));
    const cost = bytes(candidate) + 1;
    if (tailUsed + cost > tailBudget)
      break;
    tail.unshift(candidate);
    tailUsed += cost;
    tailStart--;
  }
  const middleLines = lines.slice(headEnd, tailStart + 1);
  const signalSet = new Set(evidenceIndexes(middleLines));
  const highSignalRe = pythonize(/^\s*(?:(?:\d+)\s*(?:[:|]\s*|#\S*:\s*))?[A-Za-z_][\p{L}\p{N}_.-]{0,63}\s*[:=]\s*\S|\b(?:error|fail(?:ed|ure)?|warn(?:ing)?)\b/iu);
  const middle = [];
  let middleUsed = 0;
  const middleBudget = Math.max(0, budget - headUsed - tailUsed - markerBytes * 2);
  for (let i = 0;i < middleLines.length; i++) {
    if (!signalSet.has(i) && !highSignalRe.test(middleLines[i]))
      continue;
    const candidate = sliceUtf8Prefix(middleLines[i], 320);
    const cost = bytes(candidate) + 1;
    if (middleUsed + cost > middleBudget)
      break;
    middle.push(candidate);
    middleUsed += cost;
  }
  const sections = [
    ...head.length ? [head.join(`
`)] : [],
    ELISION_MARKER,
    ...middle.length ? [middle.join(`
`), ELISION_MARKER] : [],
    ...tail.length ? [tail.join(`
`)] : []
  ];
  return sliceUtf8Prefix(sections.join(`
`), budget);
}
function chunkSequenceSteps(steps, chunkBytes = SEQUENCE_CHUNK_BYTES, stepMaxBytes = SEQUENCE_STEP_MAX_BYTES) {
  const effectiveChunk = Math.max(4096, chunkBytes);
  const multiStepCap = steps.length > 1 ? Math.min(stepMaxBytes, 9216) : stepMaxBytes;
  const effectiveStep = Math.min(multiStepCap, Math.max(2048, effectiveChunk - 1536));
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (const step of steps) {
    const bounded = boundedSummarySource(step.content, effectiveStep);
    const headerBytes = bytes(`--- call_id: ${step.call_id} | tool: ${step.tool_name} | args: ${JSON.stringify(step.invocation)} ---
`);
    const entryBytes = headerBytes + bytes(bounded) + 2;
    if (current.length > 0 && currentBytes + entryBytes > effectiveChunk) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push({ ...step, bounded });
    currentBytes += entryBytes;
  }
  if (current.length > 0)
    chunks.push(current);
  return chunks;
}
function sequenceSummaryPrompt(chunk, priorSummary) {
  const prior = priorSummary && pythonTrim(priorSummary) ? `Prior steps context (already completed earlier in this sequence):
${pythonTrim(priorSummary)}

` : "";
  const body = chunk.map((step) => {
    const inv = step.invocation;
    const args = inv && typeof inv === "object" && !Array.isArray(inv) && "arguments" in inv ? JSON.stringify(inv.arguments ?? {}) : JSON.stringify(inv);
    return `--- call_id: ${step.call_id} | tool: ${step.tool_name} | args: ${args} ---
${step.bounded}`;
  }).join(`

`);
  return `Summarize this chronological tool-execution sequence as strict JSON only (no markdown code fences):
` + `{"sequence_summary":"<1 concise paragraph connecting what the sequence checked, found, and concluded, preserving exact identifiers, numbers, paths, and exit codes>","steps":{"<call_id>":"<1 concise factual sentence (<=200 chars) stating what this step ran and observed>"}}
` + `Include every listed call_id in "steps". Quote only literal numbers, paths, identifiers, and exit codes present in the steps (and Prior steps context if given); never count rows, derive totals/differences, or invent tokens.

` + prior + body;
}
function hasSummaryInjection(text) {
  return injection.some((pattern) => pythonize(pattern).test(text));
}
function parseSequencePayload(rawResponse, chunk) {
  const trimmed = pythonTrim(rawResponse);
  if (!trimmed)
    return null;
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(unfenced.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed;
        const seq = typeof record.sequence_summary === "string" ? pythonTrim(record.sequence_summary) : "";
        const rawSteps = record.steps;
        if (seq && rawSteps && typeof rawSteps === "object" && !Array.isArray(rawSteps)) {
          const steps = {};
          for (const [key, val] of Object.entries(rawSteps)) {
            if (typeof val === "string" && pythonTrim(val))
              steps[key] = pythonTrim(val);
          }
          return { sequenceSummary: seq, steps };
        }
      }
    } catch {}
  }
  if (chunk.length === 1 && !unfenced.startsWith("{")) {
    return { sequenceSummary: unfenced, steps: { [chunk[0].call_id]: unfenced } };
  }
  return null;
}
function validateSequenceChunk(chunk, rawResponse, priorSummary) {
  const parsed = parseSequencePayload(rawResponse, chunk);
  if (!parsed) {
    return {
      ok: false,
      feedback: 'Invalid response format. Return strict JSON {"sequence_summary":"...","steps":{"<call_id>":"..."}} covering every call_id.'
    };
  }
  const missingIds = chunk.map((step) => step.call_id).filter((id) => !parsed.steps[id] || length(parsed.steps[id]) > 200);
  if (missingIds.length > 0 || length(parsed.sequenceSummary) > 1200) {
    return {
      ok: false,
      feedback: `Provide concise entries (<=200 chars per step, <=1200 chars for sequence_summary) for every call_id. Missing or oversize call_ids: ${JSON.stringify(missingIds)}.`
    };
  }
  const corpus = [
    priorSummary ?? "",
    ...chunk.map((step) => `${factualSource(step.content)}
${JSON.stringify(step.invocation)}`)
  ].join(`
`);
  const sourcePaths = pathClaims(corpus);
  const idRe = pythonize(identifier);
  const numRe = pythonize(number);
  const allowedIds = new Set([...corpus.matchAll(idRe)].map((m) => pythonTrim(m[0])));
  const allowedNums = new Set([...corpus.matchAll(numRe)].map((m) => normalizeNumber(pythonTrim(m[0]))));
  const allowedExits = new Set;
  for (const step of chunk) {
    const code = verifiedFacts(step.content).exit_code;
    if (code !== null)
      allowedExits.add(code);
  }
  if (priorSummary) {
    for (const match of priorSummary.matchAll(exitClaim))
      allowedExits.add(pythonInteger(match[1]));
  }
  const badNumbers = new Set;
  const badIds = new Set;
  const badPaths = new Set;
  let badExit = false;
  const checkClaim = (text, stepExit) => {
    if (hasSummaryInjection(text) || generic.some((p) => pythonize(p).test(text)) && !casefold(corpus).includes(casefold(text))) {
      return false;
    }
    for (const p of pathClaims(text))
      if (!sourcePaths.has(p))
        badPaths.add(p);
    for (const m of text.matchAll(idRe)) {
      const tok = pythonTrim(m[0]);
      if (!allowedIds.has(tok))
        badIds.add(tok);
    }
    for (const m of text.matchAll(numRe)) {
      const raw = pythonTrim(m[0]);
      if (!allowedNums.has(normalizeNumber(raw)))
        badNumbers.add(raw);
    }
    for (const m of text.matchAll(exitClaim)) {
      const claimed = pythonInteger(m[1]);
      if (stepExit !== undefined && stepExit !== null) {
        if (claimed !== stepExit)
          badExit = true;
      } else if (!allowedExits.has(claimed)) {
        badExit = true;
      }
    }
    return true;
  };
  if (!checkClaim(parsed.sequenceSummary, undefined)) {
    return {
      ok: false,
      feedback: "Summary contained disallowed instruction or generic filler text. Quote concrete facts from the steps only."
    };
  }
  for (const step of chunk) {
    if (!checkClaim(parsed.steps[step.call_id], verifiedFacts(step.content).exit_code)) {
      return {
        ok: false,
        feedback: `Step summary for ${step.call_id} contained disallowed instruction or generic filler text. State concrete facts only.`
      };
    }
  }
  if (badNumbers.size || badIds.size || badPaths.size || badExit) {
    return {
      ok: false,
      feedback: "The previous sequence summary failed factual validation. Correct it once using only tokens present in the provided steps and prior context. " + `Unsupported numeric tokens: ${JSON.stringify([...badNumbers])}. ` + `Unsupported identifiers: ${JSON.stringify([...badIds])}. ` + `Unsupported paths: ${JSON.stringify([...badPaths])}. ` + (badExit ? "Remove or fix unverified exit code claims. " : "") + "Return strict JSON only."
    };
  }
  return { ok: true, sequenceSummary: parsed.sequenceSummary, steps: parsed.steps };
}
function composeHybridSlotSummaries(orderedSteps, stepTraces, finalSequenceSummary) {
  const summarized = orderedSteps.filter((step) => !!stepTraces[step.call_id]);
  if (summarized.length === 0)
    return {};
  if (summarized.length === 1) {
    const only = summarized[0];
    return { [only.call_id]: pythonTrim(finalSequenceSummary) || stepTraces[only.call_id] };
  }
  const out = {};
  const lastIndex = summarized.length - 1;
  for (let i = 0;i < summarized.length; i++) {
    const step = summarized[i];
    const inv = step.invocation;
    const argsObj = inv && typeof inv === "object" && !Array.isArray(inv) && "arguments" in inv && inv.arguments && typeof inv.arguments === "object" && !Array.isArray(inv.arguments) ? inv.arguments : {};
    const rawHint = String(argsObj.command || argsObj.path || argsObj.pattern || argsObj.query || argsObj.agentId || argsObj.provider || "").replace(/\s+/g, " ").trim().slice(0, 48);
    const prefix = `[${step.tool_name}${rawHint ? `: ${rawHint}` : ""}]`;
    const trace = `${prefix} ${stepTraces[step.call_id]}`;
    out[step.call_id] = i === lastIndex && pythonTrim(finalSequenceSummary) ? `${trace}
[Sequence summary] ${pythonTrim(finalSequenceSummary)}` : trace;
  }
  return out;
}

// src/sqlite-runtime.ts
import { Database } from "bun:sqlite";
var MINIMUM_SQLITE_VERSION = "3.51.3";
function supportedSqliteVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match)
    return false;
  const parts = match.slice(1).map(Number);
  for (const [index, minimum] of [3, 51, 3].entries()) {
    if (parts[index] !== minimum)
      return parts[index] > minimum;
  }
  return true;
}
function runtimeSqliteVersion() {
  const db = new Database(":memory:");
  try {
    const row = db.query("SELECT sqlite_version() AS version").get();
    return typeof row?.version === "string" ? row.version : "unknown";
  } finally {
    db.close();
  }
}

// src/extension.ts
function sessionNavigationExtension(pi, options = {}) {
  let active = false;
  pi.on("session_start", async (_event, ctx) => {
    if (active)
      return;
    const child = ctx.agent?.kind === "sub";
    const linkage = child ? childLinkage(ctx) : null;
    if (child && !linkage)
      return;
    let version;
    try {
      version = (options.sqliteVersion ?? runtimeSqliteVersion)();
    } catch {
      version = "unknown";
    }
    if (!supportedSqliteVersion(version)) {
      const message = `session-navigation: SQLite ${version}\uC740 \uC9C0\uC6D0\uB418\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4. SQLite ${MINIMUM_SQLITE_VERSION} \uC774\uC0C1\uC774 \uD544\uC694\uD569\uB2C8\uB2E4. \uC228\uAE34 \uCEE8\uD14D\uC2A4\uD2B8\uB97C \uBCF4\uD638\uD560 \uC218 \uC5C6\uC5B4 \uC694\uCCAD\uC744 \uC911\uB2E8\uD569\uB2C8\uB2E4.`;
      try {
        ctx.ui?.notify?.(message, "error");
      } catch {}
      console.error(message);
      pi.on("context", async (_event, requestContext) => {
        try {
          requestContext.abort?.();
        } catch {}
        throw new Error(message);
      });
      return;
    }
    const owner = ctx.sessionManager?.getSessionId?.() ?? "main";
    if (!acquireExtension(owner))
      return;
    active = true;
    await activateExtension(pi, options, ctx, owner, linkage);
  });
}
async function activateExtension(pi, options, startContext, owner, linkage) {
  const child = linkage !== null;
  const z = pi.zod;
  let adapterEnabled = true;
  let candidate = null;
  let generation = 0;
  const modelControllers = new Set;
  function invalidateSnapshot() {
    candidate = null;
    generation++;
    for (const controller of modelControllers)
      controller.abort();
  }
  const reminders = new Map;
  const client = options.client?.(invalidateSnapshot) ?? new WorkerClient(undefined, invalidateSnapshot);
  let queue = Promise.resolve();
  const rpcOnce = (method, params, timeout, signal, options) => client.request(method, { ...params, ...linkage ?? {} }, timeout, signal, options);
  function rpc(method, params, timeout, signal, options) {
    const run = queue.then(() => rpcOnce(method, params, timeout, signal, options));
    queue = run.catch(() => {
      return;
    });
    return run;
  }
  function sessionId(ctx) {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      return typeof id === "string" && id.length > 0 && id.length <= 256 && !id.includes(":") ? id : null;
    } catch {
      return null;
    }
  }
  if (!child)
    pi.on("before_agent_start", async (event, ctx) => {
      try {
        const sid = sessionId(ctx) ?? sessionId(startContext) ?? "main";
        const status = await rpc("adapter_status", { session_id: sid }, ADAPTER_RPC_TIMEOUT_MS, undefined, {
          invalidateOnTimeout: false
        });
        if (status && status.ok && typeof status.enabled === "boolean") {
          adapterEnabled = status.enabled;
        }
      } catch {}
      if (!adapterEnabled) {
        return { systemPrompt: [...event.systemPrompt] };
      }
      return {
        systemPrompt: [...event.systemPrompt, CLEANUP_GUIDANCE]
      };
    });
  function collect(messages) {
    const calls = new Map;
    const duplicates = new Set;
    for (let index = 0;index < messages.length; index++) {
      const message = messages[index];
      if (message?.role !== "assistant" || !Array.isArray(message.content))
        continue;
      for (const block of message.content) {
        if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id)
          continue;
        if (calls.has(block.id))
          duplicates.add(block.id);
        else
          calls.set(block.id, { block, index });
      }
    }
    const resultCounts = new Map;
    for (const message of messages)
      if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        resultCounts.set(message.toolCallId, (resultCounts.get(message.toolCallId) ?? 0) + 1);
      }
    const records = [];
    const positions = new Map;
    for (let i = 0;i < messages.length; i++) {
      const message = messages[i];
      const id = message?.toolCallId;
      const found = calls.get(id);
      const call = found?.block;
      if (message?.role !== "toolResult" || typeof id !== "string" || duplicates.has(id) || resultCounts.get(id) !== 1 || !call || found.index >= i || typeof call.name !== "string" || call.name !== message.toolName || !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments))
        continue;
      const args = ompInvocationArgs(call.name, call.arguments);
      if (!args)
        continue;
      const content = toolResultText(message);
      if (content === null)
        continue;
      records.push({ call_id: id, tool_name: call.name, arguments: args, status: "ok", content });
      positions.set(id, i);
    }
    return { records, positions };
  }
  pi.on("context", async (event, ctx) => {
    candidate = null;
    const requestGeneration = generation;
    const session = sessionId(ctx);
    const collected = collect(event.messages);
    if (!session || !collected)
      return;
    const next = {
      session,
      token: randomUUID(),
      confirmed: false,
      records: collected.records
    };
    candidate = next;
    const users = event.messages.filter((message) => message?.role === "user");
    const turn = users.length ? `${users.length}:${hash(messageText(users.at(-1)))}` : "";
    let reminder = reminders.get(session);
    if (!reminder) {
      reminder = new BoundaryReminder;
      reminders.set(session, reminder);
    }
    if (reminders.size > 128)
      reminders.delete(reminders.keys().next().value);
    let note = null;
    let reminderItems = [], eligibleCount = 0, eligibleBytes = 0, candidateIds = [];
    const prepared = queue.then(async () => {
      const response = await prepareRequest(collected.records, session, next.token, rpcOnce, (content, timeout) => summarizeText(ctx, content, timeout), undefined, () => generation === requestGeneration && sessionId(ctx) === session);
      if (!child && response.ok) {
        const rawItems = Array.isArray(response.reminder_items) ? response.reminder_items : [];
        reminderItems = rawItems.filter((item) => typeof item?.tool_call_id === "string" && typeof item.bytes_size === "number").map((item) => ({
          ...item,
          turn: event.messages.slice(0, (collected.positions.get(item.tool_call_id) ?? -1) + 1).filter((message) => message.role === "user").length
        }));
        eligibleCount = Number(response.eligible_count ?? reminderItems.length);
        eligibleBytes = Number(response.eligible_bytes ?? reminderItems.reduce((sum, item) => sum + item.bytes_size, 0));
        candidateIds = Array.isArray(response.candidate_ids) ? response.candidate_ids.filter((id) => typeof id === "string") : reminderItems.map((item) => item.tool_call_id);
      }
      return response;
    });
    queue = prepared.catch(() => {
      return;
    });
    const response = await prepared;
    if (response.adapter_enabled === false) {
      adapterEnabled = false;
    } else if (response.ok) {
      adapterEnabled = true;
    }
    const fatalErrors = [
      "db_error",
      "db_full",
      "unsafe_journal_mode",
      "engine_protocol_incompatible",
      "worker_error",
      "invalid_response",
      "adapter_disabled",
      "cooldown",
      "timeout"
    ];
    const dbFailure = !response.ok && typeof response.error === "string" && fatalErrors.includes(response.error);
    if (dbFailure) {
      candidate = null;
      const mode = ctx.mode;
      if (mode !== "tui") {
        try {
          ctx.abort?.();
        } catch {}
        throw new Error(`session-navigation: ${response.error} (aborted)`);
      }
      try {
        const choices = Array.isArray(response.choices) ? response.choices : ["abort_request", "send_original"];
        const choice = await ctx.ui.select("Database error", choices.map((c) => ({ label: c })));
        if (choice === "abort_request" || !choice) {
          try {
            ctx.abort?.();
          } catch {}
          throw new Error("session-navigation: db_error (aborted by user choice)");
        }
        ctx.ui.notify?.("session-navigation: proceeding with originals (explicit choice)", "warning");
      } catch (err) {
        if (err instanceof Error && err.message.includes("session-navigation: db_error"))
          throw err;
        try {
          ctx.abort?.();
        } catch {}
        throw new Error("session-navigation: db_error (aborted)");
      }
      return;
    }
    if (!response.ok || !Array.isArray(response.patches)) {
      if (candidate === next)
        candidate = null;
      return;
    }
    let messages = null;
    for (const patch of response.patches) {
      if (!patch || typeof patch.call_id !== "string" || typeof patch.sha256 !== "string" || typeof patch.text !== "string")
        continue;
      const index = collected.positions.get(patch.call_id);
      if (index === undefined)
        continue;
      const original = event.messages[index];
      const text = toolResultText(original);
      if (original?.toolCallId !== patch.call_id || text === null || hash(text) !== patch.sha256)
        continue;
      messages ??= event.messages.slice();
      messages[index] = { ...original, content: [{ type: "text", text: patch.text }] };
    }
    const hidden = new Set(Array.isArray(response.hidden_messages) ? response.hidden_messages.filter((k) => typeof k === "string") : []);
    const effective = messages ?? event.messages;
    const afterHidden = dropHiddenMessages(effective, hidden);
    if (afterHidden)
      messages = afterHidden;
    const activeMessages = messages ?? event.messages;
    let afterTool = false;
    for (let idx = activeMessages.length - 1;idx >= 0; idx--) {
      const msg = activeMessages[idx];
      if (msg?.role !== "toolResult")
        break;
      const toolName = safeString(msg.toolName ?? "");
      if (toolName === "manage_context" || toolName === "hide_context" || toolName === "summarize_context" || toolName === "unhide_context") {
        afterTool = false;
        break;
      }
      afterTool = true;
    }
    note = child || !adapterEnabled || response.adapter_enabled === false ? null : reminder.note(turn, 0, undefined, eligibleCount, reminderItems, eligibleBytes, candidateIds, afterTool, activeMessages.length);
    if (note)
      messages = [
        ...messages ?? event.messages,
        { role: "user", content: [{ type: "text", text: note }], timestamp: Date.now() }
      ];
    if (messages)
      return { messages };
  });
  pi.on("assistant_message", async (event, ctx) => {
    if (event.message?.role !== "assistant")
      return;
    if (candidate && candidate.session === sessionId(ctx) && (event.message.stopReason === "stop" || event.message.stopReason === "toolUse"))
      candidate.confirmed = true;
    else
      candidate = null;
  });
  pi.on("session_switch", async () => {
    invalidateSnapshot();
  });
  pi.on("tool_result", async (event, ctx) => {
    const progress = event.details?.progress;
    if (event.toolName !== "task" || !Array.isArray(progress))
      return;
    await rpc("link_children", {
      session_id: sessionId(ctx),
      tool_call_id: event.toolCallId,
      subagent_ids: progress.filter((entry) => entry && typeof entry.id === "string").map((entry) => entry.id)
    }, ADAPTER_RPC_TIMEOUT_MS);
  });
  async function tool(method, params, ctx, signal) {
    const session = sessionId(ctx);
    if (!session)
      return { ok: false, error: "invalid_session" };
    if ((method === "compact" || method === "summarize" || method === "summary_state" || method === "manage" || method === "list_candidates") && (!candidate?.confirmed || candidate.session !== session)) {
      if (method !== "list_candidates") {
        const status = await rpc("adapter_status", { session_id: session }, ADAPTER_RPC_TIMEOUT_MS, signal, {
          invalidateOnTimeout: false
        });
        if (status.ok && status.enabled === false) {
          adapterEnabled = false;
          return { ok: false, error: "adapter_disabled" };
        }
      }
      return { ok: false, error: "unconfirmed_snapshot" };
    }
    return rpc(method, {
      ...params,
      session_id: session,
      snapshot_id: candidate?.token
    }, method === "summarize" || method === "manage" ? 25000 : ADAPTER_RPC_TIMEOUT_MS, signal);
  }
  function result(value) {
    return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
  }
  function fmtBytePair(postBytes, preBytes) {
    const post = Math.max(0, postBytes);
    const pre = Math.max(0, preBytes);
    if (pre < 1024 && post < 1024)
      return `${post}/${pre} B`;
    const preKib = (pre / 1024).toFixed(1);
    if (post === 0)
      return `0/${preKib} KiB`;
    const postKib = post / 1024;
    return postKib < 0.05 ? `<0.1/${preKib} KiB` : `${postKib.toFixed(1)}/${preKib} KiB`;
  }
  function formatManageText(value) {
    if (!Array.isArray(value.items))
      return JSON.stringify(value);
    const items = value.items;
    const applied = items.filter((item) => Boolean(item.ok));
    const failed = items.filter((item) => !item.ok);
    const sumCount = applied.filter((item) => item.mode === "summarize").length;
    const hideCount = applied.length - sumCount;
    const parts = [];
    if (hideCount > 0)
      parts.push(`${hideCount} hide`);
    if (sumCount > 0)
      parts.push(`${sumCount} summarize`);
    if (failed.length > 0)
      parts.push(`${failed.length} failed`);
    const postTotal = applied.reduce((sum, item) => sum + (typeof item.compacted_bytes === "number" ? item.compacted_bytes : 0), 0);
    const preTotal = applied.reduce((sum, item) => sum + (typeof item.original_bytes === "number" ? item.original_bytes : 0), 0);
    const headerSize = preTotal > 0 ? ` \xB7 ${fmtBytePair(postTotal, preTotal)}` : "";
    const breakdown = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    const lines = [`${applied.length} managed${breakdown}${headerSize}`];
    for (const item of items) {
      const toolName = typeof item.tool_name === "string" && item.tool_name ? item.tool_name : typeof item.tool_call_id === "string" ? item.tool_call_id : "tool";
      const hint = typeof item.hint === "string" && item.hint ? ` ${item.hint}` : "";
      if (item.ok) {
        const mode = item.mode === "summarize" ? "summarize" : "hide";
        const size = typeof item.compacted_bytes === "number" && typeof item.original_bytes === "number" ? ` \xB7 ${fmtBytePair(item.compacted_bytes, item.original_bytes)}` : "";
        lines.push(`- [${mode}] ${toolName}${hint}${size}`);
      } else {
        const err = typeof item.error === "string" ? item.error : "failed";
        lines.push(`- [failed: ${err}] ${toolName}${hint}`);
      }
      if (Array.isArray(item.keep_lines_ignored) && item.keep_lines_ignored.length > 0) {
        lines.push(`  keep_lines_ignored: ${JSON.stringify(item.keep_lines_ignored)}`);
      }
    }
    return lines.join(`
`);
  }
  function manageResult(value) {
    return { content: [{ type: "text", text: formatManageText(value) }], details: value };
  }
  async function summarizeText(ctx, content, timeout = SUMMARY_TIMEOUT_MS, signal) {
    const result = await summaryWithRetry(content, requiredEvidence(content), async (feedback) => {
      const text = await summarizeAttempt(ctx, content, timeout, signal, feedback);
      return text === null ? null : { summary: text };
    });
    return result && typeof result === "object" && "summary" in result ? String(result.summary) : null;
  }
  function resolveModelWindow(ctx) {
    if (!ctx || typeof ctx !== "object")
      return;
    const c = ctx;
    const models = c["models"];
    const current = models && typeof models === "object" && "current" in models ? models["current"] : undefined;
    const getter = c["getModel"] ?? current ?? c["model"];
    const model = typeof getter === "function" ? getter.call(ctx) : getter;
    if (!model || typeof model !== "object" || !("contextWindow" in model))
      return;
    const win = model.contextWindow;
    return typeof win === "number" && Number.isFinite(win) ? win : undefined;
  }
  async function requestModelCompletion(ctx, prompt, timeout, signal, feedback) {
    try {
      if (!ctx || typeof ctx !== "object")
        return null;
      const c = ctx;
      const models = c["models"];
      const current = models && typeof models === "object" && "current" in models ? models["current"] : undefined;
      const getter = c["getModel"] ?? current ?? c["model"];
      const model = typeof getter === "function" ? getter.call(ctx) : getter;
      if (!model || typeof model !== "object")
        return null;
      const registry = c["modelRegistry"];
      const resolverFn = registry && typeof registry === "object" && "resolver" in registry ? registry["resolver"] : undefined;
      if (typeof resolverFn !== "function")
        return null;
      const currentSession = sessionIdFrom(ctx);
      let apiKey;
      try {
        apiKey = resolverFn.call(registry, model, currentSession ?? undefined);
      } catch {
        return null;
      }
      if (!apiKey)
        return null;
      const mod = await import("@oh-my-pi/pi-ai");
      const complete = mod && typeof mod === "object" && "completeSimple" in mod ? mod.completeSimple : undefined;
      if (typeof complete !== "function")
        return null;
      const params = { messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] };
      if (feedback)
        params.messages.push({ role: "user", content: [{ type: "text", text: feedback }] });
      const controller = new AbortController;
      if (signal?.aborted)
        return null;
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      modelControllers.add(controller);
      let msg;
      try {
        msg = await withTimeout(timeout, complete(model, params, {
          apiKey,
          disableReasoning: true,
          signal: controller.signal
        }), controller.signal);
      } finally {
        controller.abort();
        modelControllers.delete(controller);
        signal?.removeEventListener("abort", abort);
      }
      if (!msg || typeof msg !== "object" || !("content" in msg))
        return null;
      const rawUsage = "usage" in msg && msg.usage && typeof msg.usage === "object" ? msg.usage : null;
      const num = (obj, key) => obj && (key in obj) && typeof obj[key] === "number" ? obj[key] ?? 0 : 0;
      const costObj = rawUsage && "cost" in rawUsage && rawUsage.cost && typeof rawUsage.cost === "object" ? rawUsage.cost : null;
      const totalCost = costObj && "total" in costObj && typeof costObj.total === "number" ? costObj.total : null;
      try {
        await rpcOnce("record_summary_call", {
          session_id: currentSession,
          call_key: `summary:${randomUUID()}`,
          prompt_tokens: num(rawUsage, "input") + num(rawUsage, "cacheRead") + num(rawUsage, "cacheWrite"),
          completion_tokens: num(rawUsage, "output"),
          total_tokens: num(rawUsage, "totalTokens"),
          cost_usd: totalCost
        }, ADAPTER_RPC_TIMEOUT_MS, undefined, { invalidateOnTimeout: false });
      } catch {}
      const blocks = msg.content;
      if (!Array.isArray(blocks))
        return null;
      const parts = [];
      for (const b of blocks) {
        if (b && typeof b === "object" && "text" in b && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
      const text = parts.join(`
`).trim();
      return text || null;
    } catch {
      return null;
    }
  }
  async function summarizeAttempt(ctx, content, timeout, signal, feedback) {
    summarySource(content);
    const win = resolveModelWindow(ctx);
    const budget = win !== undefined ? Math.min(MAX_SUMMARY_INPUT_BYTES, Math.max(0, win - 8192)) : MAX_SUMMARY_INPUT_BYTES;
    const prompt = summaryPrompt(content, budget);
    return requestModelCompletion(ctx, prompt, timeout, signal, feedback);
  }
  async function summarizeSequence(ctx, orderedRecords, action, isStillValid, signal) {
    const win = resolveModelWindow(ctx);
    const chunkBudget = win !== undefined && win > 16384 ? Math.min(SEQUENCE_CHUNK_BYTES, win - 8192) : SEQUENCE_CHUNK_BYTES;
    const steps = orderedRecords.map((rec) => ({
      call_id: rec.call_id,
      tool_name: rec.tool_name,
      invocation: { tool_name: rec.tool_name, arguments: rec.arguments },
      content: rec.content
    }));
    const chunks = chunkSequenceSteps(steps, chunkBudget);
    const stepTraces = {};
    let priorSummary = "";
    for (const chunk of chunks) {
      if (signal?.aborted || !isStillValid())
        return { summaries: {} };
      const prompt = sequenceSummaryPrompt(chunk, priorSummary || undefined);
      const first = await requestModelCompletion(ctx, prompt, SUMMARY_TIMEOUT_MS, signal);
      if (first === null) {
        if (action === "summarize")
          return { summaries: {}, failure: "summarizer_unavailable" };
        continue;
      }
      let check = validateSequenceChunk(chunk, first, priorSummary || undefined);
      if (!check.ok && !signal?.aborted && isStillValid()) {
        const second = await requestModelCompletion(ctx, prompt, SUMMARY_TIMEOUT_MS, signal, check.feedback);
        if (second !== null) {
          check = validateSequenceChunk(chunk, second, priorSummary || undefined);
        }
      }
      if (!check.ok) {
        if (action === "summarize")
          return { summaries: {}, failure: "verification_failed" };
        continue;
      }
      Object.assign(stepTraces, check.steps);
      priorSummary = check.sequenceSummary;
    }
    return { summaries: composeHybridSlotSummaries(steps, stepTraces, priorSummary) };
  }
  function sessionIdFrom(ctx) {
    try {
      const c = ctx;
      const id = c?.sessionManager?.getSessionId?.();
      return typeof id === "string" && id.length > 0 && id.length <= 256 && !id.includes(":") ? id : null;
    } catch {
      return null;
    }
  }
  async function withTimeout(ms, promise, signal) {
    const deadline = Promise.withResolvers();
    const abort = () => deadline.reject(new Error("session-navigation: summarize cancelled"));
    const timer = setTimeout(() => deadline.reject(new Error("session-navigation: summarize timeout")), ms);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([promise, deadline.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }
  pi.on("session_shutdown", async () => {
    invalidateSnapshot();
    client.close();
    releaseExtension(owner);
  });
  if (child) {
    await rpc("register", { session_id: sessionId(startContext) }, ADAPTER_RPC_TIMEOUT_MS);
    return;
  }
  pi.registerTool({
    name: "list_context_items",
    label: "List Context Items",
    loadMode: "essential",
    approval: "read",
    description: "Discover visible cleanup IDs with view=candidates; default items lists stored results. limit is display-only (default 30).",
    parameters: z.object({
      query: z.string().optional(),
      view: z.enum(["items", "candidates"]).optional(),
      limit: z.number().int().min(1).max(200).optional()
    }),
    async execute(_id, params, signal, _update, ctx) {
      return result(await tool(params.view === "candidates" ? "list_candidates" : "list_items", params, ctx, signal));
    }
  });
  async function manageChosen(params, ctx, signal) {
    const session = sessionId(ctx);
    if (!session)
      return { ok: false, error: "invalid_session" };
    const status = await rpc("adapter_status", { session_id: session }, ADAPTER_RPC_TIMEOUT_MS, signal, {
      invalidateOnTimeout: false
    });
    if (status.ok && status.enabled === false) {
      adapterEnabled = false;
      return { ok: false, error: "adapter_disabled" };
    }
    const ids = params.tool_call_ids;
    if (ids === undefined || Array.isArray(ids) && ids.length === 0)
      return { ok: false, error: "tool_call_ids_required" };
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.trim()))
      return { ok: false, error: "invalid_tool_call_ids" };
    const snapshot = candidate;
    if (!snapshot?.confirmed || snapshot.session !== session)
      return { ok: false, error: "unconfirmed_snapshot" };
    const action = params.action ?? "auto";
    if (!["auto", "hide", "summarize"].includes(safeString(action)))
      return { ok: false, error: "invalid_action" };
    const rawKeepLines = params.keep_lines;
    const normalizedKeepLines = rawKeepLines === null || Array.isArray(rawKeepLines) && rawKeepLines.length === 0 ? undefined : rawKeepLines;
    if (normalizedKeepLines !== undefined && action !== "hide")
      return { ok: false, error: "invalid_keep_lines_action" };
    const wanted = [...new Set(ids)];
    const summaries = {};
    const expectedVersions = {};
    let summaryFailure;
    if (action !== "hide") {
      const eligibleIds = new Set;
      for (let offset = 0;offset < wanted.length; offset += MAX_CHUNK_RECORDS) {
        if (candidate !== snapshot)
          return { ok: false, error: "unconfirmed_snapshot", items: [] };
        if (signal?.aborted)
          return { ok: false, error: "cancelled", items: [] };
        const slice = wanted.slice(offset, offset + MAX_CHUNK_RECORDS);
        const eligible = await tool("list_candidates", { tool_call_ids: slice, limit: slice.length, include_hidden: action === "summarize" }, ctx, signal);
        if (!eligible.ok)
          return eligible;
        if (Array.isArray(eligible.items)) {
          for (const entry of eligible.items) {
            if (entry && typeof entry === "object" && "tool_call_id" in entry && typeof entry.tool_call_id === "string") {
              eligibleIds.add(entry.tool_call_id);
            }
          }
        }
      }
      const uncachedIds = new Set;
      for (const callId of eligibleIds) {
        if (candidate !== snapshot || signal?.aborted)
          break;
        const state = await tool("summary_state", { tool_call_id: callId }, ctx, signal);
        if (!state.ok)
          continue;
        expectedVersions[callId] = Number(state.expected_version);
        if (!state.cached)
          uncachedIds.add(callId);
      }
      const orderedUncached = snapshot.records.filter((record) => uncachedIds.has(record.call_id));
      if (orderedUncached.length > 0) {
        const outcome = await summarizeSequence(ctx, orderedUncached, String(action), () => candidate === snapshot, signal);
        Object.assign(summaries, outcome.summaries);
        summaryFailure = outcome.failure;
      }
    }
    const items = [];
    for (let offset = 0;offset < wanted.length; offset += MAX_CHUNK_RECORDS) {
      if (candidate !== snapshot)
        return { ok: false, error: "unconfirmed_snapshot", items };
      if (signal?.aborted)
        return { ok: false, error: "cancelled", items };
      const batch = wanted.slice(offset, offset + MAX_CHUNK_RECORDS);
      const batchSummaries = {};
      const batchVersions = {};
      for (const id of batch) {
        if (summaries[id] !== undefined)
          batchSummaries[id] = summaries[id];
        if (expectedVersions[id] !== undefined)
          batchVersions[id] = expectedVersions[id];
      }
      const response = await tool("manage", {
        tool_call_ids: batch,
        action,
        expected_versions: batchVersions,
        summaries: batchSummaries,
        sequence_verified: true,
        ...summaryFailure ? { summary_failure: summaryFailure } : {},
        ...normalizedKeepLines !== undefined ? { keep_lines: normalizedKeepLines } : {}
      }, ctx, signal);
      if (!Array.isArray(response.items))
        return response;
      for (const entry of response.items) {
        if (entry && typeof entry === "object")
          items.push(entry);
      }
    }
    const appliedItems = items.filter((item) => Boolean(item.ok));
    const applied = appliedItems.length;
    const compactedBytes = appliedItems.reduce((sum, item) => sum + (typeof item.compacted_bytes === "number" ? item.compacted_bytes : 0), 0);
    const originalBytes = appliedItems.reduce((sum, item) => sum + (typeof item.original_bytes === "number" ? item.original_bytes : 0), 0);
    return {
      ok: applied === items.length,
      applied,
      failed: items.length - applied,
      compacted_bytes: compactedBytes,
      original_bytes: originalBytes,
      items
    };
  }
  pi.registerTool({
    name: "manage_context",
    label: "Manage Context",
    loadMode: "essential",
    approval: "read",
    description: "Clean agent-chosen tool_call_ids. action: hide=rules, summarize=session LLM, auto=summary with rule fallback. keep_lines: single-line substrings (hide only, 1024 bytes per target). Whitespace/line-number near misses are normalized. Unmatched or invalid entries are ignored per target with English reasons in keep_lines_ignored; valid entries still apply.",
    parameters: z.object({
      tool_call_ids: z.array(z.string()),
      action: z.enum(["auto", "hide", "summarize"]).optional(),
      keep_lines: z.array(z.string()).optional()
    }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        return manageResult(await manageChosen(params, ctx, signal));
      } catch (error) {
        if (error?.reason === "input_too_large")
          return result({ ok: false, error: "input_too_large" });
        throw error;
      }
    }
  });
  pi.registerTool({
    name: "hide_context",
    label: "Hide Context",
    loadMode: "essential",
    approval: "read",
    description: "Hide one result with rule excerpts; no LLM.",
    parameters: z.object({ tool_call_id: z.string() }),
    async execute(_id, params, signal, _update, ctx) {
      return result(await tool("compact", params, ctx, signal));
    }
  });
  pi.registerTool({
    name: "summarize_context",
    label: "Summarize Context",
    loadMode: "essential",
    approval: "read",
    description: "Summarize one result using the session LLM; no rule fallback.",
    parameters: z.object({ tool_call_id: z.string() }),
    async execute(_id, params, signal, _update, ctx) {
      const session = sessionId(ctx);
      const snapshot = candidate;
      if (session && candidate?.confirmed && candidate.session === session) {
        const target = candidate.records.find((r) => r.call_id === params.tool_call_id);
        if (target) {
          const state = await tool("summary_state", params, ctx, signal);
          if (!state.ok)
            return result(state);
          const fencedParams = { ...params, expected_version: state.expected_version };
          if (state.cached)
            return result(await tool("summarize", fencedParams, ctx, signal));
          let summary;
          try {
            summary = await summarizeText(ctx, target.content, SUMMARY_TIMEOUT_MS, signal);
          } catch (error) {
            if (error?.reason === "input_too_large")
              return result({ ok: false, error: "input_too_large" });
            throw error;
          }
          if (signal?.aborted)
            return result({ ok: false, error: "cancelled" });
          if (candidate !== snapshot)
            return result({ ok: false, error: "unconfirmed_snapshot" });
          if (summary)
            return result(await tool("summarize", { ...fencedParams, summary_text: summary }, ctx, signal));
          return result({ ok: false, error: "summarizer_unavailable" });
        }
      }
      return result(await tool("summarize", params, ctx, signal));
    }
  });
  pi.registerTool({
    name: "unhide_context",
    label: "Unhide Context",
    loadMode: "essential",
    approval: "read",
    description: "Restore an original by item_id without re-execution.",
    parameters: z.object({ item_id: z.string() }),
    async execute(_id, params, signal, _update, ctx) {
      const reply = await tool("restore", params, ctx, signal);
      const sid = sessionId(ctx);
      if (reply.ok && sid)
        reminders.get(sid)?.suppressUnhide();
      return result(reply);
    }
  });
  registerOverlay(pi, {
    sessionId,
    getCandidate: () => candidate,
    rpc,
    summarizeText,
    manageChosen
  });
}
export {
  ADAPTER_RPC_TIMEOUT_MS,
  BoundaryReminder,
  CLEANUP_GUIDANCE,
  MAX_CHUNK_RECORDS,
  MAX_SUMMARY_CONCURRENCY,
  REMINDER_ELIGIBLE_STEP_BYTES,
  REMINDER_WORTHWHILE_BYTES,
  SUMMARY_TIMEOUT_MS,
  sessionNavigationExtension as default,
  dropHiddenMessages,
  hash,
  messageKey,
  messageText,
  ompInvocationArgs,
  prepareRequest,
  prepareSnapshot,
  safeString,
  toolResultText
};
