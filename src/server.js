// src/server.js — HTTP surface: OpenAI-compatible API + admin API + panel.

import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import * as store from "./store.js";
import * as pool from "./pool.js";
import * as up from "./upstream.js";
import * as oa from "./openai.js";
import { openAiToolCalls } from "./tools.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const uiDir = join(here, "ui");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

const json = (res, status, obj, headers) => send(res, status, obj, headers);

function bad(res, status, message, code = "") {
  json(res, status, { error: { message, type: status < 500 ? "invalid_request_error" : "server_error", code: code || undefined } });
}

function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error("invalid JSON body"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function clientIp(req) {
  if (config.trustProxy) {
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || "";
}

function isLocal(req) {
  const ip = clientIp(req);
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "";
}

function requireAdmin(req, res) {
  // No panel password exists. The panel is local-only unless the operator
  // explicitly allowed remote access, so a stray LAN visitor cannot manage
  // accounts and keys through an accidentally exposed port.
  if (config.allowRemotePanel || isLocal(req)) return true;
  bad(res, 403, "the panel is limited to this machine", "panel_local_only");
  return false;
}

// ---------------------------------------------------------------------------
// api key auth
// ---------------------------------------------------------------------------

function apiKeyFrom(req) {
  const h = String(req.headers.authorization || "");
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  const x = req.headers["x-api-key"];
  if (typeof x === "string" && x.trim()) return x.trim();
  return "";
}

// A small per-key ring of hit times replaces scanning the log buffer on every
// request; the cost is now proportional to the key's own traffic.
const keyHits = new Map(); // keyId -> number[] of epoch ms

function underRateLimit(key) {
  const rpm = Number(key.rpm) || 0;
  if (rpm <= 0) return true;
  const now = Date.now();
  const cut = now - 60_000;
  const arr = (keyHits.get(key.id) || []).filter((t) => t >= cut);
  if (arr.length >= rpm) {
    keyHits.set(key.id, arr);
    return false;
  }
  arr.push(now);
  keyHits.set(key.id, arr);
  return true;
}

function authorizeApi(req, res) {
  const raw = apiKeyFrom(req);
  if (raw) {
    const key = store.findApiKey(raw);
    if (!key) {
      bad(res, 401, "invalid proxy API key", "invalid_api_key");
      return null;
    }
    if (!underRateLimit(key)) {
      bad(res, 429, "rate limit exceeded for this key", "rate_limit_exceeded");
      return null;
    }
    return key;
  }

  if (store.getState().settings.allowLocalWithoutKey && isLocal(req)) {
    return { id: "", name: "local", accountIds: [], models: [], usage: {} };
  }

  bad(res, 401, "missing API key", "missing_api_key");
  return null;
}

// ---------------------------------------------------------------------------
// credit balance
// ---------------------------------------------------------------------------
//
// The panel shows each account's remaining credits and when they reset. The
// site resets free credits at 00:00 UTC on the first of the month; a paid
// plan carries its own expiry in the balance response. The snapshot lives on
// the account record so polling the panel does not hit the upstream every 30s.

const CREDITS_TTL_MS = 60_000;
const creditsInflight = new Map();

function creditsSnapshot(data) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    at: Date.now(),
    free: n(data.free_credits),
    pro: n(data.pro_credits),
    total: n(data.total),
    spendable: n(data.spendable_total ?? data.total),
    planCredits: n(data.plan_credits),
    planExpiresAt: data.plan_credits_expires_at || null,
    purchasedExpiresAt: data.purchased_expires_at || null,
  };
}

