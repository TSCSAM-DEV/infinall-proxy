// src/index.js — entry point and process lifecycle.

import { config } from "./config.js";
import { createServer } from "./server.js";
import * as store from "./store.js";
import * as up from "./upstream.js";
import * as pool from "./pool.js";
import * as oa from "./openai.js";
import { pruneLogFiles } from "./store.js";

const args = new Set(process.argv.slice(2));

if (args.has("--help") || args.has("-h")) {
  console.log(`infinall-proxy ${config.version}

Usage: node src/index.js [options]

  --accounts       list configured accounts
  --health         check that the local server answers

Environment:
  HOST, PORT, INFPROXY_DATA, PUBLIC_URL, ALLOW_REMOTE_PANEL,
  API_BASE, APP_ORIGIN, CHAT_BASE, DEFAULT_MODEL,
  PER_ACCOUNT_CONCURRENCY, LOG_RETENTION_DAYS, TRUST_PROXY`);
  process.exit(0);
}

if (args.has("--accounts")) {
  const list = store.getState().accounts;
  if (!list.length) {
    console.log("no accounts configured");
  } else {
    for (const a of list) {
      const flags = [a.primary ? "primary" : "", a.enabled ? "" : "disabled"].filter(Boolean).join(",");
      console.log(`${a.id}  ${a.email || a.label}  plan=${a.tokens?.plan || "?"}  ${flags}`);
    }
  }
  process.exit(0);
}

if (args.has("--set-password")) {
  console.error("the panel no longer uses a password; it is limited to this machine");
  process.exit(1);
} else {
  start();
}

function start() {
  const server = createServer();
  server.listen(config.port, config.host, () => {
    const base = config.publicUrl || `http://${config.host}:${config.port}`;
    console.log(`infinall-proxy ${config.version}`);
    console.log(`  panel : ${base}/panel`);
    console.log(`  api   : ${base}/v1`);
    console.log(`  data  : ${config.dataDir}`);
    if (!config.allowRemotePanel) {
      console.log("  note  : the panel answers this machine only; ALLOW_REMOTE_PANEL=1 opens it to the network");
    }
  });

  server.on("error", (err) => {
    console.error("[server]", err.message);
    process.exitCode = 1;
  });

  // Warm the catalog so /v1/models answers with the real list before anyone
  // opens the panel.
  (async () => {
    const account = pool.candidates()[0];
    if (!account) return;
    try {
      await oa.loadCatalog(account, { force: true });
      console.log("  models: catalog loaded");
    } catch (err) {
      console.error(`[catalog] warm-up failed: ${err.message}`);
    }
  })();

  // The upstream extracts facts from every conversation and injects them into
  // later requests, across all chats. A proxy must be stateless, so the list is
  // cleared on start and kept empty while running. INFPROXY_KEEP_MEMORY=1 opts
  // out for an operator who wants the service's own memory.
  if (config.clearUpstreamMemory) {
    const sweep = async (label) => {
      for (const a of store.getState().accounts) {
        if (!a.enabled || a.needsReauth) continue;
        try {
          const { found, removed } = await up.clearMemories(a);
          if (found) console.log(`[memory] ${label} ${a.label || a.email}: cleared ${removed}/${found}`);
        } catch (err) {
          console.error(`[memory] ${a.label || a.email}: ${err.message}`);
        }
      }
    };
    (async () => {
      const account = pool.candidates()[0];
      if (!account) return;
      try { await up.ensureToken(account); } catch { return; }
      await sweep("start");
    })();
    // Facts are written as a chat runs, so a sweep after each burst keeps the
    // next request from inheriting them.
    const memorySweep = setInterval(() => sweep("periodic"), 10 * 60_000);
    memorySweep.unref?.();
  }

  // Refresh tokens in the background so idle accounts stay warm. Access tokens
  // live about fifteen minutes, so a three-minute threshold keeps the cookie
  // rotation infrequent without leaving requests to pay for a refresh.
  const keepAlive = setInterval(async () => {
    for (const a of store.getState().accounts) {
      if (!a.enabled || !a.tokens?.cookies || a.needsReauth) continue;
      const exp = a.tokens.accessExp || 0;
      if (exp && exp - Date.now() > 3 * 60_000) continue;
      try { await up.forceRefresh(a); } catch (err) {
        console.error(`[keepalive] ${a.label}: ${err.message}`);
      }
    }
  }, 5 * 60_000);
  keepAlive.unref?.();

  // Prune old logs once a day.
  const prune = setInterval(() => pruneLogFiles(), 24 * 3600_000);
  prune.unref?.();
  pruneLogFiles();

  const shutdown = (sig) => {
    console.log(`\n[${sig}] shutting down`);
    server.close(() => {
      store.flush();
      process.exit(0);
    });
    setTimeout(() => { store.flush(); process.exit(0); }, 3000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    console.error("[uncaught]", err);
  });
  process.on("unhandledRejection", (err) => {
    console.error("[unhandled]", err);
  });
}
