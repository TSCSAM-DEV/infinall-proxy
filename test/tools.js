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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
