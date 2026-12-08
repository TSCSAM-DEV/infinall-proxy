// test/artifact.js — audit a built Windows bundle end to end.
//
//   node test/artifact.js dist/windows/infinall-proxy_2.0.7_windows.zip
//   node test/artifact.js dist/windows/infinall-proxy
//
// The Windows complaint was "the task is declared complete before the real
// result arrives", which is what a client shows when a turn ends with no
// assistant reply and no finish_reason. This script unpacks the shipped bundle
// (never the source tree) and drives a real upstream conversation through it:
// plain replies, tool calls, streamed and not streamed. A reply that ends
// without finish_reason fails here, exactly as it fails on the user's machine.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-upstream.js";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MOCK_PORT = 8921;
const PROXY_PORT = 8922;

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` \u2014 ${extra}` : ""}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

// A strict SSE consumer. It reproduces the client behaviour that turned a
// broken stream into "task completed": a reply without finish_reason counts as
// a finished turn with no content.
function accumulate(text) {
  const events = [];
  for (const frame of String(text).split("\n\n")) {
    const data = frame.split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try { events.push(JSON.parse(data)); } catch {}
  }
  let content = "";
  const calls = [];
  const open = new Map();
  let finish = null;
  for (const ev of events) {
    const ch = ev.choices?.[0];
    if (!ch) continue;
    if (ch.delta?.content) content += ch.delta.content;
    for (const tc of ch.delta?.tool_calls || []) {
      const idx = tc.index ?? 0;
      if (!open.has(idx)) open.set(idx, { id: "", name: "", args: "" });
      const cur = open.get(idx);
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  for (const [, v] of open) calls.push(v);
  return { events, content, calls, finish };
}

// unpack returns a runnable application folder for the given artifact. A zip is
// extracted into a fresh temporary folder so the test can never pass against a
// stale directory that happens to sit next to it.
function unpack(artifact) {
  const dir = mkdtempSync(join(tmpdir(), "infproxy-artifact-"));
  if (extname(artifact).toLowerCase() === ".zip") {
    execFileSync("unzip", ["-q", artifact, "-d", dir]);
    const roots = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (roots.length !== 1) throw new Error(`expected one folder in the zip, found ${roots.length}`);
    return { dir, root: join(dir, roots[0].name) };
  }
  return { dir, root: artifact };
}

async function main() {
  const artifact = process.argv[2];
  if (!artifact) {
    console.error("usage: node test/artifact.js <zip-or-folder>");
    process.exit(2);
  }

  const app = unpack(artifact);
  console.log(`auditing ${basename(artifact)}`);

  const pkg = JSON.parse(
    execFileSync(process.execPath, ["-e", `console.log(JSON.stringify(require(${JSON.stringify(join(app.root, "package.json"))})))`], { encoding: "utf8" }),
  );
  const repoPkg = JSON.parse(
    execFileSync(process.execPath, ["-e", `console.log(JSON.stringify(require(${JSON.stringify(join(REPO, "package.json"))})))`], { encoding: "utf8" }),
  );

  check("the artifact carries a version", Boolean(pkg.version), String(pkg.version));
  check("the artifact version matches this source tree", pkg.version === repoPkg.version,
    `${pkg.version} vs ${repoPkg.version}`);
  check("the startup guard is shipped", (() => {
    try { execFileSync(process.execPath, [join(app.root, "preflight.js"), "--selftest"], { encoding: "utf8" }); return true; } catch { return false; }
  })(), "preflight.js --selftest failed");

  const mock = await startMock(MOCK_PORT);
  const dataDir = mkdtempSync(join(tmpdir(), "infproxy-data-"));
  const proxy = spawn(process.execPath, [join(app.root, "src", "index.js")], {
    cwd: app.root,
    env: {
      ...process.env,
      PORT: String(PROXY_PORT),
      HOST: "127.0.0.1",
      INFPROXY_DATA: dataDir,
      API_BASE: `http://127.0.0.1:${MOCK_PORT}/api/v1`,
      CHAT_BASE: `http://127.0.0.1:${MOCK_PORT}/api/v1/chat`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proxy.stdout.on("data", (d) => { log += d; });
  proxy.stderr.on("data", (d) => { log += d; });

  const BASE = `http://127.0.0.1:${PROXY_PORT}`;

  try {
    const up = await waitFor(`${BASE}/health`);
    check("the artifact starts and answers /health", up, log.slice(-300));
    if (!up) return;

    const health = await (await fetch(`${BASE}/health`)).json();
    check("the artifact reports its own version", health.version === pkg.version,
      `${health.version} vs ${pkg.version}`);

    const api = (p, opts = {}) => fetch(`${BASE}/admin/api/${p}`, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    });

    let r = await api("accounts/identify", { method: "POST", body: JSON.stringify({ email: "audit@example.com" }) });
    const { sessionId } = await r.json();
    r = await api("accounts/verify", {
      method: "POST",
      body: JSON.stringify({ sessionId, code: "123456", email: "audit@example.com" }),
    });
    check("an account can be added", r.status === 200, String(r.status));

    r = await api("keys", { method: "POST", body: JSON.stringify({ label: "audit" }) });
    const keyBody = await r.json();
    const apiKey = keyBody.key || keyBody.apiKey || keyBody?.data?.key;
    check("an API key can be created", typeof apiKey === "string" && apiKey.length > 8,
      JSON.stringify(keyBody).slice(0, 120));

    const chat = (body) => fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });

    const weatherTool = {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the weather for a city",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    };

    // A plain streamed reply.
    r = await chat({
      model: "auto", stream: true,
      messages: [{ role: "user", content: "Say hello in one short sentence." }],
    });
    let a = accumulate(await r.text());
    check("streamed reply has content", a.content.length > 0, JSON.stringify(a).slice(0, 200));
    check("streamed reply reports finish_reason", a.finish === "stop", JSON.stringify(a).slice(0, 200));
    check("the opening delta carries role only",
      Boolean(a.events[0]?.choices?.[0]?.delta?.role) && a.events[0].choices[0].delta.content === undefined,
      JSON.stringify(a.events[0]?.choices?.[0]?.delta || {}));

    // A streamed tool call: the shape the client parses into a task.
    r = await chat({
      model: "auto", stream: true,
      messages: [{ role: "user", content: "What is the weather in Tehran?" }],
      tools: [weatherTool],
    });
    a = accumulate(await r.text());
    check("streamed tool call reports finish_reason tool_calls", a.finish === "tool_calls",
      JSON.stringify(a).slice(0, 240));
    check("streamed tool call is emitted once", a.calls.length === 1, JSON.stringify(a.calls).slice(0, 200));
    check("streamed tool call names the tool", a.calls[0]?.name === "get_weather",
      JSON.stringify(a.calls[0] || {}));
    let parsed = null;
    try { parsed = JSON.parse(a.calls[0]?.args || ""); } catch {}
    check("streamed tool arguments are valid JSON", parsed !== null, a.calls[0]?.args || "");
    check("streamed tool arguments carry the schema field", parsed?.city !== undefined, JSON.stringify(parsed));

    // The same two turns without streaming.
    r = await chat({
      model: "auto", stream: false,
      messages: [{ role: "user", content: "Say hello in one short sentence." }],
    });
    const plain = await r.json();
    check("plain reply has content", (plain.choices?.[0]?.message?.content || "").length > 0);
    check("plain reply reports finish_reason", plain.choices?.[0]?.finish_reason === "stop",
      JSON.stringify(plain).slice(0, 200));

    r = await chat({
      model: "auto", stream: false,
      messages: [{ role: "user", content: "What is the weather in Tehran?" }],
      tools: [weatherTool],
    });
    const withTool = await r.json();
    const message = withTool.choices?.[0]?.message;
    check("plain tool call reports finish_reason tool_calls",
      withTool.choices?.[0]?.finish_reason === "tool_calls", JSON.stringify(withTool).slice(0, 200));
    check("plain tool call carries an id", Boolean(message?.tool_calls?.[0]?.id),
      JSON.stringify(message || {}).slice(0, 200));
  } finally {
    proxy.kill("SIGTERM");
    await sleep(400);
    try { proxy.kill("SIGKILL"); } catch {}
    mock.close?.();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(app.dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
