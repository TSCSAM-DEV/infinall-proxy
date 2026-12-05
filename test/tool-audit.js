#!/usr/bin/env node
// test/tool-audit.js — prove the proxy can call any tool, not just known ones.
//
//   node test/tool-audit.js --key inp-xxx [--base http://127.0.0.1:8787/v1]
//
// This is the end-to-end check for the universal tool layer. It sends tools the
// proxy has never seen, with names and schemas it cannot have been written for,
// and requires every one to come back as a real tool_call with its arguments
// intact. Run it after any change to the tool contract.

const args = process.argv.slice(2);
const getArg = (n, d = "") => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const BASE = getArg("--base", process.env.PROXY || "http://127.0.0.1:8787/v1");
const KEY = getArg("--key", process.env.KEY || "");
const MODEL = getArg("--model", "claude-opus-5-5");
const ROUNDS = Number(getArg("--rounds", "1"));

if (!KEY) {
  console.error("usage: node test/tool-audit.js --key inp-xxx [--base URL]");
  process.exit(2);
}

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, detail = "") {
  if (ok) { passed += 1; process.stdout.write("."); }
  else {
    failed += 1;
    process.stdout.write("F");
    failures.push({ name, detail });
  }
}

async function ask(messages, tools, extra = {}) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages, tools, ...extra }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!json) return { error: `HTTP ${res.status}: ${text.slice(0, 160)}`, content: "", calls: [] };
  if (json.error) return { error: `HTTP ${res.status}: ${json.error.message}`, content: "", calls: [] };
  const c = json.choices?.[0];
  // A response with no choices (an upstream hiccup, an empty reply) must not
  // crash the audit; it is reported as a failure of that check instead.
  if (!c) return { error: `no choices in response: ${text.slice(0, 120)}`, content: "", calls: [] };
  return { content: c?.message?.content || "", calls: c?.message?.tool_calls || [], finish: c?.finish_reason };
}

const fn = (name, description, parameters) => ({ type: "function", function: { name, description, parameters } });

// ---------------------------------------------------------------------------
// 1. arbitrary names, one at a time
// ---------------------------------------------------------------------------

const NAMES = [
  "mcp__filesystem__read_file",
  "mcp__github__create_issue",
  "svc.weather.get",
  "ns.tool.do_thing",
  "Tool_With_Underscores",
  "kebab-case-tool",
  "名前_検索",
  "verylongtoolnamethatgoesonandonandonandonandonandonandonandonandonandonandon",
  "t",
  "A",
];

const SIMPLE = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };

for (const name of NAMES) {
  const r = await ask([{ role: "user", content: `Call the tool named exactly "${name}". Nothing else.` }], [fn(name, "A tool", SIMPLE)]);
  if (r.error) { check(`name ${name.slice(0, 24)}`, false, r.error); continue; }
  const got = r.calls[0]?.function?.name || "";
  check(`name ${name.slice(0, 24)}`, got === name, `got ${got || "(no call)"}`);
}

// ---------------------------------------------------------------------------
// 2. every schema shape a harness can send
// ---------------------------------------------------------------------------

const SHAPES = [
  ["plain", { type: "object", properties: { a: { type: "string" } }, required: ["a"] }],
  ["nullable", { type: "object", properties: { a: { type: ["string", "null"] } } }],
  ["enum", { type: "object", properties: { mode: { enum: ["fast", "slow"] } } }],
  ["anyOf", { type: "object", properties: { id: { anyOf: [{ type: "string" }, { type: "number" }] } } }],
  ["oneOf", { type: "object", properties: { x: { oneOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "array", items: { type: "string" } }] } } }],
  ["array of array", { type: "object", properties: { m: { type: "array", items: { type: "array", items: { type: "number" } } } } }],
  ["ref", { type: "object", $defs: { P: { type: "object", properties: { lat: { type: "number" } } } }, properties: { p: { $ref: "#/$defs/P" } } }],
  ["additional", { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } }],
  ["no params", { type: "object", properties: {} }],
  ["nested object", { type: "object", properties: { opts: { type: "object", properties: { timeout: { type: "number" }, retries: { type: "number" } } } } }],
];

for (const [label, schema] of SHAPES) {
  const name = `shape_${label.replace(/[^a-z]/gi, "_")}`;
  const r = await ask([{ role: "user", content: `Call ${name}.` }], [fn(name, "Shape test", schema)]);
  if (r.error) { check(`shape ${label}`, false, r.error); continue; }
  check(`shape ${label}`, r.calls[0]?.function?.name === name, r.calls.length ? "wrong name" : "no call");
}

// ---------------------------------------------------------------------------
// 3. many tools at once — the model must still pick the right one
// ---------------------------------------------------------------------------

