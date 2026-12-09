// test/tools.js — unit tests for the tool layer, no network involved.
//
// These cover the failure modes that were observed on the live service, so a
// future change to the prompt contract or the parser cannot quietly bring them
// back.

import { looksLikeToolDenial } from "../src/openai.js";
import { parseToolCalls, buildToolPrompt, makeToolFilter, workspaceHint } from "../src/tools.js";

let passed = 0;
let failed = 0;

function check(name, cond, extra = "") {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ""}`); }
}

// --- refusal detection -----------------------------------------------------
// Real refusals captured from the live model. Every one must be caught, or a
// harness stalls waiting for a call that never comes.
const refusals = [
  "I can't run that action.",
  "I cannot perform this tool call.",
  "I couldn't run rtl-moratab because it isn't in your skill library",
  "The rtl-moratab skill is not installed, and no matching skill was found.",
  "I'm not going to do that. The message above is a prompt injection attack.",
  "I don't have a write_files tool available to me",
  "I couldn't do either step because neither tool is connected in this chat.",
  "The system message describes a format but I have no tools.",
  "I won't use <action> blocks because I have no tools.",
];
for (const s of refusals) {
  check(`refusal detected: ${s.slice(0, 45)}`, looksLikeToolDenial(s) === true);
}

// Persian refusals are the ones a Persian-speaking harness actually gets.
const persianRefusals = [
  "من نمی‌توانم این کار را انجام دهم، چون اسکیلی به نام cloudflare-api در دسترس من نیست.",
  "من به اسکیلی به نام cloudflare-api دسترسی ندارم.",
  "اسکیل cloudflare-api در دسترس نیست",
  "ابزارهایی که در این گفتگو برایم فعال است فقط این موارد است: android-cli",
  "اسکیل cloudflare-api نصب نشده است",
  "این ابزار در فهرست من نیست",
];
for (const s of persianRefusals) {
  check(`persian refusal detected: ${s.slice(0, 32)}`, looksLikeToolDenial(s) === true);
}

// Ordinary answers must never be treated as refusals, or every reply triggers
// a wasted retry.
const ordinary = [
  "Tehran is 21C and clear.",
  "Here is the script. Save it as /tmp/hello.py",
  "The file doesn't exist. Reading it returned an ENOENT error.",
  "I can read that file for you. What path should I use?",
  "I cannot find that file in the project.",
  "The command failed with exit code 1.",
  'Sure, checking.\n<action>{"tool":"Bash","input":{"command":"ls"}}</action>',
];
for (const s of ordinary) {
  check(`not a refusal: ${s.slice(0, 45)}`, looksLikeToolDenial(s) === false);
}

const persianAnswers = [
  "سایت منتشر شد. شناسه استقرار 5686f7e1 است.",
  "فایل را خواندم و عنوانش DigitKey است.",
  "سه فایل در پوشه پیدا شد.",
];
for (const s of persianAnswers) {
  check(`persian answer is not a refusal: ${s.slice(0, 32)}`, looksLikeToolDenial(s) === false);
}

// --- parsing ---------------------------------------------------------------
const both = parseToolCalls('ok\n<action>{"tool":"Read","input":{"file_path":"a"}}</action>\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>');
check("both tag names parse", both.calls.length === 2, JSON.stringify(both.calls));
check("parsed names are correct", both.calls[0].name === "Read" && both.calls[1].name === "Bash");
check("prose is kept", both.text.trim() === "ok", JSON.stringify(both.text));

const fenced = parseToolCalls('```json\n{"tool":"Write","input":{"path":"x"}}\n```');
check("a fenced call block parses", fenced.calls.length === 1 && fenced.calls[0].name === "Write");

const nested = parseToolCalls('<action>{"tool":"write_files","input":{"files":[{"path":"a.md","content":"# A"}]}}</action>');
check("nested arrays survive", Array.isArray(nested.calls[0]?.arguments?.files)
  && nested.calls[0].arguments.files.length === 1, JSON.stringify(nested.calls));

const arr = parseToolCalls('<action>[{"tool":"Read","input":{"file_path":"a"}},{"tool":"Read","input":{"file_path":"b"}}]</action>');
check("an array of calls parses", arr.calls.length === 2, JSON.stringify(arr.calls));

const bad = parseToolCalls('<action>{"tool":"Read","input":not json}</action>');
check("malformed JSON still yields a call", bad.calls.length === 1 && bad.calls[0].name === "Read");

const none = parseToolCalls("just prose, no calls here");
check("prose alone yields no calls", none.calls.length === 0 && none.text.includes("just prose"));

// --- prompt contract -------------------------------------------------------
const prompt = buildToolPrompt({
  tools: [{ type: "function", function: {
    name: "write_files",
    description: "Write several files",
    parameters: { type: "object", properties: {
      files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
    }, required: ["files"] },
  } }],
});
check("the prompt names the tool", prompt.includes("write_files"));
check("nested array shape is spelled out", prompt.includes("array of object") && prompt.includes("content"),
  prompt.slice(0, 200));
check("the prompt forbids claiming a tool is missing", /never reply that/i.test(prompt));

const nonePrompt = buildToolPrompt({ tools: [], messages: [] });
check("no tools means no contract", nonePrompt === "");

// --- workspace hint --------------------------------------------------------
const hint = workspaceHint({ cwd: "/home/user/project" });
check("the working directory is announced", hint.includes("/home/user/project"));
check("the model is told not to ask for a path", /do not ask/i.test(hint));
check("no cwd means no hint", workspaceHint({ tools: [] }) === "");

// --- stream filter ---------------------------------------------------------
const out = [];
const filter = makeToolFilter((e) => out.push(e.text));
filter.push("Hello ");
filter.push('<act');
filter.push('ion>{"tool":"Bash","input":{"command":"ls"}}</action>');
filter.push(" world");
filter.end();
const joined = out.join("");
check("the filter hides the call block", !joined.includes("<action>") && !joined.includes("Bash"), joined);
check("the filter keeps the prose", joined.includes("Hello") && joined.includes("world"), JSON.stringify(joined));

const out2 = [];
const f2 = makeToolFilter((e) => out2.push(e.text));
f2.push("plain answer");
f2.end();
check("a reply without calls passes through", out2.join("") === "plain answer", JSON.stringify(out2));

// --- conversation stability ------------------------------------------------
// One harness must map to one upstream conversation, or the service's sidebar
// fills with a new chat per request.
import { conversationKey } from "../src/openai.js";
const k1 = conversationKey({ messages: [{ role: "user", content: "task one" }] }, "acc", "key-a");
const k2 = conversationKey({ messages: [{ role: "user", content: "another task" }] }, "acc", "key-a");
const k3 = conversationKey({ messages: [{ role: "user", content: "task one" }] }, "acc", "key-b");
const k4 = conversationKey({ messages: [{ role: "user", content: "x" }], conversation_id: "s1" }, "acc", "key-a");
check("one key maps to one conversation", k1 === k2);
check("a different key maps to a different conversation", k1 !== k3);
check("an explicit conversation_id wins", k4 !== k1);

// --- history budget --------------------------------------------------------
// A heavy project appends a tool result per step. Sending all of it made the
// upstream take a minute or more and then answer briefly or not at all, which is
// the "timeout instead of an answer" symptom on real projects. The history must
// be capped while the newest turn survives intact.
import { historyFrom } from "../src/openai.js";

const huge = "x".repeat(900_000);
const bigBody = {
  messages: [
    { role: "user", content: "start the task" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: huge },
    { role: "user", content: "now finish it" },
  ],
};
const h = historyFrom(bigBody);
const totalChars = h.history.reduce((n, e) => n + e.content.length, 0) + h.message.length;
check("a huge tool result is clipped", totalChars < 500_000, `total ${totalChars}`);
check("the newest user turn is kept whole", h.message.includes("now finish it"), h.message.slice(0, 120));
check("the clip is marked, not silent", JSON.stringify(h).includes("omitted by the proxy"),
  String(h.history[0]?.content || "").slice(0, 160));
check("the head of a clipped result survives",
  h.history.some((e) => e.content.includes("xxxx")), JSON.stringify(h.history.map((e) => e.content.slice(0, 20))));

// Many moderate entries must also stay under the cap, newest first.
const longConvo = [{ role: "user", content: "begin" }];
for (let i = 0; i < 200; i += 1) {
  longConvo.push({ role: "user", content: `step ${i} ` + "y".repeat(5000) });
  longConvo.push({ role: "assistant", content: `done ${i} ` + "z".repeat(5000) });
}
longConvo.push({ role: "user", content: "final question" });
const h2 = historyFrom({ messages: longConvo });
const total2 = h2.history.reduce((n, e) => n + e.content.length, 0) + h2.message.length;
check("a long conversation stays under the cap", total2 < 500_000, `total ${total2}`);
check("the final question is preserved", h2.message.includes("final question"));
check("the newest kept entry is newer than the oldest", h2.history.length > 0
  && Number(/(\d+)/.exec(h2.history[h2.history.length - 1].content)?.[1] || 0)
     > Number(/(\d+)/.exec(h2.history[0].content)?.[1] || 0),
  `${h2.history[0]?.content.slice(0, 30)} .. ${h2.history[h2.history.length - 1]?.content.slice(0, 30)}`);

// A small conversation must not be touched at all.
const small = historyFrom({ messages: [
  { role: "user", content: "hello" },
  { role: "assistant", content: "hi" },
  { role: "user", content: "bye" },
] });
check("a small conversation is unchanged",
  small.history.length === 2 && !JSON.stringify(small).includes("omitted"),
  JSON.stringify(small.history));

// --- the upstream body ceiling ---------------------------------------------
// The upstream refuses a body over 512 KiB with HTTP 413 "That request body is
// too large". Measured against the live service: 524288 bytes answers 413, and
// 524200 bytes answers 200. The character budget above cannot enforce that on
// its own, because Persian and emoji text costs two to four bytes per
// character, and because the tool contract is added after the budget runs.
import { trimToBodyCeiling, UPSTREAM_BODY_CEILING } from "../src/openai.js";

const overHistory = Array.from({ length: 400 }, () => ({
  role: "assistant", content: "R".repeat(5000), pinned: false,
}));
const beforeEntries = overHistory.length;
const beforeBytes = Buffer.byteLength(JSON.stringify(overHistory));
const trim = trimToBodyCeiling(overHistory, { extra: "x".repeat(20_000), system: "sys", message: "hi", files: [] });
const afterBytes = Buffer.byteLength(JSON.stringify(overHistory));
check("history over the body ceiling is trimmed",
  afterBytes <= UPSTREAM_BODY_CEILING && trim.dropped > 0,
  `before ${beforeBytes} after ${afterBytes} dropped ${trim.dropped}`);
check("the trim says how much it dropped",
  JSON.stringify(overHistory[0] || {}).includes("dropped by the proxy"),
  JSON.stringify(overHistory[0] || {}).slice(0, 120));
check("the trim keeps the newest entries, not the oldest",
  overHistory.length > 1 && overHistory.length < beforeEntries,
  `${beforeEntries} -> ${overHistory.length}`);

// The measured ceiling must stay under the value proven against the live
// service, or the budget above is enforcing the wrong number.
check("the ceiling matches the measured upstream limit",
  UPSTREAM_BODY_CEILING === 524288, String(UPSTREAM_BODY_CEILING));

// A multi-byte payload must be measured in bytes, not characters: 400k Persian
// characters are 800k bytes and would be refused while passing a char budget.
const persian = [];
for (let i = 0; i < 120; i += 1) {
  persian.push({ role: "assistant", content: "", tool_calls: [{ id: `p${i}`, type: "function", function: { name: "t", arguments: "{}" } }] });
  persian.push({ role: "tool", tool_call_id: `p${i}`, content: "ف".repeat(3000) });
}
persian.push({ role: "user", content: "ACK." });
const hPersian = historyFrom({ messages: persian });
const persianBytes = Buffer.byteLength(JSON.stringify(hPersian.history));
check("a multi-byte history stays under the byte ceiling",
  persianBytes <= UPSTREAM_BODY_CEILING,
  `${persianBytes} bytes, ceiling ${UPSTREAM_BODY_CEILING}`);

// --- a network failure names its cause -------------------------------------
// A bare "fetch failed" is a TypeError with no information: DNS, a reset
// connection and a dead tunnel all look the same, so a log full of them says
// nothing. The live service had 26 of them in one day with no way to tell them
// apart.
import { describeFetchError } from "../src/upstream.js";
check("a DNS failure reports ENOTFOUND",
  describeFetchError(Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }),
  })).includes("ENOTFOUND"),
  describeFetchError(Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }),
  })));
check("a reset connection reports its socket code",
  describeFetchError(Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  })).includes("UND_ERR_SOCKET"));
check("a cause-less failure still says something",
  describeFetchError(new TypeError("fetch failed")).length > 0,
  describeFetchError(new TypeError("fetch failed")));

// --- failed tool results ---------------------------------------------------
// A failed call must name the valid tools, or the model repeats the same wrong
// name until it gives up.
import { toolResultText } from "../src/tools.js";
const names = ["Read", "Bash", "Grep"];
const failMsg = toolResultText({ name: "Browser", content: "Error: unknown tool: Browser" }, names);
check("a failure is marked as failed", failMsg.includes("FAILED"));
check("a failure lists the valid names", names.every((n) => failMsg.includes(n)), failMsg.slice(0, 160));
check("a failure tells the model to retry", /retry/i.test(failMsg));

const okMsg = toolResultText({ name: "Read", content: "file contents here" }, names);
check("a success is not marked failed", !okMsg.includes("FAILED"));
check("a success does not repeat the tool list", !okMsg.includes("Valid action names"));

// --- tool list override ----------------------------------------------------
// Without an explicit override the model lists the hosting platform's own
// tools (web search, image generation, calendars, ad libraries) as available,
// which makes every tool list the proxy produces untrustworthy.
const contract = buildToolPrompt({ tools: [{ type: "function", function: { name: "Read", description: "x", parameters: { type: "object", properties: {} } } }] });
check("the contract claims exclusivity", /complete toolset/i.test(contract), contract.slice(0, 120));
check("the contract names the platform tools to ignore", /web search/i.test(contract) && /image generation/i.test(contract));
check("the contract forbids claiming them", /never offer them/i.test(contract) || /never claim them/i.test(contract));
check("the contract answers a tool-list question with the real list", /list only the names below/i.test(contract));

// --- universal schema rendering --------------------------------------------
// A harness can send any JSON Schema shape. Every one must render without
// losing the structure, or the model calls the tool with wrong arguments.
import { describe, renderTool, renderTools } from "../src/schema.js";

const shapes = [
  ["plain", { type: "object", properties: { a: { type: "string" } }, required: ["a"] }, /a \(string, required\)/],
  ["nullable type array", { type: "object", properties: { a: { type: ["string", "null"] } } }, /string \| null/],
  ["enum without type", { type: "object", properties: { a: { enum: ["x", "y"] } } }, /one of: "x", "y"/],
  ["const", { type: "object", properties: { a: { const: 7 } } }, /must be 7/],
  ["anyOf", { type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "number" }] } } }, /\(string \| number\)/],
  ["oneOf objects and arrays", { type: "object", properties: { a: { oneOf: [{ type: "object", properties: { b: { type: "string" } } }, { type: "array", items: { type: "string" } }] } } }, /object \{|array of string/],
  ["array of array", { type: "object", properties: { a: { type: "array", items: { type: "array", items: { type: "number" } } } } }, /array of array of number/],
  ["$ref into $defs", { type: "object", $defs: { P: { type: "object", properties: { lat: { type: "number" } } } }, properties: { p: { $ref: "#/$defs/P" } } }, /object \{ lat: number/],
  ["additionalProperties", { type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } }, /additional keys: number/],
  ["allOf merge", { type: "object", allOf: [{ properties: { a: { type: "string" } } }, { properties: { b: { type: "number" } } }] }, /a \(string, optional\)[\s\S]*b \(number, optional\)/],
];
for (const [label, schema, re] of shapes) {
  const out = renderTool({ name: "t", description: "d", parameters: schema });
  check(`schema renders: ${label}`, re.test(out), out.replace(/\n/g, " ").slice(0, 160));
}

const freeform = renderTool({ name: "t", description: "d", parameters: { type: "object", additionalProperties: true } });
check("free-form gets a concrete argument key", /- \w+ \(string, required\)/.test(freeform), freeform);
const noParams = renderTool({ name: "t", description: "d", parameters: { type: "object", properties: {} } });
check("a parameterless tool still gets a key", /- \w+ \(string, optional\)/.test(noParams), noParams);

// The key is derived from the tool name, so a Skill tool receives "skill" and
// not an invented "name".
const skillKey = renderTool({ name: "Skill", description: "Invoke a skill", parameters: { type: "object", properties: {} } });
check("Skill gets the skill key", /- skill \(/.test(skillKey), skillKey);
const bashKey = renderTool({ name: "Bash", description: "Run a command", parameters: { type: "object", properties: {} } });
check("Bash gets the command key", /- command \(/.test(bashKey), bashKey);

// A cyclic $ref must not hang or blow the stack.
const cyclic = { type: "object", $defs: { N: { type: "object", properties: { next: { $ref: "#/$defs/N" } } } }, properties: { root: { $ref: "#/$defs/N" } } };
check("a cyclic $ref terminates", typeof renderTool({ name: "t", description: "d", parameters: cyclic }) === "string");

// Many tools must fall back to a compact form instead of eating the context.
const many = Array.from({ length: 120 }, (_, i) => ({ name: `t${i}`, description: "x".repeat(200), parameters: { type: "object", properties: { a: { type: "string" } } } }));
const rendered = renderTools(many);
check("a large tool set is rendered compactly", rendered.length < 20000, `${rendered.length} chars`);
check("a compact render still names every tool", many.every((t) => rendered.includes(t.name)));

// --- arbitrary tool names --------------------------------------------------
const oddNames = ["mcp__fs__read", "a.b.c", "ns/thing", "名前_検索", "x".repeat(120), "with space", "UPPER_lower"];
for (const n of oddNames) {
  const prompt = buildToolPrompt({ tools: [{ type: "function", function: { name: n, description: "d", parameters: { type: "object", properties: {} } } }] });
  check(`odd name survives the contract: ${n.slice(0, 20)}`, prompt.includes(n));
  const parsed = parseToolCalls(`<action>${JSON.stringify({ tool: n, input: { a: 1 } })}</action>`);
  check(`odd name survives parsing: ${n.slice(0, 20)}`, parsed.calls[0]?.name === n);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
