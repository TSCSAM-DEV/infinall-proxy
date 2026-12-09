// test/network.js — the connection layer on its own.
//
// The load test proves the proxy answers under stress, but its outer retry
// loop hides what happens inside one attempt: a dropped socket recovered there
// looks identical to one recovered by starting the whole request again. This
// file drives the connection layer directly, so the inner retry is measured
// instead of inferred.
//
// The failure under test is the dominant one on the live service: 26 rows of
// "upstream unreachable: fetch failed" in a single day, several accounts failing
// in the same instant because they share one connection pool to one origin.
// Node's fetch retries a GET after a dropped socket but not a POST, so the chat
// start — the one request that matters — failed outright.

import http from "node:http";

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` \u2014 ${extra}` : ""}`); }
};

const PORT = 9061;
const state = { drop: 0, dropped: 0, accepted: 0, bodyBytes: 0 };

const server = http.createServer((req, res) => {
  let bytes = 0;
  req.on("data", (c) => { bytes += c.length; });
  req.on("end", () => {
    if (req.url.includes("/auth/refresh")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: { accessToken: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString() } }));
    }
    if (req.url.includes("/chat/api/chat")) {
      if (state.drop > 0) {
        state.drop -= 1;
        state.dropped += 1;
        req.socket.destroy();
        return;
      }
      state.accepted += 1;
      state.bodyBytes = bytes;
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({ run_id: "run-1" }));
    }
    res.writeHead(404);
    res.end("{}");
  });
});

await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// The connection layer reads its endpoints from the environment at import time,
// so the mock must be in place before the module is loaded.
process.env.API_BASE = `http://127.0.0.1:${PORT}/api/v1`;
process.env.CHAT_BASE = `http://127.0.0.1:${PORT}/api/v1/chat`;
const up = await import("../src/upstream.js");

const account = {
  id: "acc-network",
  tokens: {
    access: "access-token",
    accessExp: Date.now() + 3600_000,
    cookies: "infinall_session=abc",
  },
};

function form(text = "hello") {
  const f = new FormData();
  f.append("message", text);
  f.append("history", JSON.stringify([{ role: "user", content: "x".repeat(4000) }]));
  return f;
}

try {
  // --- 1. one dropped connection is recovered inside the same call ---------
  state.drop = 1;
  state.dropped = 0;
  state.accepted = 0;
  const started = Date.now();
  let runId = "";
  let err = null;
  try {
    runId = await up.startRun(account, form());
  } catch (e) {
    err = e;
  }
  const ms = Date.now() - started;
  check("a dropped connection is retried inside the call",
    runId === "run-1" && !err, err ? err.message : String(runId));
  check("the retry opened a second connection",
    state.dropped === 1 && state.accepted === 1,
    `dropped ${state.dropped}, accepted ${state.accepted}`);
  // The inner retry waits 250ms before trying again. Anything close to the
  // outer retry's 1.5s backoff means the inner layer did not retry at all.
  check("the recovery is immediate, not the outer backoff",
    ms < 1200, `${ms}ms`);
  check("the retried request still carried its body",
    state.bodyBytes > 4000, `${state.bodyBytes} bytes`);

  // --- 2. a connection that never works still fails, and says why ---------
  state.drop = 99;
  state.dropped = 0;
  let failure = null;
  try {
    await up.startRun(account, form());
  } catch (e) {
    failure = e;
  }
  check("a permanently dead connection raises an error", Boolean(failure));
  check("the error is classified as a network fault",
    failure?.kind === "network", failure?.kind || "(none)");
  check("the error is retryable at the pool level",
    failure?.retryable === true, String(failure?.retryable));
  check("the error names the underlying cause",
    /socket|closed|unreachable|UND_ERR|ECONNRESET/i.test(String(failure?.message)),
    String(failure?.message || "").slice(0, 160));
  check("the retry is bounded, not endless",
    state.dropped <= 5, `${state.dropped} attempts`);

  // --- 3. a caller that walks away is not blamed on the account -----------
  state.drop = 99;
  state.dropped = 0;
  const ctl = new AbortController();
  ctl.abort();
  let aborted = null;
  try {
    await up.startRun(account, form(), { signal: ctl.signal });
  } catch (e) {
    aborted = e;
  }
  check("an aborted caller is reported as the caller leaving",
    aborted?.code === "client_gone", aborted?.code || aborted?.message || "(none)");
  check("an aborted caller is not counted as a network fault",
    aborted?.kind !== "network", aborted?.kind || "(none)");
  check("an aborted caller is not retried",
    state.dropped === 0, `${state.dropped} attempts`);
} finally {
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
