// test/mock-upstream.js — a stand-in for api.infinall.ai used by the tests.
//
// It mimics the observable behaviour of the real service: cookie-based login,
// refresh that rotates the access token, a model catalog, and a run-based chat
// whose output arrives over an SSE event log.

import http from "node:http";

const PORT = Number(process.env.MOCK_PORT) || 8901;

const state = {
  accounts: new Map(), // email -> { password, access, cookie, plan, credits }
  runs: new Map(),
  chatCalls: [],
  failNextChat: 0,
  burst429: 0,
  always429: false,
  revokeRefresh: false,
  truncateNext: 0,
  denyNextTools: 0,
  memories: [],
};

let seq = 0;
const token = (email) => `tok.${Buffer.from(JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url")}.sig`;

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function ensureAccount(email, password = "pw") {
  if (!state.accounts.has(email)) {
    const cookie = `infinall_session=sess-${++seq}`;
    state.accounts.set(email, {
      password, access: token(email), cookie, plan: "pro", credits: 3210,
    });
  }
  return state.accounts.get(email);
}

function bearer(req) {
  const h = String(req.headers.authorization || "");
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7) : "";
}

function accountFromToken(tok) {
  try {
    const [, payload] = tok.split(".");
    const { email } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return { email, rec: state.accounts.get(email) };
  } catch {
    return { email: "", rec: null };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch {}

  // ---- auth ---------------------------------------------------------------
  // The real service reports which methods an address has. An account created
  // through Google has no password, and that is the case the proxy now names
  // instead of letting the upstream answer with a generic refusal.
  if (p === "/api/v1/auth/methods" && req.method === "POST") {
    const email = String(body.email || "");
    const googleOnly = /^googleonly@/.test(email);
    const methods = googleOnly ? ["otp", "google"] : ["otp", "password"];
    return json(res, 200, { success: true, data: { exists: true, methods } });
  }

  if (p === "/api/v1/auth/identify" && req.method === "POST") {
    if (!body.email) return json(res, 400, { message: "email required" });
    return json(res, 200, {
      success: true,
      data: { sessionId: "sess-" + (++seq), channel: "email", maskedTarget: body.email.replace(/^(.{2}).*(@.*)$/, "$1***$2") },
    });
  }

  if (p === "/api/v1/auth/verify" && req.method === "POST") {
    if (String(body.code) !== "123456") {
      return json(res, 401, { message: "Invalid code", errorCode: "OTP_INVALID" });
    }
    // Mirror the real service: an OTP sign-in is only for an existing account.
    const email = "primary@example.com";
    const rec = ensureAccount(email);
    res.setHeader("Set-Cookie", `${rec.cookie}; Path=/; HttpOnly; SameSite=Lax`);
    return json(res, 200, { success: true, data: { accessToken: rec.access, userId: "u-" + email } });
  }

  if (p === "/api/v1/auth/login" && req.method === "POST") {
    const rec = state.accounts.get(body.email);
    if (!rec || rec.password !== body.password) {
      return json(res, 401, { message: "Invalid credentials", errorCode: "INVALID_CREDENTIALS" });
    }
    res.setHeader("Set-Cookie", `${rec.cookie}; Path=/; HttpOnly; SameSite=Lax`);
    return json(res, 200, { success: true, data: { accessToken: rec.access, userId: "u-" + body.email } });
  }

  // Google sign-in. The real service takes a Google ID token and answers with
  // its own session plus the refresh cookie, exactly like the password route.
  // The mock accepts a fixed credential so the whole path can be exercised
  // without Google; the error codes are the ones the live service returns.
  if (p === "/api/v1/auth/google" && req.method === "POST") {
    state.googleCalls = state.googleCalls || [];
    state.googleCalls.push({ idToken: String(body.idToken || "") });
    if (!body.idToken || typeof body.idToken !== "string") {
      return json(res, 400, {
        message: ["Google ID token is required", "idToken must be a string"],
        errorCode: "HTTP_400",
      });
    }
    if (body.idToken === "google-rejected") {
      return json(res, 401, { message: "Invalid Google credential", errorCode: "GOOGLE_TOKEN_INVALID" });
    }
    if (body.idToken === "google-mismatch") {
      return json(res, 409, { message: "A different account is linked to this email", errorCode: "GOOGLE_ACCOUNT_MISMATCH" });
    }
    const email = body.idToken === "google-second" ? "second@example.com" : "google@example.com";
    const rec = ensureAccount(email);
    res.setHeader("Set-Cookie", `${rec.cookie}; Path=/; HttpOnly; SameSite=Lax`);
    return json(res, 200, { success: true, data: { accessToken: rec.access, userId: "u-" + email } });
  }

  if (p === "/api/v1/auth/refresh" && req.method === "POST") {
    if (state.revokeRefresh) {
      return json(res, 401, { message: "Refresh token has been revoked", errorCode: "REFRESH_TOKEN_REVOKED" });
    }
    const cookie = String(req.headers.cookie || "");
    const hit = [...state.accounts.entries()].find(([, a]) => cookie.includes(a.cookie.split("=")[1]));
    if (!hit) return json(res, 401, { message: "Refresh token cookie is missing", errorCode: "REFRESH_TOKEN_MISSING" });
    const [email, rec] = hit;
    rec.access = token(email); // rotate
    res.setHeader("Set-Cookie", `${rec.cookie}; Path=/; HttpOnly; SameSite=Lax`);
    return json(res, 200, { success: true, data: { accessToken: rec.access } });
  }

  // ---- account reads ------------------------------------------------------
  const authed = () => {
    const tok = bearer(req);
    const { email, rec } = accountFromToken(tok);
    if (!rec || rec.access !== tok) return null;
    return { email, rec };
  };

  if (p === "/api/v1/users/me") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token", errorCode: "TOKEN_MISSING" });
    return json(res, 200, { success: true, data: { id: "u-" + a.email, email: a.email, plan: a.rec.plan } });
  }

  if (p === "/api/v1/credits/balance") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token", errorCode: "TOKEN_MISSING" });
    return json(res, 200, { success: true, data: { credits: a.rec.credits } });
  }

  if (p === "/api/v1/workspaces") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token" });
    return json(res, 200, { success: true, data: [{ id: "ws-1", name: "Default", is_default: true }] });
  }

  // ---- upstream memory ----------------------------------------------------
  // Mirrors the real service: facts extracted from chats are injected into
  // later requests, and are listable and deletable per account.
  if (p === "/api/v1/chat/api/memory" && req.method === "GET") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token" });
    return json(res, 200, { memories: state.memories.filter((m) => m.email === a.email) });
  }

  if (p.startsWith("/api/v1/chat/api/memory/") && req.method === "DELETE") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token" });
    const id = p.split("/").pop();
    state.memories = state.memories.filter((m) => !(m.email === a.email && m.id === id));
    return json(res, 200, { ok: true });
  }

  if (p === "/api/v1/chat/api/models") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token", errorCode: "TOKEN_MISSING" });
    return json(res, 200, {
      models: [
        { id: "auto", name: "Auto", context_window: 200000, reasoning: true },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", context_window: 200000, reasoning: true, vision: true },
        { id: "gpt-6.2-sol", name: "GPT 6.2 Sol", context_window: 200000, reasoning: true },
        { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", context_window: 1000000, reasoning: false, vision: true },
      ],
      access: { plan: a.rec.plan, video: true },
      council: { min_members: 2, max_members: 4 },
    });
  }

  // ---- chat ---------------------------------------------------------------
  if (p === "/api/v1/chat/api/chat" && req.method === "POST") {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token", errorCode: "TOKEN_MISSING" });

    if (state.failNextChat > 0) {
      state.failNextChat -= 1;
      return json(res, 429, { message: "Too many requests", errorCode: "RATE_LIMITED" });
    }

    // The live service answers a burst with exactly this body: an ordinary HTTP
    // 429 whose code is HTTP_429 and whose message is "Http Exception". It is
    // temporary — the same request a second later succeeds — so the proxy is
    // expected to retry rather than surface it.
    //
    // The attempt is recorded before the refusal so a test can prove the retry
    // really reached the upstream more than once.
    state.chatCalls.push({ email: a.email, refused: true });
    if (state.burst429 > 0) {
      state.burst429 -= 1;
      return json(res, 429, { message: "Http Exception", code: "HTTP_429" });
    }

    // A permanently rate-limited upstream: every attempt is refused, which must
    // reach the caller as a 429 with a clear reason rather than a 502.
    if (state.always429) {
      return json(res, 429, { message: "Http Exception", code: "HTTP_429" });
    }
    state.chatCalls.pop();

    // multipart form
    const ct = String(req.headers["content-type"] || "");
    const fd = ct.includes("multipart/form-data") ? await new Response(raw, { headers: { "content-type": ct } }).formData() : null;
    const message = fd ? String(fd.get("message") || "") : String(body.message || "");
    const model = fd ? String(fd.get("model") || "auto") : String(body.model || "auto");
    const conversationId = fd ? String(fd.get("conversation_id") || "") : "conv";
    const history = fd ? JSON.parse(String(fd.get("history") || "[]")) : [];

    if (!message) return json(res, 400, { message: "message required" });
    state.chatCalls.push({ email: a.email, message, model, conversationId, history });

    // A tool-aware reply: the proxy teaches the format in the prompt, so the
    // mock answers in that format when the prompt lists a tool.
    // `denyNextTools` simulates the live service drifting into a refusal; the
    // proxy is expected to notice and retry, so the next call succeeds.
    let deny = false;
    if (state.denyNextTools > 0) {
      state.denyNextTools -= 1;
      deny = true;
    }
    const askedTool = /<action>/.test(message) && /get_weather/.test(message);
    const toolReply = deny
      ? "I don't have a get_weather tool available to me."
      : askedTool
        ? 'Sure, checking.\n<action>{"tool":"get_weather","input":{"city":"Tehran"}}</action>'
        : "";

    const runId = "run-" + (++seq);
    const delta = toolReply || `پاسخ آزمایشی از ${a.email} درباره «${message.slice(0, 40)}»`;
    // `truncateNext` simulates the service cutting a run short: it sends a
    // run_end with a status other than done/completed, which the proxy must
    // report as a truncated answer rather than a finished one.
    const endStatus = state.truncateNext > 0 ? "interrupted" : "completed";
    if (state.truncateNext > 0) state.truncateNext -= 1;
    const events = [
      { type: "model", model },
      { type: "thinking", text: "بررسی درخواست…" },
      ...chunkString(delta),
      { type: "credits", used: 7 },
      { type: "run_end", status: endStatus },
    ];
    state.runs.set(runId, { email: a.email, events, cursor: 0, done: false });
    // The real service answers 201 Created here; the proxy must accept it.
    return json(res, 201, { run_id: runId });
  }

  if (p.startsWith("/api/v1/chat/api/runs/") && p.endsWith("/events")) {
    const a = authed();
    if (!a) return json(res, 401, { message: "Invalid access token", errorCode: "TOKEN_MISSING" });
    const runId = p.split("/events")[0].split("/").pop();
    const run = state.runs.get(runId);
    if (!run || run.email !== a.email) return json(res, 404, { message: "run not found" });

    const after = Number(url.searchParams.get("after") || 0);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    let id = after;
    for (const ev of run.events.slice(after)) {
      id += 1;
      const payload = typeof ev === "string" ? ev : JSON.stringify(ev);
      res.write(`id: ${id}\ndata: ${payload}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    return res.end();
  }

  if (p === "/api/v1/chat/api/runs") {
    return json(res, 200, { runs: [] });
  }

  json(res, 404, { message: "not found", path: p });
});

function chunkString(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 7) out.push(text.slice(i, i + 7));
  return out;
}

export function startMock(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

export function mockState() {
  return state;
}

if (process.argv[1] && process.argv[1].endsWith("mock-upstream.js")) {
  startMock().then(() => console.log(`mock upstream on http://127.0.0.1:${PORT}`));
}
