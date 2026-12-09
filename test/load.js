// test/load.js — the behaviours that only appear under a heavy project.
//
// The Windows/Linux question was a red herring for this class of bug: a heavy
// project fails on both, because it sends several requests at once and each one
// carries a large history. These tests cover the four failures measured on the
// live service:
//
//   1. every request reaching the upstream at once, so the surplus got HTTP 429
//   2. a temporary 429 being returned to the caller instead of retried
//   3. an upstream that never sends headers being waited on until the client
//      gave up, instead of being reported as stalled
//   4. an abandoned request holding its account's concurrency slot
//
// Each test fails on the code as it was before these fixes; that was checked by
// reverting the fix and watching it go red.

import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` \u2014 ${extra}` : ""}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A controllable upstream. It records how many runs are open at once, can refuse
// a burst with the exact body the live service uses, and can go silent before
// sending response headers.
function makeUpstream() {
  const state = {
    inFlight: 0,
    peak: 0,
    runsStarted: 0,
    burst: 0,
    always429: false,
    stallHeaders: false,
    // The live service accepts only a few runs at once and refuses the surplus
    // with HTTP 429. Measured against the real service: 10 parallel requests
    // produced 4 refusals, twice in a row, while the proxy forwarded all ten.
    concurrentLimit: 0,
    refusals: 0,
    // When set, an events stream never finishes on its own. Only the proxy
    // closing the connection can end it, which is what makes the abandoned-run
    // test meaningful: a held slot would block the next request forever.
    holdOpen: false,
    closedConnections: 0,
    // Drop the next N chat starts at the socket level, before the body is read.
    dropConnections: 0,
    dropped: 0,
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      for await (const _ of req) { /* drain the body */ }
    }
    const url = req.url || "";

    if (url.includes("/auth/refresh")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        data: {
          accessToken: "tok." + Buffer.from(JSON.stringify({
            email: "load@example.com", exp: Math.floor(Date.now() / 1000) + 3600,
          })).toString("base64url") + ".sig",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      }));
    }
    if (url.includes("/auth/")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: {} }));
    }
    if (url.includes("/chat/api/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models: [{ id: "auto", name: "Auto" }] }));
    }
    if (url.includes("/chat/api/memory")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ memories: [] }));
    }
    if (url.includes("/chat/api/chat") && req.method === "POST") {
      // The live service refuses a burst with this exact shape.
      if (state.always429 || state.burst > 0) {
        if (state.burst > 0) state.burst -= 1;
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ message: "Http Exception", code: "HTTP_429" }));
      }
      // The surplus beyond the ceiling is refused, like the real service.
      if (state.concurrentLimit && state.inFlight >= state.concurrentLimit) {
        state.refusals += 1;
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ message: "Http Exception", code: "HTTP_429" }));
      }
      // Drop the socket before reading the body. This is what a dead pooled
      // connection or a dropped tunnel looks like from the client side, and it
      // is the failure that produced "upstream unreachable: fetch failed" 26
      // times in one day on the live service. Node's fetch does not retry a
      // POST after this, so the proxy has to.
      if (state.dropConnections > 0) {
        state.dropConnections -= 1;
        state.dropped += 1;
        req.socket.destroy();
        return;
      }
      state.runsStarted += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({ run_id: `run-${state.runsStarted}` }));
    }
    if (url.includes("/events")) {
      if (state.stallHeaders) {
        // Never send headers, like an upstream that is thinking far too long.
        await sleep(60_000);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A short, finite run: the point of these tests is concurrency and
      // recovery, not stream length. It ends on its own so a request that is
      // not abandoned also finishes — unless holdOpen is set, in which case the
      // only way out is the proxy closing the connection.
      let n = 0;
      const tick = setInterval(() => {
        if (res.destroyed) { clearInterval(tick); return; }
        n += 1;
        if (state.holdOpen) {
          res.write(`id: ${n}\ndata: ${JSON.stringify({ type: "thinking", text: "t" })}\n\n`);
          return;
        }
        if (n <= 6) {
          res.write(`id: ${n}\ndata: ${JSON.stringify({ type: "thinking", text: "t" })}\n\n`);
          return;
        }
        clearInterval(tick);
        res.write(`id: ${n}\ndata: ${JSON.stringify("done")}\n\n`);
        res.write(`id: ${n + 1}\ndata: ${JSON.stringify({ type: "run_end", status: "completed" })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }, 120);
      res.on("close", () => {
        clearInterval(tick);
        state.closedConnections += 1;
        state.inFlight = Math.max(0, state.inFlight - 1);
      });
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  return { server, state };
}

async function startProxy({ port, apiBase, chatBase, env = {} }) {
  const dataDir = mkdtempSync(join(tmpdir(), "infproxy-load-"));
  const proc = spawn(process.execPath, ["src/index.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      INFPROXY_DATA: dataDir,
      API_BASE: apiBase,
      CHAT_BASE: chatBase,
      INFPROXY_KEEP_MEMORY: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {}
    await sleep(150);
  }

  const api = (p, opts = {}) => fetch(`${base}/admin/api/${p}`, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
  });

  let r = await api("accounts/identify", { method: "POST", body: JSON.stringify({ email: "load@example.com" }) });
  const { sessionId } = await r.json();
  await api("accounts/verify", {
    method: "POST",
    body: JSON.stringify({ sessionId, code: "123456", email: "load@example.com" }),
  });
  r = await api("keys", { method: "POST", body: JSON.stringify({ label: "load" }) });
  const key = (await r.json()).key;

  const chat = (content, extra = {}) => {
    const { signal, ...rest } = extra;
    return fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content }], ...rest }),
    });
  };

  return { proc, dataDir, base, chat, key, log: () => log };
}

async function main() {
  const upstream = makeUpstream();
  const UP_PORT = 9031;
  const PROXY_PORT = 9032;
  await new Promise((r) => upstream.server.listen(UP_PORT, "127.0.0.1", r));

  const proxy = await startProxy({
    port: PROXY_PORT,
    apiBase: `http://127.0.0.1:${UP_PORT}/api/v1`,
    chatBase: `http://127.0.0.1:${UP_PORT}/api/v1/chat`,
    env: { PER_ACCOUNT_CONCURRENCY: "2" },
  });

  try {
    // ---- 1. the concurrency limit is real ------------------------------
    // Sorting alone let all of these through, which is what produced the 429s.
    upstream.state.peak = 0;
    upstream.state.runsStarted = 0;
    const parallel = await Promise.all(
      Array.from({ length: 6 }, (_, i) => proxy.chat(`request ${i}`).then((r) => r.status)),
    );
    check("every parallel request is answered", parallel.every((s) => s === 200), JSON.stringify(parallel));
    check("no more than the configured number reach the upstream at once",
      upstream.state.peak <= 2, `peak ${upstream.state.peak}`);
    check("all six really ran", upstream.state.runsStarted === 6, String(upstream.state.runsStarted));

    // ---- 2. a burst 429 is retried -------------------------------------
    upstream.state.burst = 2;
    upstream.state.runsStarted = 0;
    let r = await proxy.chat("burst");
    check("a temporary 429 is retried instead of returned",
      r.status === 200, `${r.status} ${(await r.text()).slice(0, 120)}`);

    // ---- 2b. the real-world case ---------------------------------------
    // A heavy project sends more requests than the service accepts at once. The
    // service refuses the surplus with HTTP 429 and accepts it a moment later.
    // Measured on the live service, ten parallel requests lost four to this.
    // Every request must still be answered, and the upstream must never be
    // pushed past the ceiling the proxy was configured for.
    upstream.state.concurrentLimit = 3;
    upstream.state.refusals = 0;
    upstream.state.runsStarted = 0;
    const heavy = await Promise.all(
      Array.from({ length: 10 }, (_, i) => proxy.chat(`heavy ${i}`).then((res) => res.status)),
    );
    check("ten parallel requests are all answered under a refusing upstream",
      heavy.every((s) => s === 200), JSON.stringify(heavy));
    check("the proxy never pushed past its own concurrency limit",
      upstream.state.refusals === 0, `${upstream.state.refusals} refusals`);
    upstream.state.concurrentLimit = 0;

    // ---- 2c. a dropped connection is retried, not returned --------------
    // The dominant failure on the live service was not 429 but
    // "upstream unreachable: fetch failed": 26 of them in one day, in bursts
    // where several accounts failed in the same instant. That is one dead
    // pooled socket shared by every account pointing at the same origin.
    // Node's fetch will not retry a POST after it, so the proxy must, on a
    // fresh connection.
    upstream.state.dropConnections = 1;
    upstream.state.dropped = 0;
    upstream.state.runsStarted = 0;
    r = await proxy.chat("dropped once");
    const dropBody = await r.text();
    check("a dropped connection is retried instead of returned",
      r.status === 200, `${r.status} ${dropBody.slice(0, 160)}`);
    check("the retry really reached the upstream again",
      upstream.state.dropped === 1 && upstream.state.runsStarted >= 1,
      `dropped ${upstream.state.dropped}, runs ${upstream.state.runsStarted}`);
    upstream.state.dropConnections = 0;

    // A failure that keeps failing must not be retried forever: the caller gets
    // an error, and that error names the reason instead of "fetch failed".
    upstream.state.dropConnections = 20;
    upstream.state.dropped = 0;
    r = await proxy.chat("always dropped");
    const alwaysBody = await r.text();
    check("a connection that never succeeds still answers with an error",
      r.status !== 200, `${r.status} ${alwaysBody.slice(0, 120)}`);
    check("the error names the connection, not just \"fetch failed\"",
      /socket|closed|unreachable|ECONNRESET|UND_ERR/i.test(alwaysBody),
      alwaysBody.slice(0, 200));
    upstream.state.dropConnections = 0;

    // ---- 3. an upstream that never sends headers is reported, not hung --
    // A 2s idle budget must surface as a clear error quickly. Before the fix
    // the wait was 180s and the client always gave up first.
    upstream.state.stallHeaders = true;
    const stallProxy = await startProxy({
      port: 9033,
      apiBase: `http://127.0.0.1:${UP_PORT}/api/v1`,
      chatBase: `http://127.0.0.1:${UP_PORT}/api/v1/chat`,
      env: { IDLE_TIMEOUT_MS: "2000" },
    });
    const t0 = Date.now();
    r = await stallProxy.chat("stall");
    const stallMs = Date.now() - t0;
    const stallBody = await r.text();
    check("a stalled upstream is reported within its idle budget",
      stallMs < 12_000, `${stallMs}ms`);
    check("the stall error names the reason",
      /did not answer|stopped responding/i.test(stallBody), stallBody.slice(0, 160));
    stallProxy.proc.kill("SIGKILL");
    rmSync(stallProxy.dataDir, { recursive: true, force: true });
    upstream.state.stallHeaders = false;

    // ---- 4. an abandoned request frees its slot ------------------------
    // With a limit of one, the next request could only start at once if the
    // abandoned run had really been dropped.
    const slotProxy = await startProxy({
      port: 9034,
      apiBase: `http://127.0.0.1:${UP_PORT}/api/v1`,
      chatBase: `http://127.0.0.1:${UP_PORT}/api/v1/chat`,
      env: { PER_ACCOUNT_CONCURRENCY: "1" },
    });
    const before = upstream.state.closedConnections;
    upstream.state.holdOpen = true;
    const ctl = new AbortController();
    // Read a little of the response first, then walk away: that is what a real
    // client timeout looks like. Aborting before the body is ever touched does
    // not close the socket, so it would not exercise the proxy's handling.
    const abandonedResp = slotProxy.chat("abandon me", { stream: true, signal: ctl.signal }).catch(() => {});
    const abandoned = (async () => {
      const r = await abandonedResp;
      const rd = r.body.getReader();
      const f1 = await rd.read();
      await rd.read();
    })().catch(() => {});
    await sleep(600);
    ctl.abort();
    // Let the abandoned request unwind completely first. The claim under test is
    // that its slot is freed promptly, not that the proxy's bookkeeping is
    // instant; measuring from mid-unwind conflated the two.
    await abandoned;
    const t1 = Date.now();
    const started = await slotProxy.chat("next", { stream: true });
    const reader = started.body.getReader();
    await reader.read();
    const waited = Date.now() - t1;
    await reader.cancel().catch(() => {});
    upstream.state.holdOpen = false;
    check("the abandoned run is closed upstream",
      upstream.state.closedConnections > before, `${before} -> ${upstream.state.closedConnections}`);
    // With the run held open and one slot, this request could only start if the
    // abandoned run had really been dropped. Before the fix it queued until the
    // retry deadline expired.
    check("the next request is not queued behind the abandoned run",
      waited < 2500, `waited ${waited}ms`);
    slotProxy.proc.kill("SIGKILL");
    rmSync(slotProxy.dataDir, { recursive: true, force: true });

    // The first frame above arriving at all proves the slot was free; if the
    // abandoned run still held it, this request would have queued behind a run
    // that never ends.
  } finally {
    proxy.proc.kill("SIGKILL");
    rmSync(proxy.dataDir, { recursive: true, force: true });
    upstream.server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