function nextFreeReset(now = Date.now()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

function creditResetAt(account) {
  const c = account.credits;
  if (!c) return null;
  if (c.planCredits > 0 && c.planExpiresAt) return c.planExpiresAt;
  const plan = account.tokens?.plan || "free";
  return plan === "free" ? nextFreeReset() : null;
}

function refreshCredits(account) {
  if (creditsInflight.has(account.id)) return creditsInflight.get(account.id);
  const p = (async () => {
    try {
      const data = await up.fetchCredits(account, { timeout: 8000 });
      account.credits = creditsSnapshot(data);
      store.save();
    } catch {
      // Keep the last snapshot; the panel still shows it.
    } finally {
      creditsInflight.delete(account.id);
    }
    return account.credits || null;
  })();
  creditsInflight.set(account.id, p);
  return p;
}

async function refreshStaleCredits() {
  const now = Date.now();
  const stale = store.getState().accounts.filter((a) => a.enabled && !a.needsReauth
    && (!a.credits?.at || now - a.credits.at > CREDITS_TTL_MS));
  if (!stale.length) return;
  let timer;
  await Promise.race([
    Promise.allSettled(stale.map((a) => refreshCredits(a))),
    new Promise((resolve) => { timer = setTimeout(resolve, 2000); }),
  ]);
  clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// account serialization for the panel (never leaks tokens)
// ---------------------------------------------------------------------------

function publicAccount(a) {
  const now = Date.now();
  return {
    id: a.id,
    email: a.email,
    label: a.label,
    enabled: a.enabled,
    primary: a.primary,
    plan: a.tokens?.plan || "",
    addedAt: a.addedAt,
    lastUsedAt: a.lastUsedAt,
    lastError: a.lastError,
    lastStatus: a.lastStatus,
    lastModel: a.lastModel || "",
    cooling: pool.isCooling(a, now),
    cooldownSeconds: pool.cooldownSeconds(a, now),
    cooldownReason: a.cooldownReason,
    hasToken: Boolean(a.tokens?.access || a.tokens?.cookies),
    tokenExpiresAt: a.tokens?.accessExp || 0,
    needsReauth: Boolean(a.needsReauth),
    inflight: pool.inflight(a.id),
    stats: a.stats,
    credits: a.credits ? { ...a.credits, resetAt: creditResetAt(a) } : null,
  };
}

function publicKey(k) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
    enabled: k.enabled,
    rpm: k.rpm,
    accountIds: k.accountIds,
    usage: k.usage,
  };
}

// ---------------------------------------------------------------------------
// chat streaming
// ---------------------------------------------------------------------------

function sseHead(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
}

function writeSse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

