// src/config.js — environment-derived settings. Nothing here touches disk.

import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ""));

export const config = {
  host: env.HOST || "127.0.0.1",
  port: Number.parseInt(env.PORT, 10) || 8787,

  // Where accounts, keys, logs and settings live.
  dataDir: env.INFPROXY_DATA || join(homedir(), ".infinall-proxy"),

  // The public origin clients should use. Falls back to the listen address.
  publicUrl: (env.PUBLIC_URL || "").replace(/\/$/, ""),

  // Upstream surface.
  apiBase: env.API_BASE || "https://api.infinall.ai/api/v1",
  appOrigin: env.APP_ORIGIN || "https://app.infinall.ai",
  chatBase: env.CHAT_BASE || "https://api.infinall.ai/api/v1/chat",

  // The panel has no password; it is reachable only from the same machine
  // unless remote access is explicitly allowed (put a reverse proxy with its
  // own authentication in front if you open it to a network).
  allowRemotePanel: truthy(env.ALLOW_REMOTE_PANEL),

  // Allow API keys to be used without a per-request account override.
  defaultModel: env.DEFAULT_MODEL || "auto",

  // Upstream request timeout for a single chat run.
  chatTimeoutMs: Number.parseInt(env.CHAT_TIMEOUT_MS, 10) || 20 * 60 * 1000,

  // How long a run may stay open without producing a real event before it is
  // treated as stalled. The service sends ping comments while it thinks, so
  // bytes alone are not progress.
  idleTimeoutMs: Number.parseInt(env.IDLE_TIMEOUT_MS, 10) || 90 * 1000,

  // Retain N days of request logs.
  logRetentionDays: Number.parseInt(env.LOG_RETENTION_DAYS, 10) || 30,

  // The upstream service keeps a per-account memory of facts extracted from
  // conversations and injects it into every later request. A proxy must be
  // stateless, so that list is cleared. Set INFPROXY_KEEP_MEMORY=1 to leave the
  // upstream memory alone.
  clearUpstreamMemory: !truthy(env.INFPROXY_KEEP_MEMORY),

  // Trust X-Forwarded-For when behind a reverse proxy.
  trustProxy: truthy(env.TRUST_PROXY),

  // State recovery and refresh behaviour.
  refreshSkewMs: 90 * 1000,
  authCooldownMs: 10 * 60 * 1000,
  transientCooldownMs: 60 * 1000,
  rateLimitCooldownMs: 5 * 60 * 1000,

  // Concurrency per account, so a single account is not hammered.
  perAccountConcurrency: Number.parseInt(env.PER_ACCOUNT_CONCURRENCY, 10) || 4,

  version: "2.0.10",
};

export function originPairs() {
  return {
    app: config.appOrigin.replace(/\/$/, ""),
    api: new URL(config.apiBase).origin,
  };
}
