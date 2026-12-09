// src/upstream.js — the only place that talks to infinall.ai.
//
// Auth is cookie-based: /auth/login (or /auth/verify) returns an access token
// and sets an httpOnly refresh cookie. We keep the raw cookie header per
// account so the refresh call can be made from the server, and merge rotated
// cookies back into the record.

import { config } from "./config.js";
import { save as saveState, flush as flushState } from "./store.js";

export class UpstreamError extends Error {
  constructor(message, { status = 0, code = "", retryable = false, kind = "upstream" } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.kind = kind; // auth | rate | upstream | network | input
  }
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function baseHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "User-Agent": UA,
    Origin: config.appOrigin,
    Referer: `${config.appOrigin}/`,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// cookie helpers
// ---------------------------------------------------------------------------

export function parseSetCookie(setCookies) {
  const jar = new Map();
  for (const raw of setCookies || []) {
    const [pair] = String(raw).split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return jar;
}

export function mergeCookies(existing, setCookies) {
  const jar = new Map();
  for (const part of String(existing || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  for (const [k, v] of parseSetCookie(setCookies)) jar.set(k, v);
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function jwtExp(token) {
  try {
    const [, payload] = String(token).split(".");
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof json.exp === "number" ? json.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// low-level request
// ---------------------------------------------------------------------------

// describeFetchError turns the opaque "fetch failed" into the reason behind it.
//
// A bare "fetch failed" is a TypeError with no information: DNS failure, a reset
// connection, a TLS refusal and a dead tunnel all look identical, so a log full
// of them says nothing about what to fix. The real reason lives in err.cause,
// and the live service showed dozens of these with no way to tell them apart.
export function describeFetchError(err) {
  const cause = err?.cause;
  const code = cause?.code || cause?.errno || "";
  const detail = cause?.message || err?.message || "";
  const parts = [];
  if (code) parts.push(String(code));
  if (detail && detail !== err?.message) parts.push(detail);
  return parts.join(" ") || "no further detail";
}

async function call(path, opts = {}) {
  const {
    method = "GET", token, cookies, body, form, headers = {}, query,
    timeout = 30_000, signal, base = config.apiBase, redirect = "follow",
    freshConnection = false,
  } = opts;

  const url = new URL(base.replace(/\/$/, "") + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const h = baseHeaders(headers);
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookies) h.Cookie = cookies;
  if (body !== undefined && !form) h["Content-Type"] = "application/json";

  const signals = [];
  if (signal) signals.push(signal);
  const timeoutSignal = AbortSignal.timeout(timeout);
  signals.push(timeoutSignal);
  const combined = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  const payload = form ? form : body !== undefined ? JSON.stringify(body) : undefined;

  // A pooled connection can be dead without anyone noticing: a tunnel or NAT
  // drops the idle socket, and the next write goes into a connection that will
  // never answer. Node's fetch silently retries this for GET, because GET is
  // safe to repeat, but a POST is not — so the chat start, which is the one
  // request that matters, failed outright with a bare "fetch failed".
  //
  // That is exactly the live signature: several accounts failing in the same
  // instant, because they share one pool to one origin and one dropped socket
  // kills all of them together. Retrying once on a brand-new connection turns
  // that blip into a slower request instead of a failed task. The retry is only
  // for a connection-level failure, never for a timeout: a timeout already spent
  // its budget, and repeating it would only multiply the wait.
  const MAX_CONNECT_ATTEMPTS = 3;
  let res;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt += 1) {
    const h2 = attempt === 1 && !freshConnection
      ? h
      // `connection: close` keeps the retry off the pool, so it cannot land on
      // the same dead socket it is trying to escape.
      : { ...h, Connection: "close" };
    try {
      res = await fetch(url, {
        method,
        headers: h2,
        body: payload,
        redirect,
        signal: combined,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      // The caller went away: no retry, no further request.
      if (signal?.aborted) break;
      if (err?.name === "TimeoutError" || err?.name === "AbortError") break;
      if (attempt < MAX_CONNECT_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }

  if (lastErr) {
    const err = lastErr;
    // The caller left while we were connecting. Reporting a network fault here
    // would blame the account for a client that simply closed the tab, and the
    // retry loop in server.js would then penalise it.
    if (signal?.aborted) {
      throw new UpstreamError("the caller went away", {
        status: 499, code: "client_gone", kind: "client", retryable: false,
      });
    }
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new UpstreamError("upstream timed out", { status: 0, retryable: true, kind: "network" });
    }
    throw new UpstreamError(`upstream unreachable: ${err.message} (${describeFetchError(err)})`, {
      status: 0, retryable: true, kind: "network", code: err?.cause?.code || "",
    });
  }

  const setCookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [];

  const text = await res.text().catch(() => "");
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch {}
  }
  return { status: res.status, headers: res.headers, text, json, setCookies };
}

function errorFrom(res, fallback) {
  const j = res.json || {};
  const message = j.message || j.error?.message || j.error || fallback || `HTTP ${res.status}`;
  const code = j.errorCode || j.code || "";
  let kind = "upstream";
  if (res.status === 401 || res.status === 403) kind = "auth";
  else if (res.status === 429) kind = "rate";
  else if (res.status >= 500) kind = "upstream";
  // 413 is not "the service is broken" and not "try again": the request itself
  // is too large, so repeating it unchanged can only fail the same way.
  else if (res.status === 413) kind = "input";
  else if (res.status === 400 || res.status === 422) kind = "input";
  return new UpstreamError(String(message), {
    status: res.status,
    code: String(code || ""),
    kind,
    retryable: kind === "rate" || kind === "upstream" || res.status === 408,
  });
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

export async function authMethods(email) {
  const res = await call("/auth/methods", { method: "POST", body: { email } });
  if (res.status !== 200) throw errorFrom(res, "could not read auth methods");
  return res.json?.data ?? {};
}

export async function identify(email) {
  const res = await call("/auth/identify", { method: "POST", body: { email } });
  if (res.status !== 200) throw errorFrom(res, "could not start sign-in");
  return res.json?.data ?? {};
}

export async function verifyOtp(sessionId, code, referralCode) {
  const body = { sessionId, code };
  if (referralCode) body.referralCode = referralCode;
  const res = await call("/auth/verify", { method: "POST", body });
  if (res.status !== 200) throw errorFrom(res, "verification failed");
  return { ...(res.json?.data ?? {}), setCookies: res.setCookies };
}

export async function loginPassword(email, password) {
  const res = await call("/auth/login", { method: "POST", body: { email, password } });
  if (res.status !== 200) throw errorFrom(res, "sign-in failed");
  return { ...(res.json?.data ?? {}), setCookies: res.setCookies };
}

// loginGoogle exchanges a Google ID token for an Infinall session.
//
// This is the same call the upstream web app makes: Google Identity Services
// mints an ID token in the browser, and the app posts it here. The proxy cannot
// mint that token itself — it is issued by Google for the upstream's OAuth
// client and the user's own Google session — so the panel renders Google's
// button and forwards the credential.
export async function loginGoogle(idToken) {
  const token = String(idToken || "").trim();
  if (!token) throw new UpstreamError("a Google credential is required", { status: 400, kind: "input" });
  const res = await call("/auth/google", { method: "POST", body: { idToken: token }, timeout: 45_000 });
  if (res.status !== 200) {
    const code = res.json?.errorCode || "";
    // These two are the only Google-specific failures worth naming: one means
    // the credential was rejected, the other that this Google address is linked
    // to a different Infinall account. Everything else falls back to the
    // upstream's own message.
    if (code === "GOOGLE_TOKEN_INVALID") {
      throw new UpstreamError("Google rejected the sign-in; try again", {
        status: 401, code, kind: "auth",
      });
    }
    if (code === "GOOGLE_ACCOUNT_MISMATCH") {
      throw new UpstreamError("a different account is linked to this email", {
        status: 409, code, kind: "auth",
      });
    }
    throw errorFrom(res, "Google sign-in failed");
  }
  return { ...(res.json?.data ?? {}), setCookies: res.setCookies };
}

// refresh rotates both the access token and (possibly) the refresh cookie.
export async function refresh(account) {
  const res = await call("/auth/refresh", {
    method: "POST",
    cookies: account.tokens.cookies,
    timeout: 20_000,
  });
  if (res.status !== 200) throw errorFrom(res, "token refresh failed");
  const data = res.json?.data ?? {};
  const access = data.accessToken || data.access_token || "";
  if (!access) throw new UpstreamError("refresh returned no access token", { status: 502, kind: "auth" });
  return {
    access,
    accessExp: data.expiresAt ? Date.parse(data.expiresAt) || jwtExp(access) : jwtExp(access) || Date.now() + 50 * 60_000,
    cookies: mergeCookies(account.tokens.cookies, res.setCookies),
    userId: data.userId || account.tokens.userId || "",
  };
}

// ---------------------------------------------------------------------------
// account reads
// ---------------------------------------------------------------------------

async function authed(account, path, opts = {}) {
  const token = await ensureToken(account);
  const headers = { ...(opts.headers || {}) };
  if (account.tokens.workspaceId) headers["X-Workspace-Id"] = account.tokens.workspaceId;

  let res = await call(path, { ...opts, token, headers, cookies: account.tokens.cookies });
  if (res.status === 401) {
    const next = await forceRefresh(account);
    res = await call(path, { ...opts, token: next, headers, cookies: account.tokens.cookies });
  }
  return res;
}

export async function ensureToken(account) {
  const { access, accessExp } = account.tokens;
  if (access && accessExp && accessExp - Date.now() > config.refreshSkewMs) return access;
  if (access && !accessExp && !account.tokens.refreshedAt) return access;
  return forceRefresh(account);
}

let refreshing = new Map();

// These codes mean the cookie itself is dead and only a fresh sign-in helps.
const DEAD_REFRESH_CODES = new Set([
  "REFRESH_TOKEN_REVOKED",
  "REFRESH_TOKEN_MISSING",
  "REFRESH_TOKEN_INVALID",
  "INVALID_REFRESH_TOKEN",
]);

export async function forceRefresh(account) {
  const key = account.id;
  if (refreshing.has(key)) return refreshing.get(key);
  const p = (async () => {
    try {
      const next = await refresh(account);
      account.tokens.access = next.access;
      account.tokens.accessExp = next.accessExp;
      account.tokens.cookies = next.cookies;
      account.tokens.refreshedAt = Date.now();
      if (next.userId) account.tokens.userId = next.userId;
      account.needsReauth = false;
      // The service rotates the refresh cookie on every call and revokes the
      // whole token family if an old one is presented again. Persist the new
      // cookie before returning, or a crash/restart would replay the old one
      // and kill the account.
      saveState();
      flushState();
      return next.access;
    } catch (err) {
      // The service rotates the refresh cookie on every call and revokes the
      // whole token family if an old one is presented again (for example after
      // a lost response). Mark the account so the pool stops retrying a token
      // that can never work again.
      if (DEAD_REFRESH_CODES.has(String(err?.code || ""))) {
        account.needsReauth = true;
        saveState();
      }
      throw err;
    }
  })().finally(() => refreshing.delete(key));
  refreshing.set(key, p);
  return p;
}

export async function fetchMe(account) {
  const res = await authed(account, "/users/me");
  if (res.status !== 200) throw errorFrom(res, "could not read profile");
  return res.json?.data ?? res.json ?? {};
}

export async function fetchCredits(account) {
  const res = await authed(account, "/credits/balance");
  if (res.status !== 200) throw errorFrom(res, "could not read credits");
  return res.json?.data ?? {};
}

export async function fetchWorkspaces(account) {
  const res = await authed(account, "/workspaces");
  if (res.status !== 200) return [];
  const data = res.json?.data ?? res.json ?? [];
  const list = Array.isArray(data) ? data : data.workspaces ?? [];
  return list;
}

// ---------------------------------------------------------------------------
// upstream memory
// ---------------------------------------------------------------------------
//
// The chat service extracts facts from conversations and injects them into the
// system prompt of every later request, across all conversations and all
// clients sharing the account. For a proxy that is wrong: a harness owns the
// project context and the model must not carry unrelated chats into a new
// session. The request has no flag to disable it, so the proxy reads and
// clears the list itself.

export async function fetchMemories(account) {
  const res = await authed(account, "/chat/api/memory");
  if (res.status !== 200) return [];
  const data = res.json ?? {};
  return Array.isArray(data.memories) ? data.memories : [];
}

export async function deleteMemory(account, id) {
  const res = await authed(account, `/chat/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.status >= 200 && res.status < 300;
}

export async function clearMemories(account) {
  const list = await fetchMemories(account);
  let removed = 0;
  for (const m of list) {
    if (!m?.id) continue;
    try {
      if (await deleteMemory(account, m.id)) removed += 1;
    } catch {
      // A single failure must not stop the sweep.
    }
  }
  return { found: list.length, removed };
}

// clearMemoriesIfAny is the pre-request sweep. It must be cheap: the chat path
// calls it on every single request, and the upstream takes about four seconds
// per call, which in a ten-step agent loop becomes forty seconds of pure
// latency. A cached empty result means the common case costs nothing.
const memoryProbe = new Map(); // accountId -> { at, empty }
const memoryDirty = new Set(); // accounts whose last run wrote facts

export async function clearMemoriesIfAny(account, { ttlMs = 60_000 } = {}) {
  const cached = memoryProbe.get(account.id);
  if (cached && cached.empty && Date.now() - cached.at < ttlMs && !memoryDirty.has(account.id)) {
    return { found: 0, removed: 0, skipped: true };
  }
  const result = await clearMemories(account);
  memoryProbe.set(account.id, { at: Date.now(), empty: result.found === 0 });
  if (result.found === 0) memoryDirty.delete(account.id);
  return result;
}

// markMemoryDirty records that a run just finished and may have written facts,
// so the next request waits for the sweep instead of racing it.
export function markMemoryDirty(accountId) {
  memoryDirty.add(accountId);
  memoryProbe.delete(accountId);
}

export function memoryIsDirty(accountId) {
  return memoryDirty.has(accountId);
}

// forgetMemoryCache drops the cache so the next request probes again.
export function forgetMemoryCache(accountId) {
  memoryProbe.delete(accountId);
  memoryDirty.delete(accountId);
}

// ---------------------------------------------------------------------------
// upstream conversations
// ---------------------------------------------------------------------------
//
// Each run creates a chat in the user's Infinall sidebar unless it carries a
// conversation id that already exists. A proxy that mints a fresh id per
// request floods that list, so the proxy keeps one conversation per API key
// and offers a prune for the chats that already piled up.

export async function fetchConversations(account) {
  const res = await authed(account, "/chat/api/conversations");
  if (res.status !== 200) return [];
  const data = res.json ?? {};
  const list = Array.isArray(data.conversations) ? data.conversations : Array.isArray(data) ? data : [];
  return list.map((c) => ({
    id: String(c.id || ""),
    title: String(c.title || ""),
    messageCount: Number(c.messageCount || c.message_count || 0) || 0,
    updatedAt: Number(c.updatedAt || c.updated_at || 0) || 0,
  })).filter((c) => c.id);
}

export async function deleteConversation(account, id) {
  const res = await authed(account, `/chat/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.status >= 200 && res.status < 300;
}

// pruneConversations removes every chat that is not the one the proxy itself
// keeps, so an operator can clear a flooded sidebar in one call.
export async function pruneConversations(account, { keepIds = [] } = {}) {
  const keep = new Set(keepIds.filter(Boolean));
  const list = await fetchConversations(account);
  let removed = 0;
  let failed = 0;
  for (const c of list) {
    if (keep.has(c.id)) continue;
    try {
      if (await deleteConversation(account, c.id)) removed += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { found: list.length, removed, failed };
}

export async function fetchModels(account) {
  const res = await authed(account, "/chat/api/models");
  if (res.status !== 200) throw errorFrom(res, "could not read model list");
  return res.json ?? {};
}

export async function fetchChatSettings(account) {
  const res = await authed(account, "/chat/api/settings");
  if (res.status !== 200) return null;
  return res.json ?? null;
}

// ---------------------------------------------------------------------------
// chat runs
// ---------------------------------------------------------------------------

function newId() {
  return crypto.randomUUID();
}

// buildForm assembles the multipart body the chat service expects. The service
// keeps its own conversation state, so `history` carries prior turns and
// `message` carries only the newest user text.
export function buildChatForm({ message, model, history = [], conversationId, title, timeZone, webSearch, thinking, effort, projectId, brandId, files = [] }) {
  const form = new FormData();
  form.append("message", message);
  form.append("conversation_id", conversationId || newId());
  form.append("model", model || "auto");
  form.append("history", JSON.stringify(history));
  form.append("doc_ids", "[]");
  form.append("user_seq", String(history.length));
  form.append("title", (title || message || "New chat").slice(0, 120));
  form.append("time_zone", timeZone || "UTC");
  if (webSearch) form.append("web_search", "true");
  if (thinking) {
    form.append("thinking", "true");
    if (effort) form.append("effort", effort);
  }
  if (projectId) form.append("project_id", projectId);
  form.append("brand_id", brandId || "");
  for (const f of files) form.append("files", f.blob, f.name);
  return form;
}

export async function startRun(account, form, { signal } = {}) {
  const headers = {};
  if (account.tokens.workspaceId) headers["X-Workspace-Id"] = account.tokens.workspaceId;
  let token = await ensureToken(account);
  let res = await call("/chat/api/chat", {
    method: "POST",
    token,
    cookies: account.tokens.cookies,
    headers,
    form,
    timeout: 120_000,
    signal,
  });
  if (res.status === 401) {
    token = await forceRefresh(account);
    res = await call("/chat/api/chat", {
      method: "POST",
      token,
      cookies: account.tokens.cookies,
      headers,
      form,
      timeout: 120_000,
      signal,
    });
  }
  // The real service answers 201 Created for a new run, not 200. Accept any
  // 2xx; the run id below is the real success signal.
  if (res.status < 200 || res.status >= 300) throw errorFrom(res, "could not start the reply");
  const body = res.json || {};
  const runId =
    body.run_id || body.runId || body.id ||
    body.data?.run_id || body.data?.runId || body.data?.id ||
    body.run?.id || "";
  if (!runId) throw new UpstreamError("upstream returned no run id", { status: 502, code: "NO_RUN_ID" });
  return String(runId);
}

// parseSse turns a byte stream into {id, data} frames.
export async function* sseFrames(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // reader.read() blocks until the upstream sends bytes. Checking
  // signal.aborted between reads therefore never fires while the service is
  // quiet: an aborted request stayed parked on that read, kept its socket and
  // its concurrency slot, and the client that had gone away was never noticed.
  let onAbort = null;
  if (signal) {
    onAbort = () => { reader.cancel().catch(() => {}); };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  // The read is also raced against the abort. Cancelling the reader alone is not
  // enough: when this generator is parked inside read(), the cancel resolves the
  // pending read without surfacing an error to the consumer's for-await, so the
  // loop sat there until the upstream happened to send something. Racing makes
  // the abort win at once, which is what actually frees the request.
  const abortPromise = signal
    ? new Promise((resolve) => {
      if (signal.aborted) resolve({ aborted: true });
      else signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
    })
    : null;

  try {
    for (;;) {
      if (signal?.aborted) return;
      const pending = reader.read();
      const { value, done } = abortPromise ? await Promise.race([pending, abortPromise]) : await pending;
      if (signal?.aborted) { pending.catch(() => {}); return; }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let id;
        // Per the SSE spec a frame may carry several data lines; they belong to
        // one payload and are joined with newlines. Treating only the first
        // line as data silently truncated any streamed text containing a line
        // break, which broke multi-line answers and tool blocks.
        const dataLines = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("id:")) {
            const n = Number(line.slice(3).trim());
            if (Number.isFinite(n)) id = n;
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          } else if (line.startsWith("event:") || line.startsWith("retry:") || line.startsWith(":")) {
            // Known SSE fields the chat service does not use for content.
          } else if (dataLines.length) {
            // The service usually JSON-encodes text, but a raw multi-line
            // payload would otherwise be truncated here; keep the remainder.
            dataLines.push(line);
          }
        }
        if (dataLines.length) yield { id, data: dataLines.join("\n") };
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener?.("abort", onAbort);
    // Cancel the body, not just stop reading it. Stopping the read left the
    // socket open, so the upstream kept generating for a client that had already
    // gone; that held the account's concurrency slot and starved the pool after
    // a single client timeout.
    //
    // Not awaited on purpose: this generator can be suspended at a yield while
    // the consumer waits on next(), and awaiting here then blocks the unwind
    // that is supposed to deliver the abort.
    reader.cancel().catch(() => {});
  }
}

// streamRun follows a run's event log until it ends, reconnecting from the
// last seen event id when the connection drops.
export async function streamRun(account, runId, { onEvent, signal, after = 0 } = {}) {
  let cursor = after;
  let attempts = 0;
  let idleRounds = 0;
  let done = false;
  const deadline = Date.now() + (config.chatTimeoutMs || 20 * 60_000);

  while (!done) {
    if (signal?.aborted) return { aborted: true };
    if (Date.now() > deadline) {
      throw new UpstreamError("the reply took too long to finish", {
        status: 504, kind: "network", retryable: false,
      });
    }
    const token = await ensureToken(account);
    const headers = { Accept: "text/event-stream" };
    if (account.tokens.workspaceId) headers["X-Workspace-Id"] = account.tokens.workspaceId;

    let res;
    try {
      // The wait for the response headers is part of the silence a user sees.
      // A busy upstream can take minutes to send the first byte; without this
      // bound the only limit was the 180s fetch timeout, which is far longer
      // than a client will wait, so the client gave up first and the request
      // looked like a hang. The idle budget applies here as well.
      const headerBudget = Math.min(config.idleTimeoutMs, 180_000);
      res = await fetch(`${config.chatBase}/api/runs/${encodeURIComponent(runId)}/events?after=${cursor}`, {
        headers: { ...baseHeaders(headers), Authorization: `Bearer ${token}`, Cookie: account.tokens.cookies || "" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(headerBudget)].filter(Boolean)),
      });
    } catch (err) {
      // The caller went away: no reconnect, no retry, no further fetch. This
      // check must come first, because the abort surfaces as an AbortError and
      // would otherwise be counted as a lost connection and retried — which is
      // exactly how an abandoned request kept a fetch open for minutes.
      // A header wait that ran out is the same stall as a silent stream, and it
      // must be reported as such rather than retried into another long wait.
      if (err?.name === "TimeoutError") {
        throw new UpstreamError(
          `the service did not answer within ${Math.round(config.idleTimeoutMs / 1000)}s`,
          { status: 504, kind: "network", retryable: true, code: "upstream_stalled" },
        );
      }
      attempts += 1;
      if (attempts > 6) throw new UpstreamError("lost the connection to the reply", { status: 0, kind: "network" });
      await sleep(Math.min(1000 * attempts, 5000));
      continue;
    }

    if (res.status === 404) throw new UpstreamError("this reply is no longer available", { status: 404, kind: "upstream" });
    if (res.status === 401) {
      await forceRefresh(account);
      attempts += 1;
      if (attempts > 3) throw new UpstreamError("authentication lost during the reply", { status: 401, kind: "auth" });
      continue;
    }
    if (!res.ok || !res.body) {
      attempts += 1;
      if (attempts > 6) throw errorFrom({ status: res.status, json: null }, "stream failed");
      await sleep(Math.min(800 * attempts, 4000));
      continue;
    }

    attempts = 0;
    let gotData = false;
    let lastProgress = Date.now();

    // The connection can stay open indefinitely while the service produces
    // nothing, so an idle check inside the frame loop never runs. A separate
    // timer aborts the fetch instead, which ends the for-await and lets the
    // caller report a real error.
    const idleController = new AbortController();
    let idleTimedOut = false;
    const idleTimer = setInterval(() => {
      if (Date.now() - lastProgress > config.idleTimeoutMs) {
        idleTimedOut = true;
        idleController.abort();
      }
    }, 5000);
    idleTimer.unref?.();

    try {
      for await (const frame of sseFrames(res.body, AbortSignal.any([signal, idleController.signal].filter(Boolean)))) {
        gotData = true;
        if (frame.id !== undefined && frame.id > cursor) cursor = frame.id;
        if (frame.data === "[DONE]") { done = true; break; }
        let payload;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          // Text frames may arrive bare rather than JSON-encoded; the caller
          // treats a plain string as assistant text.
          payload = frame.data;
        }
        // The service sends bare ": ping" comment frames while it thinks. Those
        // arrive as data and used to reset the idle counter, so a stuck run
        // could sit for the full timeout while the client waited. Only real
        // events count as progress.
        if (payload !== ": ping" && payload !== "ping" && payload !== "") {
          lastProgress = Date.now();
        }
        const stop = onEvent?.(payload);
        if (stop === true || payload?.type === "run_end") { done = true; break; }
      }
    } finally {
      clearInterval(idleTimer);
    }

    if (idleTimedOut) {
      throw new UpstreamError(
        `the service stopped responding (no output for ${Math.round(config.idleTimeoutMs / 1000)}s)`,
        { status: 504, kind: "network", retryable: true, code: "upstream_stalled" },
      );
    }

    if (!gotData) {
      idleRounds += 1;
      if (idleRounds > 60) {
        throw new UpstreamError("the reply produced no events", { status: 504, kind: "network" });
      }
      await sleep(600);
    } else {
      idleRounds = 0;
    }
    if (signal?.aborted) return { aborted: true };
  }
  return { aborted: false };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export { jwtExp };
