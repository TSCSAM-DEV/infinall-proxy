// src/pool.js — account selection, cooldowns, and concurrency control.

import { config } from "./config.js";
import { getState, save } from "./store.js";
import { UpstreamError, ensureToken } from "./upstream.js";

const active = new Map(); // accountId -> in-flight count

export function isCooling(account, now = Date.now()) {
  return account.cooldownUntil > now;
}

export function cooldownSeconds(account, now = Date.now()) {
  return Math.max(0, Math.ceil((account.cooldownUntil - now) / 1000));
}

export function setCooldown(account, ms, reason) {
  account.cooldownUntil = Date.now() + ms;
  account.cooldownReason = reason || "temporarily unavailable";
  save();
}

export function clearCooldown(account) {
  account.cooldownUntil = 0;
  account.cooldownReason = "";
  save();
}

// orderedAccounts returns enabled accounts in selection order: the primary
// first, then the rest in insertion order. Cooling accounts are included but
// flagged so the UI can show them.
export function orderedAccounts({ includeDisabled = false } = {}) {
  const list = getState().accounts.filter((a) => includeDisabled || a.enabled);
  const primary = list.filter((a) => a.primary);
  const rest = list.filter((a) => !a.primary);
  return [...primary, ...rest];
}

function capacity(account) {
  const limit = Math.max(1, config.perAccountConcurrency);
  return (active.get(account.id) || 0) < limit;
}

export function acquire(account) {
  active.set(account.id, (active.get(account.id) || 0) + 1);
}

export function release(account) {
  const n = (active.get(account.id) || 1) - 1;
  if (n <= 0) active.delete(account.id);
  else active.set(account.id, n);
}

export function inflight(accountId) {
  return active.get(accountId) || 0;
}

// candidates filters the pool for a request. When the caller names accounts
// (via an API key's allow-list), only those are considered.
export function candidates({ allowIds = [] } = {}) {
  const now = Date.now();
  const allow = new Set(allowIds || []);
  return orderedAccounts().filter((a) => {
    if (allow.size && !allow.has(a.id)) return false;
    if (!a.tokens?.access && !a.tokens?.cookies) return false;
    return true;
  }).sort((a, b) => {
    const ca = isCooling(a, now) ? 1 : 0;
    const cb = isCooling(b, now) ? 1 : 0;
    if (ca !== cb) return ca - cb;
    const fa = capacity(a) ? 0 : 1;
    const fb = capacity(b) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return 0;
  });
}

export function hasUsableAccount(opts) {
  const now = Date.now();
  return candidates(opts).some((a) => !isCooling(a, now));
}

// classify decides how a failure should affect an account.
export function classify(err) {
  if (!(err instanceof UpstreamError)) return { cooldownMs: 0, fatal: false };
  if (err.kind === "auth") return { cooldownMs: config.authCooldownMs, fatal: true };
  if (err.kind === "rate") return { cooldownMs: config.rateLimitCooldownMs, fatal: false };
  if (err.kind === "network") return { cooldownMs: config.transientCooldownMs, fatal: false };
  if (err.kind === "upstream" && err.status >= 500) {
    return { cooldownMs: config.transientCooldownMs, fatal: false };
  }
  return { cooldownMs: 0, fatal: false };
}

export function noteFailure(account, err) {
  const { cooldownMs } = classify(err);
  account.lastError = err?.message || String(err);
  account.lastStatus = err?.status ? String(err.status) : "";
  account.stats.failures = (account.stats.failures || 0) + 1;
  if (cooldownMs) setCooldown(account, cooldownMs, account.lastError);
  save();
}

export function noteSuccess(account, { tokens = 0, model = "" } = {}) {
  account.lastUsedAt = new Date().toISOString();
  account.lastError = "";
  account.lastStatus = "200";
  account.stats.requests = (account.stats.requests || 0) + 1;
  account.stats.tokens = (account.stats.tokens || 0) + (tokens || 0);
  if (model) account.lastModel = model;
  if (account.cooldownReason === "temporarily unavailable") clearCooldown(account);
  save();
}

// warmTokens makes sure an account has a live access token before use, so a
// request is not wasted on an expired token.
//
// An account flagged needsReauth is not dead for ever. The flag records that a
// refresh once failed with a revoked cookie, but the cookie can be renewed in
// the browser, and a stale flag would then keep a working account out of the
// pool indefinitely. So the flag only stops the *background* refresh from
// hammering the upstream; a real request still gets one honest attempt, and a
// successful refresh clears the flag.
const lastProbe = new Map(); // accountId -> epoch ms

export async function warm(account) {
  // Probe a flagged account at most once a minute, so a genuinely dead one
  // does not cost a network round trip on every request.
  if (account.needsReauth) {
    const seen = lastProbe.get(account.id) || 0;
    if (Date.now() - seen < 60_000) {
      account.lastError = account.lastError || "sign-in expired; add this account again";
      return false;
    }
    lastProbe.set(account.id, Date.now());
  }
  try {
    await ensureToken(account);
    if (account.needsReauth) {
      account.needsReauth = false;
      account.lastError = "";
      lastProbe.delete(account.id);
      save();
    }
    return true;
  } catch (err) {
    if (account.needsReauth) {
      account.lastError = account.lastError || "sign-in expired; add this account again";
    }
    noteFailure(account, err);
    return false;
  }
}