async function handleChat(req, res, key) {
  const body = await readBody(req);
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return bad(res, 400, "messages is required");
  }

  const model = oa.resolveModel(body.model);

  if (key?.models?.length && !key.models.includes(model) && model !== "auto") {
    return bad(res, 403, `this key is not allowed to use model ${model}`, "model_not_allowed");
  }

  const candidates = pool.candidates({ allowIds: key?.accountIds || [] });
  if (!candidates.length) {
    return bad(res, 503, "no account is configured; add one in the panel", "no_account");
  }

  // Prefer accounts that are not cooling, but never refuse outright: a cooling
  // account may have recovered, and a key scoped to one account has no other
  // option. Ordering already puts healthy accounts first.
  const ordered = [
    ...candidates.filter((a) => !pool.isCooling(a)),
    ...candidates.filter((a) => pool.isCooling(a)),
  ];

  const promptChars = JSON.stringify(body.messages).length;
  const id = "chatcmpl-" + oa.hex(10);
  const created = oa.nowSec();
  const stream = body.stream === true;

  // Shape diagnostics: when a run stops mid-task with no error, the only way to
  // tell a proxy fault from a harness fault is to know what the request looked
  // like. This records sizes and counts, never the text, so it stays compatible
  // with logBodies being off.
  const msgCount = Array.isArray(body.messages) ? body.messages.length : 0;
  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  const lastRole = msgCount ? String(body.messages[msgCount - 1]?.role || "") : "";
  const hasToolMsgs = Array.isArray(body.messages) && body.messages.some((m) => m?.role === "tool");

  let lastErr = null;
  const retryOthers = store.getState().settings.retryOtherAccounts !== false;

  // A heavy project sends several requests at once. The upstream answers 429 to
  // the surplus, and that answer is temporary: the same request a second later
  // succeeds. Returning it to the caller turned a busy moment into a failed
  // task, which is what made this proxy unusable under load. So a temporary
  // failure walks the whole pool first, then waits and walks it again a few
  // times; only when every account is still refusing does the caller see 429.
  //
  // The wait is bounded (about a minute) so a genuinely saturated service
  // produces an honest error instead of an endless hang, and so a client's own
  // timeout is not the first thing that fires.
  const RETRY_ROUNDS = 4;
  const RETRY_BACKOFF_MS = [1500, 4000, 9000, 18_000];
  const retryDeadline = Date.now() + 90_000;

  // A 429 from the upstream arrives as an ordinary HTTP error with code
  // HTTP_429; the pool classifies it as "rate". Both forms count.
  const isTemporary = (err) => {
    if (!err) return false;
    // A stall already waited the full idle budget. Retrying it multiplies the
    // wait for the same outcome, so it is not part of the retry rounds: the
    // caller gets the honest error instead of a four-minute silence.
    if (err.code === "upstream_stalled") return false;
    if (err.kind === "rate") return true;
    if (err.code === "upstream_busy") return true;
    if (err.status === 429 || err.status === 408) return true;
    if (err.status === 0) return true;                    // network / timeout
    if (err.status >= 500) return true;
    return false;
  };

  // When the client goes away, the upstream run must be abandoned. Without
  // this the proxy kept streaming to a closed socket and held the account's
  // concurrency slot until the upstream finished — a client timeout then
  // starved the pool, so every later request queued behind work nobody wanted.
  // That is how one timeout turned into "everything fails".
  //
  // A response that ended normally also closes its socket, so the guard is
  // "closed while not finished". All three events are watched because a client
  // that times out may surface as any of them depending on how far the response
  // had got and which side noticed first.
  const abort = new AbortController();
  let finished = false;
  const onClientGone = () => { if (!finished) abort.abort(); };
  req.on("aborted", onClientGone);
  req.on("close", onClientGone);
  res.on("close", onClientGone);
  res.on("finish", () => { finished = true; });

  for (let round = 0; round < RETRY_ROUNDS; round += 1) {
    if (abort.signal.aborted) break;
    let sawTemporary = false;

    for (const account of ordered) {
      if (abort.signal.aborted) break;
      if (!(await pool.warm(account))) {
        if (account.needsReauth) {
          lastErr = new up.UpstreamError(
            `${account.label || account.email || account.id}: sign-in expired, add the account again`,
            { status: 401, code: "account_needs_reauth", kind: "auth" },
          );
        }
        continue;
      }

      // Never exceed PER_ACCOUNT_CONCURRENCY. Sorting alone let every request
      // through at once, which is what produced the 429s in the first place.
      // The wait honours the client's abort: a caller that has gone away must
      // not hold a queue slot until the deadline.
      const gotSlot = await pool.waitForSlot(account, {
        deadline: retryDeadline, signal: abort.signal,
      });
      if (!gotSlot) {
        lastErr = lastErr || new up.UpstreamError(
          "the service is handling as many requests as it accepts right now",
          { status: 429, code: "pool_saturated", kind: "rate", retryable: true },
        );
        sawTemporary = true;
        continue;
      }

      pool.acquire(account);
      let headersSent = false;
      let ping = null;
      try {
      // Facts written by an earlier run are injected into this one, so the
      // upstream memory is emptied *before* the request. Clearing afterwards
      // is too late: the service records the new facts as the run finishes.
      //
      // This must never sit on the hot path. The upstream takes about four
      // seconds per call, and an agent loop makes one request per step, so a
      // blocking sweep turns a ten-step run into a forty-second stall and makes
      // subagents hit their own timeouts. The sweep runs in the background and
      // only blocks when the account is known to have written facts recently.
      if (config.clearUpstreamMemory) {
        const pending = up.clearMemoriesIfAny(account).catch(() => {});
        if (up.memoryIsDirty(account.id)) {
          try { await pending; } catch {}
        }
      }

      let sentRole = false;

      // emit is only wired once the account has actually started a run, so a
      // failure before that point leaves the response untouched and the next
      // account can be tried with a clean stream.
      const emit = (evt) => {
        if (!stream || !headersSent) return;
        if (evt.type === "text") {
          const delta = sentRole ? { content: evt.text } : { role: "assistant", content: evt.text };
          sentRole = true;
          writeSse(res, { ...oa.chunkBase(id, created, model), choices: [{ index: 0, delta, finish_reason: null }] });
        } else if (evt.type === "reasoning") {
          writeSse(res, {
            ...oa.chunkBase(id, created, model),
            choices: [{ index: 0, delta: { reasoning_content: evt.text }, finish_reason: null }],
          });
        } else if (evt.type === "model" && evt.model) {
          // Surface routing without breaking clients: an empty delta with the
          // routed model on the chunk.
          writeSse(res, {
            ...oa.chunkBase(id, created, evt.model),
            choices: [{ index: 0, delta: {}, finish_reason: null }],
          });
        }
      };

      // Open the SSE response lazily: only after the upstream run has started.
      const onStart = () => {
        if (!stream || headersSent) return;
        headersSent = true;
        sseHead(res);
        // A comment line keeps proxies and clients from dropping a thinking stream.
        ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15_000);
        ping.unref?.();
        writeSse(res, {
          ...oa.chunkBase(id, created, model),
          // The opening delta announces the role only. It must not carry
          // content: "" — a client that treats "content present" as "this is a
          // text answer" then sees an empty message and drops the tool call
          // that follows, which looks like the model stopping with nothing to
          // do.
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        });
        sentRole = true;
      };

      const result = await oa.runChat({
        account, body, model, emit, onStart, keyId: key?.id || "",
        signal: abort.signal,
      });
      const tokens = oa.estimateTokens(result.text || "");

      if (stream && headersSent) {
        // Prose was already streamed as it arrived; only the tool calls are
        // held back, because a call is complete only when its tag closes.
        if (result.toolCalls?.length) {
          // Stream each call in the two frames the OpenAI spec uses: first the
          // id and name, then the arguments. A strict client accumulates
          // arguments across frames; one that receives the whole JSON string in
          // a single frame can treat it as already-complete and drop it, which
          // is indistinguishable from the model doing nothing.
          const calls = openAiToolCalls(result.toolCalls);
          calls.forEach((c, i) => {
            writeSse(res, {
              ...oa.chunkBase(id, created, result.model || model),
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: i,
                    id: c.id,
                    type: "function",
                    function: { name: c.function.name, arguments: "" },
                  }],
                },
                finish_reason: null,
              }],
            });
            writeSse(res, {
              ...oa.chunkBase(id, created, result.model || model),
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: i,
                    function: { arguments: c.function.arguments },
                  }],
                },
                finish_reason: null,
              }],
            });
          });
        }
        writeSse(res, {
          ...oa.chunkBase(id, created, result.model || model),
          choices: [{
            index: 0,
            delta: {},
            finish_reason: result.toolCalls?.length ? "tool_calls" : result.completed ? "stop" : "length",
          }],
          usage: {
            prompt_tokens: oa.estimateChars(promptChars),
            completion_tokens: tokens,
            total_tokens: oa.estimateChars(promptChars) + tokens,
            estimated: true,
            infinall_credits: result.credits || 0,
          },
        });
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        json(res, 200, oa.chatCompletionObject({
          id, model: result.model || model, text: result.text,
          reasoning: result.reasoning, credits: result.credits,
          finish: result.completed ? "stop" : "length", promptChars,
          toolCalls: result.toolCalls || [],
        }));
      }

      pool.noteSuccess(account, { tokens, model: result.model || model });
      if (result.truncated) {
        // A cut-short run is logged, so "it stopped with no log" cannot happen
        // again: the reason is recorded even though the request succeeded.
        store.logEntry({
          kind: "chat", accountId: account.id, keyId: key?.id, model: result.model || model,
          stream, tokens, ok: true, truncated: true,
          error: result.truncationReason || "the reply was cut short upstream",
        });
      }
      store.recordUsage({ accountId: account.id, keyId: key?.id, tokens });
      store.touchApiKey(key, tokens);
      store.logEntry({
        kind: "chat", accountId: account.id, keyId: key?.id, model: result.model || model,
        stream, tokens, ok: true,
        // Shape only: enough to diagnose a silent stop without storing text.
        msgs: msgCount, tools: toolCount, lastRole, toolMsgs: hasToolMsgs,
        chars: promptChars, calls: result.toolCalls?.length || 0,
        textLen: (result.text || "").length, completed: result.completed !== false,
        prompt: store.getState().settings.logBodies ? oa.historyFrom(body).message.slice(0, 500) : "",
      });
      // The run wrote new facts into the upstream memory; clear them again so
      // nothing sits there between requests. The pre-request sweep above is the
      // one that guarantees isolation; this one keeps the list tidy.
      //
      // The cache is only dropped when the sweep actually removed something.
      // Dropping it unconditionally made every request pay the upstream round
      // trip again — about four seconds per step, which is what made long
      // agent runs crawl and the subagents time out.
      if (config.clearUpstreamMemory) {
        // Mark the account so the next request waits for the sweep; then clear
        // in the background. Waiting here would add four seconds to every step.
        up.markMemoryDirty(account.id);
        up.clearMemories(account).then((r) => {
          if (!r?.removed) up.forgetMemoryCache(account.id);
        }).catch(() => {});
      }
      return;
    } catch (err) {
      lastErr = err;

      // The caller disconnected. This is not the account's fault, so it must not
      // count against it, be logged as a failure, or be retried for a client
      // that is no longer there. The slot is released by the finally block.
      if (err?.code === "client_gone") {
        store.logEntry({
          kind: "chat", accountId: account.id, keyId: key?.id, model, stream, ok: false,
          status: 499, msgs: msgCount, tools: toolCount, lastRole, toolMsgs: hasToolMsgs,
          chars: promptChars, error: "the caller disconnected before the reply finished",
        });
        return;
      }

      pool.noteFailure(account, err);
      store.recordUsage({ accountId: account.id, keyId: key?.id, failed: true });
      store.logEntry({
        kind: "chat", accountId: account.id, keyId: key?.id, model, stream, ok: false,
        msgs: msgCount, tools: toolCount, lastRole, toolMsgs: hasToolMsgs,
        chars: promptChars,
        error: err?.message || String(err), status: err?.status || 0,
      });

      if (headersSent) {
        // Bytes are already on the wire; the only honest option is to report
        // the failure inside the stream and close it.
        writeSse(res, { error: { message: err?.message || "upstream failed", type: "upstream_error" } });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (!retryOthers) {
        // The operator turned off failover: this error is final.
        round = RETRY_ROUNDS;
        break;
      }
      if (isTemporary(err)) {
        sawTemporary = true;
      } else {
        // A permanent error (bad input, dead auth) will not improve by trying
        // again; stop walking the pool for this round.
        break;
      }
    } finally {
      if (ping) clearInterval(ping);
      pool.release(account);
    }
  }

    // Nothing temporary happened: the pool either answered or hit a permanent
    // error, so there is nothing to wait for.
    if (!sawTemporary) break;
    if (Date.now() > retryDeadline) break;
    if (round < RETRY_ROUNDS - 1) {
      const wait = RETRY_BACKOFF_MS[Math.min(round, RETRY_BACKOFF_MS.length - 1)];
      // Report progress so a client with its own timeout knows the request is
      // alive rather than stalled.
      if (stream && !res.headersSent) {
        try { res.setHeader("Retry-After", String(Math.ceil(wait / 1000))); } catch {}
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  // Every account was tried, in every round. The message has to say what
  // actually happened, because "all accounts failed" tells the caller nothing
  // about whether to retry, add an account, or wait.
  const code = lastErr?.code || "upstream_error";
  const everyAccountRateLimited = Boolean(lastErr)
    && (lastErr.kind === "rate" || lastErr.status === 429);
  const message = code === "upstream_empty"
    ? "the service produced no output for this request; try again"
    : everyAccountRateLimited
      ? "the service is rate limiting every account right now; try again in a moment"
      : code === "upstream_busy"
        ? "every account is busy upstream right now; try again in a moment"
        : lastErr?.message || "all accounts failed";
  const status = everyAccountRateLimited
    ? 429
    : lastErr?.status && lastErr.status >= 400 && lastErr.status < 500 ? lastErr.status : 502;
  if (everyAccountRateLimited) {
    store.logEntry({
      kind: "chat", keyId: key?.id, model, stream, ok: false,
      msgs: msgCount, tools: toolCount, lastRole, toolMsgs: hasToolMsgs,
      chars: promptChars, status: 429,
      error: "every account is rate limited upstream (HTTP 429)",
    });
  }
  bad(res, status, message, everyAccountRateLimited ? "rate_limited_upstream" : code);
}

// ---------------------------------------------------------------------------
// admin routes
// ---------------------------------------------------------------------------

async function adminRoute(req, res, url) {
  const parts = url.pathname.replace(/^\/admin\/api\/?/, "").split("/").filter(Boolean);
  const method = req.method;
  const state = store.getState();

  // --- panel access -------------------------------------------------------
  if (parts[0] === "auth-state" && method === "GET") {
    return json(res, 200, { signedIn: true, passwordRequired: false, localOnly: !config.allowRemotePanel });
  }

  if (!requireAdmin(req, res)) return;

  // --- upstream memory ----------------------------------------------------
  // The proxy keeps this list empty while running, so the panel offers a look
  // and a manual clear rather than an editor.
  if (parts[0] === "memory" && method === "GET") {
    const account = pool.candidates()[0] || store.getState().accounts[0];
    if (!account) return json(res, 200, { memories: [], autoClear: config.clearUpstreamMemory });
    try {
      const memories = await up.fetchMemories(account);
      return json(res, 200, { memories, autoClear: config.clearUpstreamMemory });
    } catch (err) {
      return bad(res, 502, err.message);
    }
  }

  if (parts[0] === "memory" && method === "DELETE") {
    let found = 0;
    let removed = 0;
    for (const a of store.getState().accounts) {
      if (!a.enabled || a.needsReauth) continue;
      try {
        const r = await up.clearMemories(a);
        found += r.found;
        removed += r.removed;
        // The sweep caches "this account has no memories" for a minute. After an
        // explicit clear the cache must go, or the panel would report an empty
        // list while the next request still reads whatever is there.
        up.forgetMemoryCache(a.id);
      } catch {}
    }
    return json(res, 200, { ok: true, found, removed });
  }

  // --- upstream conversations ---------------------------------------------
  // Every request used to become its own chat in the Infinall sidebar. The
  // proxy now keeps one conversation per API key, but the chats created before
  // that fix are still there, so the panel offers a way to clean them up.
  if (parts[0] === "conversations" && method === "GET") {
    const account = pool.candidates()[0] || store.getState().accounts[0];
    if (!account) return json(res, 200, { conversations: [] });
    try {
      const conversations = await up.fetchConversations(account);
      return json(res, 200, { conversations });
    } catch (err) {
      return bad(res, 502, err.message);
    }
  }

  if (parts[0] === "conversations" && method === "DELETE") {
    // A single id deletes one; no id prunes everything older than the current
    // conversation so a fresh start is one click.
    const id = parts[1];
    let removed = 0;
    let failed = 0;
    for (const a of store.getState().accounts) {
      if (!a.enabled || a.needsReauth) continue;
      try {
        if (id) {
          if (await up.deleteConversation(a, id)) removed += 1;
          else failed += 1;
        } else {
          const r = await up.pruneConversations(a);
          removed += r.removed;
          failed += r.failed;
        }
      } catch {
        failed += 1;
      }
    }
    return json(res, 200, { ok: true, removed, failed });
  }

  // --- state --------------------------------------------------------------
  if (parts[0] === "state" && method === "GET") {
    await refreshStaleCredits();
    const cat = oa.catalogSnapshot();
    return json(res, 200, {
      version: config.version,
      settings: state.settings,
      accounts: state.accounts.map(publicAccount),
      keys: state.apiKeys.map(publicKey),
      usage: state.usage,
      models: cat.models,
      access: cat.access,
      catalogAt: cat.at,
      baseUrl: config.publicUrl || `http://${config.host}:${config.port}`,
      limits: { perAccountConcurrency: config.perAccountConcurrency },
    });
  }

  // --- accounts -----------------------------------------------------------
  if (parts[0] === "accounts") {
    const id = parts[1];

    if (!id && method === "POST" && parts[1] === undefined) {
      // no-op: handled below by sub-paths
    }

    if (parts[1] === "identify" && method === "POST") {
      const body = await readBody(req);
      const email = String(body.email || "").trim();
      if (!email) return bad(res, 400, "email is required");
      try {
        const methods = await up.authMethods(email);
        const started = await up.identify(email);
        return json(res, 200, { ...started, methods });
      } catch (err) {
        return bad(res, 502, err.message);
      }
    }

    if (parts[1] === "verify" && method === "POST") {
      const body = await readBody(req);
      try {
        const data = await up.verifyOtp(body.sessionId, String(body.code || ""), body.referralCode);
        const rec = store.newAccountRecord({
          email: body.email || "",
          label: body.label || body.email || "",
          tokens: {
            access: data.accessToken || "",
            accessExp: up.jwtExp(data.accessToken) || Date.now() + 50 * 60_000,
            cookies: up.mergeCookies("", data.setCookies || []),
            userId: data.userId || "",
          },
        });
        await enrichAccount(rec);
        return json(res, 200, { ok: true, account: publicAccount(rec) });
      } catch (err) {
        return bad(res, err.status || 502, err.message);
      }
    }

    if (parts[1] === "login" && method === "POST") {
      const body = await readBody(req);
      const email = String(body.email || "").trim();
      try {
        // Ask the service which methods this address actually has. An account
        // created through Google has no password at all, so a password sign-in
        // is refused upstream with a generic message; naming the reason here is
        // the difference between "it does not work" and "this address has no
        // password".
        const methods = await up.authMethods(email).catch(() => null);
        const list = Array.isArray(methods?.methods) ? methods.methods : [];
        if (list.length && !list.includes("password")) {
          const hint = list.includes("google")
            ? "this address has no password; it was created with Google, so use the one-time code tab instead"
            : `this account signs in with ${list.join(" or ")}`;
          return bad(res, 400, hint, "method_not_available");
        }
        const data = await up.loginPassword(email, String(body.password || ""));
        const rec = store.newAccountRecord({
          email,
          label: body.label || email,
          tokens: {
            access: data.accessToken || "",
            accessExp: up.jwtExp(data.accessToken) || Date.now() + 50 * 60_000,
            cookies: up.mergeCookies("", data.setCookies || []),
            userId: data.userId || "",
          },
        });
        await enrichAccount(rec);
        return json(res, 200, { ok: true, account: publicAccount(rec) });
      } catch (err) {
        return bad(res, err.status || 502, err.message);
      }
    }

    if (parts[1] === "import" && method === "POST") {
      const body = await readBody(req);
      const access = String(body.accessToken || "").trim();
      const cookies = String(body.cookies || "").trim();
      if (!access && !cookies) return bad(res, 400, "accessToken or cookies is required");
      const rec = store.newAccountRecord({
        email: body.email || "",
        label: body.label || body.email || "imported",
        tokens: {
          access,
          accessExp: up.jwtExp(access) || 0,
          cookies,
          userId: "",
        },
      });
      try {
        await enrichAccount(rec);
        return json(res, 200, { ok: true, account: publicAccount(rec) });
      } catch (err) {
        return json(res, 200, {
          ok: true,
          warning: `saved, but verification failed: ${err.message}`,
          account: publicAccount(rec),
        });
      }
    }

    if (id) {
      const account = store.findAccount(id);
      if (!account) return bad(res, 404, "account not found");

      if (method === "PATCH") {
        const body = await readBody(req);
        if (typeof body.label === "string") account.label = body.label.slice(0, 80);
        if (typeof body.enabled === "boolean") account.enabled = body.enabled;
        if (body.primary === true) {
          for (const a of state.accounts) a.primary = false;
          account.primary = true;
        }
        if (body.clearCooldown) pool.clearCooldown(account);
        store.save();
        return json(res, 200, { ok: true, account: publicAccount(account) });
      }

      if (method === "DELETE") {
        store.removeAccount(id);
        return json(res, 200, { ok: true });
      }

      if (parts[2] === "test" && method === "POST") {
        try {
          const me = await up.fetchMe(account);
          pool.clearCooldown(account);
          pool.noteSuccess(account);
          account.tokens.plan = me.plan || account.tokens.plan || "";
          const credits = await refreshCredits(account);
          store.save();
          return json(res, 200, { ok: true, me, credits });
        } catch (err) {
          pool.noteFailure(account, err);
          return bad(res, 502, err.message);
        }
      }

      if (parts[2] === "refresh" && method === "POST") {
        try {
          account.needsReauth = false;
          await up.forceRefresh(account);
          const me = await up.fetchMe(account);
          account.tokens.plan = me.plan || account.tokens.plan || "";
          await refreshCredits(account);
          store.save();
          return json(res, 200, { ok: true, expiresAt: account.tokens.accessExp });
      } catch (err) {
        pool.noteFailure(account, err);
        if (account.needsReauth) {
          return bad(res, 401, err.message, "account_needs_reauth");
        }
        return bad(res, 502, err.message);
      }
    }

    if (parts[2] === "models" && method === "GET") {
        try {
          const cat = await oa.loadCatalog(account, { force: true });
          return json(res, 200, { models: cat.models, access: cat.access });
        } catch (err) {
          return bad(res, 502, err.message);
        }
      }
    }
  }

  // --- models -------------------------------------------------------------
  if (parts[0] === "models" && method === "GET") {
    const cat = oa.catalogSnapshot();
    return json(res, 200, { models: cat.models, access: cat.access, at: cat.at });
  }

  if (parts[0] === "models" && parts[1] === "refresh" && method === "POST") {
    const account = pool.candidates()[0];
    if (!account) return bad(res, 400, "no usable account");
    try {
      const cat = await oa.loadCatalog(account, { force: true });
      return json(res, 200, { models: cat.models, access: cat.access, at: cat.at });
    } catch (err) {
      return bad(res, 502, err.message);
    }
  }

  // --- keys ---------------------------------------------------------------
  if (parts[0] === "keys") {
    if (!parts[1] && method === "POST") {
      const body = await readBody(req);
      const { raw, record } = store.newApiKey(body.name, {
        rpm: body.rpm, accountIds: body.accountIds, models: body.models,
      });
      return json(res, 200, { ok: true, key: raw, record: publicKey(record) });
    }
    if (!parts[1] && method === "GET") {
      return json(res, 200, { keys: state.apiKeys.map(publicKey) });
    }
    if (parts[1] && method === "PATCH") {
      const body = await readBody(req);
      const k = state.apiKeys.find((x) => x.id === parts[1]);
      if (!k) return bad(res, 404, "key not found");
      if (typeof body.name === "string") k.name = body.name.slice(0, 60);
      if (typeof body.enabled === "boolean") k.enabled = body.enabled;
      if (body.rpm !== undefined) k.rpm = Number(body.rpm) || 0;
      if (Array.isArray(body.accountIds)) k.accountIds = body.accountIds;
      if (Array.isArray(body.models)) k.models = body.models;
      store.save();
      return json(res, 200, { ok: true, record: publicKey(k) });
    }
    if (parts[1] && method === "DELETE") {
      store.revokeApiKey(parts[1]);
      return json(res, 200, { ok: true });
    }
  }

  // --- logs, usage --------------------------------------------------------
  if (parts[0] === "logs" && method === "GET") {
    const limit = Number(url.searchParams.get("limit")) || 100;
    return json(res, 200, { logs: store.recentLogs(limit) });
  }

  if (parts[0] === "usage" && method === "GET") {
    return json(res, 200, state.usage);
  }

  // --- settings -----------------------------------------------------------
  if (parts[0] === "settings" && method === "PATCH") {
    const body = await readBody(req);
    const s = state.settings;
    if (typeof body.defaultModel === "string") s.defaultModel = body.defaultModel;
    if (typeof body.allowLocalWithoutKey === "boolean") s.allowLocalWithoutKey = body.allowLocalWithoutKey;
    if (typeof body.logBodies === "boolean") {
      s.logBodies = body.logBodies;
      // Once the operator sets it explicitly, the upgrade migration must not
      // flip it back off on the next start.
      s.logBodiesConfirmed = true;
    }
    if (typeof body.retryOtherAccounts === "boolean") s.retryOtherAccounts = body.retryOtherAccounts;
    store.save();
    return json(res, 200, { ok: true, settings: s });
  }

  // --- export / import ----------------------------------------------------
  if (parts[0] === "export" && method === "GET") {
    const secrets = url.searchParams.get("secrets") === "1";
    return json(res, 200, store.exportState({ includeSecrets: secrets }));
  }

  if (parts[0] === "import" && method === "POST") {
    const body = await readBody(req);
    try {
      store.importState(body);
      return json(res, 200, { ok: true });
    } catch (err) {
      return bad(res, 400, err.message);
    }
  }

  return bad(res, 404, "unknown admin route");
}

async function enrichAccount(account) {
  try {
    const me = await up.fetchMe(account);
    account.tokens.plan = me.plan || "";
    account.email = account.email || me.email || "";
    account.label = account.label || account.email;
    const spaces = await up.fetchWorkspaces(account).catch(() => []);
    const active = spaces.find((s) => s.is_default) || spaces[0];
    if (active?.id) account.tokens.workspaceId = active.id;
    await refreshCredits(account);
    store.save();
  } catch (err) {
    throw err;
  }
}

// ---------------------------------------------------------------------------
// static files
// ---------------------------------------------------------------------------

function serveStatic(req, res, url) {
  let rel = url.pathname.replace(/^\/panel\/?/, "");
  if (!rel || rel === "") rel = "index.html";
  if (rel.includes("..")) return bad(res, 400, "bad path");
  const file = join(uiDir, rel);
  if (!existsSync(file)) {
    // SPA fallback
    const index = join(uiDir, "index.html");
    if (existsSync(index)) {
      const buf = readFileSync(index);
      return send(res, 200, buf, { "Content-Type": MIME[".html"] });
    }
    return bad(res, 404, "not found");
  }
  const buf = readFileSync(file);
  send(res, 200, buf, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    // CORS for local clients.
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-API-Key");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }

    try {
      // health
      if (url.pathname === "/health" && req.method === "GET") {
        const accounts = store.getState().accounts;
        return json(res, 200, {
          ok: true,
          version: config.version,
          accounts: accounts.length,
          usable: accounts.filter((a) => a.enabled && !pool.isCooling(a)).length,
          uptime: Math.round(process.uptime()),
        });
      }

      // panel
      if (url.pathname === "/" || url.pathname === "/panel" || url.pathname.startsWith("/panel/")) {
        return serveStatic(req, res, url);
      }

      // admin api
      if (url.pathname.startsWith("/admin/api/")) {
        return await adminRoute(req, res, url);
      }

      // openai-compatible
      if (url.pathname === "/v1/models" && req.method === "GET") {
        if (!authorizeApi(req, res)) return;
        return json(res, 200, oa.openaiModelList());
      }

      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        const key = authorizeApi(req, res);
        if (!key) return;
        return await handleChat(req, res, key);
      }

      if (url.pathname === "/v1" || url.pathname === "/v1/") {
        return json(res, 200, {
          object: "list",
          message: "OpenAI-compatible endpoint",
          endpoints: ["/v1/models", "/v1/chat/completions"],
        });
      }

      return bad(res, 404, "not found");
    } catch (err) {
      const status = err?.status || 500;
      if (!res.headersSent) bad(res, status, err?.message || "internal error");
      else res.end();
      if (status >= 500) console.error("[server]", err);
    }
  });
}