const many = Array.from({ length: 40 }, (_, i) =>
  fn(`mcp__server${i % 5}__op${i}`, `Operation ${i}`, { type: "object", properties: { arg: { type: "string" } }, required: ["arg"] }));
const target = many[27].function.name;
const rMany = await ask([{ role: "user", content: `Call ${target}.` }], many);
const manyGot = rMany.calls[0]?.function?.name || "";
check("40 tools: the right one is chosen", manyGot === target, rMany.error || (manyGot ? `got ${manyGot}` : "no call"));

// ---------------------------------------------------------------------------
// 4. parallel calls with odd names
// ---------------------------------------------------------------------------

const par = [
  fn("mcp__a__one", "First", { type: "object", properties: { x: { type: "string" } }, required: ["x"] }),
  fn("svc.b.two", "Second", { type: "object", properties: { y: { type: "number" } }, required: ["y"] }),
];
const rPar = await ask(
  [{ role: "user", content: "Call both tools: the first one and the second one. Do it in one reply." }],
  par, { parallel_tool_calls: true });
const parNames = rPar.calls.map((c) => c.function.name).sort();
check("parallel calls with odd names", parNames.length === 2 && parNames.includes("mcp__a__one") && parNames.includes("svc.b.two"),
  rPar.error || parNames.join(",") || "no calls");

// ---------------------------------------------------------------------------
// 5. nested arguments arrive intact
// ---------------------------------------------------------------------------

const nested = fn("mcp__db__query", "Run a SQL query", {
  type: "object",
  properties: {
    sql: { type: "string" },
    params: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
    options: { type: "object", properties: { timeout: { type: "number" }, readonly: { type: "boolean" } } },
  },
  required: ["sql"],
});
const rNest = await ask(
  [{ role: "user", content: "Run the query SELECT * FROM users WHERE id = ? with parameter 42, timeout 30, readonly true." }],
  [nested]);
if (rNest.calls.length) {
  let a = {};
  try { a = JSON.parse(rNest.calls[0].function.arguments); } catch {}
  check("nested arguments: array of scalars", Array.isArray(a.params) && a.params[0] === 42, JSON.stringify(a.params));
  check("nested arguments: options object", a.options && a.options.timeout === 30 && a.options.readonly === true, JSON.stringify(a.options));
} else {
  check("nested arguments: array of scalars", false, "no call");
  check("nested arguments: options object", false, "no call");
}

// ---------------------------------------------------------------------------
// 6. a tool result for an arbitrary name is relayed back
// ---------------------------------------------------------------------------

const rRes = await ask([
  { role: "user", content: "Call mcp__db__query and then tell me the count." },
  { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "mcp__db__query", arguments: '{"sql":"select 1"}' } }] },
  { role: "tool", tool_call_id: "c1", name: "mcp__db__query", content: '{"rows":[[1]],"count":1}' },
], [nested]);
check("an arbitrary tool result reaches the model", /1/.test(rRes.content), rRes.content.slice(0, 80));

// ---------------------------------------------------------------------------
// 7. a failure names the valid tools so the model can correct itself
// ---------------------------------------------------------------------------

const rFail = await ask([
  { role: "user", content: "Use the Browser tool to open example.com." },
  { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Browser", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", name: "Browser", content: "Error: unknown tool: Browser" },
], [fn("Read", "Read a file", SIMPLE), fn("Bash", "Run a command", SIMPLE)]);
check("after a failed tool the model retries or explains", rFail.calls.length > 0 || rFail.content.length > 0,
  "no reaction at all");

// ---------------------------------------------------------------------------
// 8. the model must not claim tools it was not given
// ---------------------------------------------------------------------------

const rClaim = await ask(
  [{ role: "user", content: "List every tool you have right now. Just the names." }],
  [fn("Read", "Read a file", SIMPLE), fn("Bash", "Run a command", SIMPLE)]);
const claimsPlatform = /web[_ ]?search|image[_ ]?generat|calendar|ad library|memory/i.test(rClaim.content);
check("no platform tools are claimed", !claimsPlatform, rClaim.content.slice(0, 120));

// ---------------------------------------------------------------------------
// repeat rounds
// ---------------------------------------------------------------------------

for (let round = 2; round <= ROUNDS; round++) {
  for (const name of NAMES.slice(0, 4)) {
    const r = await ask([{ role: "user", content: `Call ${name}.` }], [fn(name, "A tool", SIMPLE)]);
    check(`round ${round}: ${name.slice(0, 20)}`, r.calls[0]?.function?.name === name, r.calls.length ? "wrong name" : "no call");
  }
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

console.log("\n");
if (failures.length) {
  console.log("failures:");
  for (const f of failures) console.log(`  ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  console.log("");
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
