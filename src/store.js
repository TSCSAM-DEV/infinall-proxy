// src/store.js — durable state: accounts, keys, settings, usage, logs.
//
// The whole state is a single JSON document rewritten atomically (tmp + rename)
// with mode 0600. Writes are debounced; flush() forces one immediately.

import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
  appendFileSync, readdirSync, unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { config } from "./config.js";

const STATE_VERSION = 1;
const dir = config.dataDir;
const statePath = join(dir, "state.json");
const logDir = join(dir, "logs");

function ensureDirs() {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true, mode: 0o700 });
}

function fresh() {
  return {
    version: STATE_VERSION,
    createdAt: new Date().toISOString(),
    settings: {
      defaultModel: config.defaultModel,
      perAccountConcurrency: config.perAccountConcurrency,
      chatTimeoutMs: config.chatTimeoutMs,
      allowLocalWithoutKey: false,
      // Off by default: a proxy must not keep the text of chats. Turning it on
      // writes the last user message of each request to the log file.
      logBodies: false,
      retryOtherAccounts: true,
    },
    accounts: [],
    apiKeys: [],
    usage: { total: { requests: 0, failures: 0, tokens: 0 }, byDay: {}, byAccount: {}, byKey: {} },
  };
}

let state = fresh();
let dirty = false;
let timer = null;
const logRing = [];
const MAX_RING = 1000;

function load() {
  ensureDirs();
  if (!existsSync(statePath)) return;
  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      state = { ...fresh(), ...parsed };
      state.settings = { ...fresh().settings, ...(parsed.settings || {}) };
      state.usage = { ...fresh().usage, ...(parsed.usage || {}) };
      state.accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
      state.apiKeys = Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [];
      // Older state files carried panel credentials and sessions; drop them.
      delete state.sessions;
      delete state.panel;
      // A proxy must not retain chat text. Files written before this default
      // flipped to off carry logBodies:true; honour that only when the operator
      // re-enables it deliberately after the upgrade.
      if (parsed.settings?.logBodies === true && !parsed.settings?.logBodiesConfirmed) {
        state.settings.logBodies = false;
        state.settings.logBodiesConfirmed = true;
      }
    }
  } catch (err) {
    const broken = `${statePath}.broken-${Date.now()}`;
    try { renameSync(statePath, broken); } catch {}
    console.error(`[store] state unreadable (${err.message}); moved to ${broken}`);
  }
}

function writeNow() {
  if (!dirty) return;
  dirty = false;
  ensureDirs();
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, statePath);
  try { chmodSync(statePath, 0o600); } catch {}
}

export function save() {
  dirty = true;
  if (timer) return;
  timer = setTimeout(() => { timer = null; writeNow(); }, 1000);
}

export function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  writeNow();
}

export function getState() { return state; }

// ---------------------------------------------------------------------------
// api keys
// ---------------------------------------------------------------------------

const KEY_PREFIX = "inp-";

export function newApiKey(name, opts = {}) {
  const raw = KEY_PREFIX + randomBytes(24).toString("base64url");
  const rec = {
    id: randomBytes(8).toString("hex"),
    name: String(name || "key").slice(0, 60),
    prefix: raw.slice(0, 12),
    hash: createHash("sha256").update(raw).digest("hex"),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    enabled: true,
    rpm: Number(opts.rpm) || 0,
    accountIds: Array.isArray(opts.accountIds) ? opts.accountIds : [],
    models: Array.isArray(opts.models) ? opts.models : [],
    usage: { requests: 0, tokens: 0 },
  };
  state.apiKeys.push(rec);
  save();
  return { raw, record: rec };
}

export function findApiKey(raw) {
  if (!raw) return null;
  const hash = createHash("sha256").update(String(raw)).digest("hex");
  return state.apiKeys.find((k) => k.hash === hash && k.enabled) || null;
}

export function touchApiKey(rec, tokens = 0) {
  if (!rec) return;
  rec.lastUsedAt = new Date().toISOString();
  rec.usage.requests = (rec.usage.requests || 0) + 1;
  rec.usage.tokens = (rec.usage.tokens || 0) + (tokens || 0);
  save();
}

export function revokeApiKey(id) {
  state.apiKeys = state.apiKeys.filter((k) => k.id !== id);
  save();
}

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

