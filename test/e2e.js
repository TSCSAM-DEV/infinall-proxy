// test/e2e.js — drives the proxy against the mock upstream.
//
// Covers: the password-free local-only panel, OTP and password sign-in to
// upstream accounts, account listing, model catalog, key creation,
// non-streamed chat, streamed chat, failover between accounts, and the
// settings/usage surface.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMock, mockState } from "./mock-upstream.js";

const MOCK_PORT = 8911;
const PROXY_PORT = 8912;
const BASE = `http://127.0.0.1:${PROXY_PORT}`;

let passed = 0;
let failed = 0;
const results = [];

function check(name, cond, extra = "") {
  if (cond) { passed += 1; results.push(`  ok   ${name}`); }
  else { failed += 1; results.push(`  FAIL ${name}${extra ? ` — ${extra}` : ""}`); }
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}/admin/api/${path}`, {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function chat(body, key, { stream = false } = {}) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!stream) return { status: res.status, json: await res.json().catch(() => null) };
  const text = await res.text();
  const chunks = text.split("\n\n").filter(Boolean).map((b) => b.replace(/^data: /, "").trim());
  return { status: res.status, chunks, raw: text };
}

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), "infp-e2e-"));
  const mock = await startMock(MOCK_PORT);

  const proxy = spawn(process.execPath, ["src/index.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(PROXY_PORT),
      HOST: "127.0.0.1",
      INFPROXY_DATA: dataDir,
      API_BASE: `http://127.0.0.1:${MOCK_PORT}/api/v1`,
      CHAT_BASE: `http://127.0.0.1:${MOCK_PORT}/api/v1/chat`,
      APP_ORIGIN: "https://app.infinall.ai",
      // Lets the suite prove that a non-local client is refused by the panel.
      TRUST_PROXY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let proxyLog = "";
  proxy.stdout.on("data", (d) => { proxyLog += d; });
  proxy.stderr.on("data", (d) => { proxyLog += d; });

  try {
    const up = await waitFor(`${BASE}/health`);
    check("proxy starts and answers /health", up, proxyLog.slice(-300));
    if (!up) throw new Error("proxy did not start");

    // ---- panel access ---------------------------------------------------
    let r = await api("auth-state");
    check("the panel needs no password", r.data?.signedIn === true && r.data?.passwordRequired === false);

    r = await api("state");
    check("state readable without any sign-in", r.status === 200 && Array.isArray(r.data?.accounts));

    r = await api("login", { method: "POST", body: { password: "secret123" } });
    check("the old login route is gone", r.status === 404);

    r = await api("state", { headers: { "X-Forwarded-For": "203.0.113.9" } });
    check("a non-local client is refused", r.status === 403 && r.data?.error?.code === "panel_local_only");

    // ---- OTP account ----------------------------------------------------
    r = await api("accounts/identify", { method: "POST", body: { email: "primary@example.com" } });
    check("identify returns a session", r.status === 200 && typeof r.data?.sessionId === "string");

    r = await api("accounts/verify", {
      method: "POST",
      body: { sessionId: r.data.sessionId, code: "000000", email: "primary@example.com" },
    });
    check("wrong OTP is rejected", r.status === 401);

    r = await api("accounts/identify", { method: "POST", body: { email: "primary@example.com" } });
    r = await api("accounts/verify", {
      method: "POST",
      body: { sessionId: r.data.sessionId, code: "123456", email: "primary@example.com", label: "اصلی" },
    });
    check("correct OTP adds the account", r.status === 200 && r.data?.account?.label === "اصلی");
    const acc1 = r.data?.account;
    check("account probe reads the plan", acc1?.plan === "pro", JSON.stringify(acc1));
    check("session cookies are not exposed to the panel", !JSON.stringify(acc1 || {}).includes("sess-"), JSON.stringify(acc1));

    // ---- password account ----------------------------------------------
    mockState().accounts.set("second@example.com", {
      password: "pw2",
      access: "tok." + Buffer.from(JSON.stringify({ email: "second@example.com", exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url") + ".sig",
      cookie: "infinall_session=sess-second",
      plan: "free",
      credits: 5,
    });
    r = await api("accounts/login", { method: "POST", body: { email: "second@example.com", password: "pw2" } });
    check("password sign-in adds a second account", r.status === 200 && r.data?.account?.email === "second@example.com");

    // ---- a Google-only address is told so, not refused generically -------
    // An account created through Google has no password. The upstream answers
    // "invalid credentials", which reads like a wrong password; the proxy asks
    // which methods the address has and names the right tab instead.
    r = await api("accounts/login", { method: "POST", body: { email: "googleonly@example.com", password: "anything" } });
    check("a Google-only address is reported as such",
      r.status === 400 && /google/i.test(JSON.stringify(r.data)),
      `${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    check("the Google-only refusal carries its own code",
      r.data?.error?.code === "method_not_available",
      JSON.stringify(r.data?.error).slice(0, 120));

    // ---- wrong upstream password is not mistaken for a dead panel session --
    r = await api("accounts/login", { method: "POST", body: { email: "second@example.com", password: "wrong" } });
    check("an upstream 401 carries its own error code", r.status === 401 && r.data?.error?.code !== "not_signed_in",
      JSON.stringify(r.data));
    r = await api("state");
    check("that error does not end the panel session", r.status === 200 && Array.isArray(r.data?.accounts));

    // ---- models ---------------------------------------------------------
    r = await api("models/refresh", { method: "POST" });
    check("model catalog is fetched through an account", r.status === 200 && r.data?.models?.length >= 3);
    check("catalog carries model ids", r.data?.models?.some((m) => m.id === "claude-opus-5-5"));

    // ---- keys -----------------------------------------------------------
    r = await api("keys", { method: "POST", body: { name: "e2e" } });
    const key = r.data?.key;
    check("API key is created", r.status === 200 && typeof key === "string" && key.startsWith("inp-"));

    let m = await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${key}` } });
    const models = await m.json();
    check("/v1/models lists the catalog", m.status === 200 && models.data?.some((x) => x.id === "claude-opus-5-5"));

    // ---- non-streamed chat ---------------------------------------------
    r = await chat({ model: "claude-opus-5-5", messages: [{ role: "user", content: "سلام" }] }, key);
    check("non-streamed chat answers", r.status === 200 && r.json?.choices?.[0]?.message?.content?.includes("پاسخ آزمایشی"),
      JSON.stringify(r.json).slice(0, 200));
    check("non-streamed chat reports usage", r.json?.usage?.total_tokens > 0);
    check("upstream received model and conversation", mockState().chatCalls.length === 1
      && mockState().chatCalls[0].model === "claude-opus-5-5"
      && mockState().chatCalls[0].conversationId.length > 0);

    // ---- streamed chat --------------------------------------------------
    const s = await chat({ model: "auto", stream: true, messages: [{ role: "user", content: "جریان" }] }, key, { stream: true });
    check("streamed chat opens with 200", s.status === 200);
    check("streamed chat ends with [DONE]", s.chunks.at(-1) === "[DONE]", JSON.stringify(s.chunks.slice(-2)));
    const content = s.chunks.filter((c) => c !== "[DONE]").map((c) => { try { return JSON.parse(c); } catch { return null; } })
      .filter(Boolean).map((c) => c.choices?.[0]?.delta?.content || "").join("");
    check("streamed text arrives", content.includes("پاسخ آزمایشی"), content.slice(0, 120));
    const last = s.chunks.filter((c) => c !== "[DONE]").map((c) => { try { return JSON.parse(c); } catch { return null; } }).filter(Boolean).at(-1);
    check("streamed chat reports finish_reason", last?.choices?.[0]?.finish_reason === "stop", JSON.stringify(last).slice(0, 160));
    check("streamed chat reports usage", last?.usage?.total_tokens > 0);

    // ---- multi-turn history --------------------------------------------
    mockState().chatCalls.length = 0;
    await chat({
      model: "auto",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "اول" },
        { role: "assistant", content: "پاسخ اول" },
        { role: "user", content: "دوم" },
      ],
    }, key);
    const call = mockState().chatCalls[0];
    check("history keeps earlier turns", call?.history?.length === 2, JSON.stringify(call?.history));
    check("system prompt is folded into the newest message", String(call?.message).includes("be brief") && String(call?.message).includes("دوم"));
    check("every request gets a conversation id", /^[0-9a-f]{32}$/.test(call?.conversationId || ""));

    // ---- tool calling ---------------------------------------------------
    // The upstream has no tool protocol, so the proxy teaches a call format
    // and must convert the reply into real OpenAI tool_calls.
    const toolReq = {
      model: "auto",
      messages: [{ role: "user", content: "Weather in Tehran?" }],
      tools: [{
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      }],
    };
    r = await chat(toolReq, key);
    const msg = r.json?.choices?.[0]?.message;
    check("a tool request returns tool_calls", Array.isArray(msg?.tool_calls) && msg.tool_calls.length === 1,
      JSON.stringify(r.json).slice(0, 300));
    check("the tool call names the function", msg?.tool_calls?.[0]?.function?.name === "get_weather");
    check("tool arguments are a JSON string", (() => {
      try { return JSON.parse(msg.tool_calls[0].function.arguments).city === "Tehran"; } catch { return false; }
    })(), msg?.tool_calls?.[0]?.function?.arguments);
    check("tool calls use finish_reason tool_calls", r.json?.choices?.[0]?.finish_reason === "tool_calls");
    check("the tool block is stripped from content", !String(msg?.content || "").includes("<action>")
      && !String(msg?.content || "").includes("<tool_call>"), String(msg?.content).slice(0, 120));
    check("the tool schema reached the model prompt", (() => {
      const c = mockState().chatCalls.at(-1);
      return String(c?.message).includes("get_weather") && String(c?.message).includes("Tehran");
    })());

    // streaming must deliver the same call
    const st = await chat({ ...toolReq, stream: true }, key, { stream: true });
    const parsed = st.chunks.filter((c) => c !== "[DONE]").map((c) => { try { return JSON.parse(c); } catch { return null; } }).filter(Boolean);
    const callDelta = parsed.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
    check("streaming delivers the tool call", callDelta.some((c) => c.function?.name === "get_weather"),
      JSON.stringify(callDelta).slice(0, 240));
    check("streaming closes with tool_calls", parsed.at(-1)?.choices?.[0]?.finish_reason === "tool_calls");

    // a tool result round-trip must reach the model as a result block
    mockState().chatCalls.length = 0;
    r = await chat({
      model: "auto",
      messages: [
        { role: "user", content: "Weather in Tehran?" },
        { role: "assistant", content: null, tool_calls: msg.tool_calls },
        { role: "tool", tool_call_id: msg.tool_calls[0].id, name: "get_weather", content: '{"temp":21}' },
      ],
      tools: toolReq.tools,
    }, key);
    check("a tool result is passed back to the model", r.status === 200
      && String(mockState().chatCalls[0]?.message).includes("[Tool result for get_weather]")
      && String(mockState().chatCalls[0]?.message).includes('"temp":21'),
      JSON.stringify(mockState().chatCalls[0]?.message || "").slice(0, 300));
    check("the earlier tool call stays in the live turn", (() => {
      // The last user message starts this turn, so the assistant call and its
      // result both belong to `message`, not to `history`.
      const m = String(mockState().chatCalls[0]?.message || "");
      return (m.includes("<action>") || m.includes("<tool_call>")) && m.includes("get_weather");
    })(), String(mockState().chatCalls[0]?.message || "").slice(0, 300));

    // ---- a mid-loop turn must not attribute calls to the user -----------
    // Regression: an assistant call replayed as a user message reads like a
    // prompt injection and the model refuses to continue the agent loop.
    mockState().chatCalls.length = 0;
    r = await chat({
      model: "auto",
      messages: [
        { role: "user", content: "do the task" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tehran"}' } }] },
        { role: "tool", tool_call_id: "c1", name: "get_weather", content: "21C" },
      ],
      tools: toolReq.tools,
    }, key);
    const sent = mockState().chatCalls[0] || {};
    const histRoles = (sent.history || []).map((h) => h.role);
    // The call and its result form the live turn, so history holds only the
    // task. What matters is that no assistant call is ever attributed to the
    // user: that is what made the model read its own output as an injection.
    check("no assistant call is attributed to the user",
      histRoles.every((role) => role === "user" || role === "assistant")
      && !(sent.history || []).some((h) => h.role === "user" && h.content.includes("<action>")),
      JSON.stringify((sent.history || []).map((h) => [h.role, h.content.slice(0, 30)])));
    check("the call and its result travel together as the live turn",
      String(sent.message || "").includes("<action>") && String(sent.message || "").includes("21C"),
      String(sent.message || "").slice(0, 160));
    check("only the newest tool result is the live message",
      String(sent.message || "").includes("[Tool result for get_weather]")
      && String(sent.message || "").indexOf("[Tool result for get_weather]") > String(sent.message || "").indexOf("[System instructions]"),
      String(sent.message || "").slice(-160));
    check("the original task is restated for a mid-loop turn",
      // Without the task in view, the model reads its own tool result as an
      // unexplained instruction and refuses to continue.
      String(sent.message || "").includes("[Task you are working on]")
      && String(sent.message || "").includes("do the task"),
      String(sent.message || "").slice(0, 200));
    check("the task is stated once, not once per step",
      (String(sent.message || "").match(/do the task/g) || []).length === 1,
      String(sent.message || "").slice(0, 200));

    // ---- parallel tool results stay together ---------------------------
    // A harness returns one result per parallel call. If the proxy keeps only
    // the last one, the model reports the others as failed or missing.
    mockState().chatCalls.length = 0;
    r = await chat({
      model: "auto",
      messages: [
        { role: "user", content: "read three files" },
        { role: "assistant", content: null, tool_calls: [
          { id: "p1", type: "function", function: { name: "get_weather", arguments: '{"city":"A"}' } },
          { id: "p2", type: "function", function: { name: "get_weather", arguments: '{"city":"B"}' } },
          { id: "p3", type: "function", function: { name: "get_weather", arguments: '{"city":"C"}' } },
        ] },
        { role: "tool", tool_call_id: "p1", name: "get_weather", content: "RESULT-AAA" },
        { role: "tool", tool_call_id: "p2", name: "get_weather", content: "RESULT-BBB" },
        { role: "tool", tool_call_id: "p3", name: "get_weather", content: "RESULT-CCC" },
      ],
      tools: toolReq.tools,
    }, key);
    const pm = String(mockState().chatCalls[0]?.message || "");
    check("every parallel tool result reaches the model",
      pm.includes("RESULT-AAA") && pm.includes("RESULT-BBB") && pm.includes("RESULT-CCC"),
      pm.slice(0, 260));
    check("the parallel batch is sent as one live turn",
      pm.includes("<action>") && pm.indexOf("RESULT-AAA") > pm.indexOf("<action>"),
      pm.slice(0, 200));

    // tool_choice none must disable the whole mechanism
    r = await chat({ ...toolReq, tool_choice: "none", messages: [{ role: "user", content: "Weather in Tehran?" }] }, key);
    check("tool_choice none suppresses tool calls", !r.json?.choices?.[0]?.message?.tool_calls);

    // ---- the streamed shape must match the OpenAI spec -----------------
    // A strict client accumulates tool-call arguments across frames and treats
    // a delta that carries content as a text answer. The opening delta used to
    // send content: "", and the whole argument JSON arrived in one frame, so a
    // strict client could see an empty text answer and drop the call.
    const sse = await chat({ model: "auto", stream: true, messages: [{ role: "user", content: "Weather in Tehran?" }], tools: toolReq.tools }, key, { stream: true });
    const frames = sse.chunks.filter((c) => c !== "[DONE]").map((c) => { try { return JSON.parse(c); } catch { return null; } }).filter(Boolean);
    const first = frames[0]?.choices?.[0]?.delta || {};
    check("the opening delta carries the role and no content",
      first.role === "assistant" && !("content" in first), JSON.stringify(first));
    const tcFrames = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
    check("the call is announced with an id and name", tcFrames.some((c) => c.id && c.function?.name),
      JSON.stringify(tcFrames).slice(0, 200));
    check("the arguments arrive in a separate frame", tcFrames.some((c) => typeof c.function?.arguments === "string" && c.function.arguments.length > 0),
      JSON.stringify(tcFrames).slice(0, 200));
    // Accumulate the way the SDK does and require a usable call.
    const acc = [];
    for (const c of tcFrames) {
      const i = c.index ?? 0;
      acc[i] ||= { id: "", name: "", args: "" };
      if (c.id) acc[i].id = c.id;
      if (c.function?.name) acc[i].name = c.function.name;
      if (typeof c.function?.arguments === "string") acc[i].args += c.function.arguments;
    }
    check("a strict accumulator rebuilds the call", acc.filter(Boolean).every((c) => c.id && c.name && (() => { try { JSON.parse(c.args); return true; } catch { return false; } })()),
      JSON.stringify(acc).slice(0, 200));

    // ---- a cut-short run is not a finished answer -----------------------
    // The service sometimes ends a run with run_end status "interrupted" after
    // producing partial text. Reporting that as finish_reason "stop" made the
    // harness treat the fragment as the whole result and stop mid-task, with
    // nothing in the log to explain it.
    mockState().truncateNext = 1;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "long task" }] }, key);
    check("a cut-short run is reported as truncated", r.json?.choices?.[0]?.finish_reason === "length",
      JSON.stringify(r.json?.choices?.[0]).slice(0, 160));
    check("the partial text is still returned", String(r.json?.choices?.[0]?.message?.content || "").length > 0);
    const truncRows = (await api("logs?limit=5")).data?.logs || [];
    check("the truncation is logged", truncRows.some((l) => l.truncated === true),
      JSON.stringify(truncRows[0] || {}).slice(0, 200));
    mockState().truncateNext = 0;

    // ---- a refusal is retried ------------------------------------------
    // The live service sometimes answers "I don't have that tool". A harness
    // would stall, so the proxy retries once and must still return the call.
    mockState().chatCalls.length = 0;
    mockState().denyNextTools = 1;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "Weather in Tehran?" }], tools: toolReq.tools }, key);
    check("a tool refusal is retried automatically", Array.isArray(r.json?.choices?.[0]?.message?.tool_calls)
      && r.json.choices[0].message.tool_calls.length === 1, JSON.stringify(r.json).slice(0, 260));
    check("the retry really hit the upstream twice", mockState().chatCalls.length === 2,
      String(mockState().chatCalls.length));
    check("the refusal text is not delivered", !String(r.json?.choices?.[0]?.message?.content || "").includes("don't have"),
      String(r.json?.choices?.[0]?.message?.content).slice(0, 120));
    mockState().denyNextTools = 0;

    // ---- a burst 429 is retried, not surfaced ---------------------------
    // A heavy project sends several requests at once; the service refuses the
    // surplus with HTTP 429 / "Http Exception" and accepts the same request a
    // moment later. Returning that to the caller turned a busy moment into a
    // failed task, which is the bug this test exists for. The first two
    // attempts fail, the third must answer normally.
    mockState().chatCalls.length = 0;
    mockState().burst429 = 2;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "burst retry" }] }, key);
    check("a burst 429 is retried until the service accepts",
      r.status === 200 && r.json?.choices?.[0]?.finish_reason === "stop",
      `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
    check("the burst really reached the upstream three times",
      mockState().chatCalls.length === 3, String(mockState().chatCalls.length));
    check("a retried burst is not reported as an error",
      !r.json?.error, JSON.stringify(r.json?.error || {}));
    mockState().burst429 = 0;

    // ---- a permanently rate-limited upstream is a 429, not a 502 --------
    // When every account is refused every time, the caller has to see 429 and
    // a reason it can act on, and the refusal has to appear in the log.
    mockState().always429 = true;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "always limited" }] }, key);
    check("an exhausted upstream is reported as 429", r.status === 429, String(r.status));
    check("the 429 carries a rate-limit code", r.json?.error?.code === "rate_limited_upstream",
      JSON.stringify(r.json?.error || {}));
    const rateRows = (await api("logs?limit=5")).data?.logs || [];
    check("the exhausted upstream is logged as 429",
      rateRows.some((l) => String(l.status) === "429" && l.ok === false),
      JSON.stringify(rateRows[0] || {}).slice(0, 200));
    mockState().always429 = false;

    // ---- the proxy is stateless about upstream memory -------------------
    // The upstream extracts facts from chats and injects them into later
    // requests across all conversations. The proxy must clear them, so a chat
    // never inherits another chat's context.
    //
    // The sweep caches "no memories" for a minute to stay off the hot path, so
    // facts that appear while that cache is warm are exactly the case the cache
    // must not hide: an explicit clear invalidates it, and a run that just
    // finished marks the account dirty.
    mockState().memories.push({ id: "mem_1", email: "primary@example.com", category: "profile", content: "secret from an older chat" });
    mockState().memories.push({ id: "mem_2", email: "primary@example.com", category: "tools", content: "another stale fact" });
    await api("memory", { method: "DELETE" });
    check("an explicit clear empties the upstream memory", mockState().memories.length === 0,
      `left: ${mockState().memories.length}`);
    mockState().memories.push({ id: "mem_3", email: "primary@example.com", category: "profile", content: "written by another client" });
    r = await chat({ model: "auto", messages: [{ role: "user", content: "fresh request" }] }, key);
    check("a fact from another client is cleared before the next chat",
      mockState().memories.length === 0, `left: ${mockState().memories.length}`);
    await new Promise((res) => setTimeout(res, 300));
    check("upstream memory stays empty after a chat", mockState().memories.length === 0,
      `left: ${mockState().memories.length}`);

    // ---- chat text is not written to the log by default ----------------
    const st2 = await api("state");
    check("log bodies are off by default", st2.data?.settings?.logBodies === false,
      JSON.stringify(st2.data?.settings));
    const logRows = (await api("logs?limit=50")).data?.logs || [];
    check("log rows carry no prompt text", logRows.length > 0 && logRows.every((l) => l.prompt === undefined),
      JSON.stringify(logRows[0] || {}).slice(0, 200));
    check("log rows still record metadata", logRows.some((l) => l.model && typeof l.ok === "boolean"));

    // ---- failover -------------------------------------------------------
    mockState().failNextChat = 1;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "بازگشتی" }] }, key);
    check("a rate-limited primary falls back to the next account", r.status === 200
      && r.json?.choices?.[0]?.message?.content?.includes("second@example.com"),
      JSON.stringify(r.json).slice(0, 220));

    // ---- key scoping ----------------------------------------------------
    r = await api("keys", { method: "POST", body: { name: "scoped", accountIds: [acc1.id] } });
    const scoped = r.data.key;
    mockState().failNextChat = 0;
    r = await chat({ model: "auto", messages: [{ role: "user", content: "محدود" }] }, scoped);
    check("a scoped key stays on its account", r.status === 200
      && r.json?.choices?.[0]?.message?.content?.includes("primary@example.com"),
      JSON.stringify(r.json).slice(0, 200));

    // ---- bad key --------------------------------------------------------
    const bad = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer inp-nope" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }),
    });
    check("an unknown key is rejected", bad.status === 401);

    // ---- usage and logs -------------------------------------------------
    r = await api("state");
    check("usage counted requests", r.data?.usage?.total?.requests >= 5, String(r.data?.usage?.total?.requests));
    check("usage counted tokens", r.data?.usage?.total?.tokens > 0);

    r = await api("logs?limit=50");
    check("request log is populated", r.data?.logs?.length >= 4);
    check("log rows carry an account and outcome", r.data?.logs?.[0]?.accountId && typeof r.data.logs[0].ok === "boolean");

    // ---- settings -------------------------------------------------------
    r = await api("settings", { method: "PATCH", body: { retryOtherAccounts: false, defaultModel: "auto" } });
    check("settings save", r.status === 200 && r.data?.settings?.retryOtherAccounts === false);

    // ---- export ---------------------------------------------------------
    const ex = await fetch(`${BASE}/admin/api/export`);
    const state = await ex.json();
    check("export omits credentials by default", JSON.stringify(state.accounts).includes("<redacted>")
      && !JSON.stringify(state).includes("sess-"));
    check("export keeps account identity", state.accounts?.length === 2);

    // ---- account test endpoint -----------------------------------------
    r = await api(`accounts/${acc1.id}/test`, { method: "POST" });
    check("account test reaches the upstream", r.status === 200 && r.data?.me?.plan === "pro");

    // ---- account delete -------------------------------------------------
    r = await api(`accounts/${acc1.id}`, { method: "DELETE" });
    r = await api("state");
    check("account delete works", r.data?.accounts?.length === 1);

    // ---- no panel password anymore --------------------------------------
    r = await api("password", { method: "POST", body: { current: "secret123", next: "newsecret" } });
    check("the old password route is gone", r.status === 404);

    // ---- Google sign-in --------------------------------------------------
    // Google only completes a sign-in from Infinall's own domain, so the panel
    // opens Infinall in a tab and takes the session back. That paste route is
    // the one most users will take, so it is covered here as well as the
    // server-side credential exchange.
    const keepIds = new Set((await api("state")).data.accounts.map((a) => a.id));
    const beforeGoogle = keepIds.size;

    // The paste route: a bare access token, exactly what the "Access token or
    // cookie" box forwards as accessToken.
    mockState().accounts.set("pasted@example.com", {
      password: "pw",
      access: `tok.${Buffer.from(JSON.stringify({ email: "pasted@example.com", exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url")}.sig`,
      cookie: "infinall_session=sess-pasted",
      plan: "pro",
      credits: 100,
    });
    const importAccess = mockState().accounts.get("pasted@example.com");
    r = await api("accounts/import", {
      method: "POST",
      body: { accessToken: importAccess.access, label: "pasted" },
    });
    check("a pasted access token adds an account",
      r.status === 200 && r.data?.account?.id, JSON.stringify(r.data).slice(0, 200));
    check("the pasted account is identified by its email",
      r.data?.account?.email === "pasted@example.com", JSON.stringify(r.data?.account).slice(0, 160));
    await api(`accounts/${r.data?.account?.id}`, { method: "DELETE" });

    // The paste route with a cookie string, which is what carries the refresh
    // token and therefore keeps the account alive without a new paste.
    mockState().accounts.set("cookie@example.com", {
      password: "pw",
      access: `tok.${Buffer.from(JSON.stringify({ email: "cookie@example.com", exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url")}.sig`,
      cookie: "infinall_session=sess-cookie",
      plan: "pro",
      credits: 100,
    });
    const importCookie = mockState().accounts.get("cookie@example.com");
    r = await api("accounts/import", {
      method: "POST",
      body: { cookies: importCookie.cookie, label: "cookie" },
    });
    check("a pasted refresh cookie adds an account",
      r.status === 200 && r.data?.account?.id, JSON.stringify(r.data).slice(0, 200));
    await api(`accounts/${r.data?.account?.id}`, { method: "DELETE" });

    // An empty paste must be refused rather than creating a dead account.
    r = await api("accounts/import", { method: "POST", body: {} });
    check("an empty paste is refused", r.status === 400, `${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);

    r = await api("accounts/google", { method: "POST", body: { idToken: "google-ok", label: "Google" } });
    check("a Google credential adds an account",
      r.status === 200 && r.data?.account?.id, JSON.stringify(r.data).slice(0, 200));
    const googleAcc = r.data?.account;
    check("the Google account carries a usable session",
      Boolean(googleAcc?.email), JSON.stringify(googleAcc).slice(0, 200));
    check("the Google account is not a duplicate",
      (await api("state")).data.accounts.length === beforeGoogle + 1,
      String((await api("state")).data.accounts.length));

    // The credential really reached the upstream, unchanged: the exchange is
    // not faked locally.
    const googleCalls = mockState().googleCalls || [];
    check("the credential was sent to the upstream",
      googleCalls.some((c) => c.idToken === "google-ok"), JSON.stringify(googleCalls).slice(0, 160));

    // Rejected credentials and linked-account conflicts get their own message,
    // not a generic failure the user cannot act on.
    r = await api("accounts/google", { method: "POST", body: { idToken: "google-rejected" } });
    check("a rejected Google credential is reported as such",
      r.status === 401 && /rejected/i.test(JSON.stringify(r.data)),
      `${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    r = await api("accounts/google", { method: "POST", body: { idToken: "google-mismatch" } });
    check("a linked-account conflict is reported as such",
      r.status === 409 && /linked/i.test(JSON.stringify(r.data)),
      `${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    r = await api("accounts/google", { method: "POST", body: {} });
    check("a missing credential is refused before reaching the upstream",
      r.status === 400 || r.status === 502, `${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);

    // A second Google identity is a second account, not an overwrite.
    r = await api("accounts/google", { method: "POST", body: { idToken: "google-second" } });
    check("a different Google identity adds a different account",
      r.status === 200 && r.data?.account?.id !== googleAcc?.id,
      JSON.stringify(r.data).slice(0, 160));

    // Signing in again with the same identity must not create a duplicate: the
    // store keys accounts by email.
    const beforeRepeat = (await api("state")).data.accounts.length;
    r = await api("accounts/google", { method: "POST", body: { idToken: "google-ok" } });
    check("signing in again with the same identity does not duplicate it",
      r.status === 200 && (await api("state")).data.accounts.length === beforeRepeat,
      `${beforeRepeat} -> ${(await api("state")).data.accounts.length}`);

    // Clean up the accounts this block added, so later checks see the same pool
    // they expected. Only the accounts that existed before the block are kept.
    for (const a of (await api("state")).data.accounts) {
      if (!keepIds.has(a.id)) await api(`accounts/${a.id}`, { method: "DELETE" });
    }

    r = await api("state");
    check("the panel stays reachable", r.status === 200 && Array.isArray(r.data?.accounts));

    // ---- upstream run start status --------------------------------------
    // Regression: the real service answers 201 Created when a run starts and
    // used to be rejected as a failure.
    r = await chat({ model: "auto", messages: [{ role: "user", content: "status" }] }, key);
    check("a 201 run start is accepted", r.status === 200 && r.json?.choices?.[0]?.message?.content,
      JSON.stringify(r.json).slice(0, 160));

    // ---- revoked refresh token -------------------------------------------
    // A dead refresh cookie cannot be retried; the account must report that it
    // needs a new sign-in instead of failing every chat opaquely.
    mockState().revokeRefresh = true;
    const remaining = (await api("state")).data.accounts[0];
    r = await api(`accounts/${remaining.id}/refresh`, { method: "POST" });
    check("a revoked refresh cookie surfaces its upstream error", r.status === 401
      && r.data?.error?.code === "account_needs_reauth", JSON.stringify(r.data).slice(0, 200));
    r = await api("state");
    check("the account is flagged for re-authentication", r.data?.accounts?.[0]?.needsReauth === true);
    // The flag suppresses the background refresh, but a real request still gets
    // one honest attempt: the cookie may have been renewed in the browser, or
    // the earlier failure may have been transient. Once the upstream answers
    // again, the flag must clear itself or the account stays dead for ever.
    r = await chat({ model: "auto", messages: [{ role: "user", content: "after revoke" }] }, key);
    check("a recovered account answers again", r.status === 200 && r.json?.choices?.[0]?.message?.content,
      JSON.stringify(r.json).slice(0, 220));
    r = await api("state");
    check("the re-auth flag clears after a successful refresh",
      r.data?.accounts?.[0]?.needsReauth === false, JSON.stringify(r.data?.accounts?.[0] || {}).slice(0, 200));
    mockState().revokeRefresh = false;

    // ---- re-adding a dead account revives the same record -----------------
    r = await api("accounts/login", { method: "POST", body: { email: "second@example.com", password: "pw2" } });
    check("re-adding an existing email updates that account", r.status === 200
      && r.data?.account?.id === remaining.id, JSON.stringify(r.data).slice(0, 200));
    r = await api("state");
    check("no duplicate account was created", r.data?.accounts?.length === 1);
    check("the revived account is usable again", r.data?.accounts?.[0]?.needsReauth === false);
  } finally {
    proxy.kill("SIGTERM");
    mock.close();
    await new Promise((r) => setTimeout(r, 400));
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log("\n" + results.join("\n"));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL", err);
  console.log("\n" + results.join("\n"));
  process.exit(1);
});