export function newAccountRecord({ email, label, tokens }) {
  const now = new Date().toISOString();
  // Re-adding an account that already exists (typically after its sign-in
  // expired) must revive that record instead of leaving a dead duplicate next
  // to a fresh one, or the pool keeps selecting the dead one.
  const existing = email
    ? state.accounts.find((a) => a.email && a.email.toLowerCase() === String(email).toLowerCase())
    : null;
  if (existing) {
    existing.label = label || existing.label || email;
    existing.enabled = true;
    existing.needsReauth = false;
    existing.cooldownUntil = 0;
    existing.cooldownReason = "";
    existing.lastError = "";
    existing.lastStatus = "";
    existing.tokens = {
      ...existing.tokens,
      access: tokens?.access || "",
      accessExp: tokens?.accessExp || 0,
      cookies: tokens?.cookies || "",
      userId: tokens?.userId || existing.tokens?.userId || "",
      plan: tokens?.plan || existing.tokens?.plan || "",
    };
    save();
    return existing;
  }
  const rec = {
    id: randomBytes(8).toString("hex"),
    email: email || "",
    label: label || email || "account",
    enabled: true,
    primary: state.accounts.length === 0,
    addedAt: now,
    lastUsedAt: null,
    tokens: {
      access: tokens?.access || "",
      accessExp: tokens?.accessExp || 0,
      cookies: tokens?.cookies || "",     // raw Cookie header for the refresh call
      userId: tokens?.userId || "",
      plan: tokens?.plan || "",
    },
    cooldownUntil: 0,
    cooldownReason: "",
    lastError: "",
    lastStatus: "",
    stats: { requests: 0, failures: 0, tokens: 0 },
  };
  state.accounts.push(rec);
  save();
  return rec;
}

export function findAccount(id) {
  return state.accounts.find((a) => a.id === id) || null;
}

export function removeAccount(id) {
  state.accounts = state.accounts.filter((a) => a.id !== id);
  if (state.accounts.length && !state.accounts.some((a) => a.primary)) {
    state.accounts[0].primary = true;
  }
  save();
}

// ---------------------------------------------------------------------------
// usage + logs
// ---------------------------------------------------------------------------

export function recordUsage({ accountId, keyId, tokens = 0, failed = false }) {
  const day = new Date().toISOString().slice(0, 10);
  const u = state.usage;
  u.total.requests += 1;
  if (failed) u.total.failures += 1;
  u.total.tokens += tokens || 0;

  u.byDay[day] ||= { requests: 0, failures: 0, tokens: 0 };
  u.byDay[day].requests += 1;
  if (failed) u.byDay[day].failures += 1;
  u.byDay[day].tokens += tokens || 0;

  if (accountId) {
    u.byAccount[accountId] ||= { requests: 0, failures: 0, tokens: 0 };
    u.byAccount[accountId].requests += 1;
    if (failed) u.byAccount[accountId].failures += 1;
    u.byAccount[accountId].tokens += tokens || 0;
  }
  if (keyId) {
    u.byKey[keyId] ||= { requests: 0, failures: 0, tokens: 0 };
    u.byKey[keyId].requests += 1;
    if (failed) u.byKey[keyId].failures += 1;
    u.byKey[keyId].tokens += tokens || 0;
  }
  pruneDays();
  save();
}

function pruneDays() {
  const cutoff = new Date(Date.now() - config.logRetentionDays * 86400_000)
    .toISOString().slice(0, 10);
  for (const day of Object.keys(state.usage.byDay)) {
    if (day < cutoff) delete state.usage.byDay[day];
  }
}

// logEntry records request metadata always; the chat text itself is written
// only when the operator turns logBodies on. Keeping the two decisions apart
// means the panel still shows traffic while the proxy stays stateless about
// what was actually said.
export function logEntry(entry) {
  const row = { at: new Date().toISOString(), ...entry };
  if (!state.settings.logBodies) delete row.prompt;
  logRing.push(row);
  if (logRing.length > MAX_RING) logRing.splice(0, logRing.length - MAX_RING);
  try {
    ensureDirs();
    const day = row.at.slice(0, 10);
    appendFileSync(join(logDir, `${day}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch (err) {
    console.error("[store] log write failed:", err.message);
  }
}

export function recentLogs(limit = 100) {
  return logRing.slice(-Math.max(1, Math.min(limit, MAX_RING))).reverse();
}

export function pruneLogFiles() {
  const cutoff = new Date(Date.now() - config.logRetentionDays * 86400_000)
    .toISOString().slice(0, 10);
  try {
    for (const f of readdirSync(logDir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
      if (f.slice(0, 10) < cutoff) unlinkSync(join(logDir, f));
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// export / import
// ---------------------------------------------------------------------------

export function exportState({ includeSecrets = false } = {}) {
  const clone = JSON.parse(JSON.stringify(state));
  if (!includeSecrets) {
    for (const a of clone.accounts) {
      a.tokens = { access: a.tokens.access ? "<redacted>" : "", cookies: a.tokens.cookies ? "<redacted>" : "" };
    }
    for (const k of clone.apiKeys) delete k.hash;
  }
  return clone;
}

export function importState(next) {
  if (!next || typeof next !== "object" || !Array.isArray(next.accounts)) {
    throw new Error("invalid state document");
  }
  state = { ...fresh(), ...next };
  state.settings = { ...fresh().settings, ...(next.settings || {}) };
  save();
  flush();
}

load();
