// test/agent-sim.js — drives the proxy the way a real harness does.
//
// A harness owns the conversation, exposes a tool set, executes the calls the
// model asks for, and feeds the results back. This file reproduces that loop
// against the proxy so the whole path is exercised end to end: prompt contract,
// call parsing, streaming, tool-result round trip, and the agent continuing
// until the task is done.
//
//   node test/agent-sim.js --project /path/to/site --task "audit this site"
//
// It prints every step so a failure is visible at the point it happens.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

const args = process.argv.slice(2);
const getArg = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const BASE = getArg("--base", process.env.PROXY || "http://127.0.0.1:8787/v1");
const KEY = getArg("--key", process.env.KEY || "");
const MODEL = getArg("--model", process.env.MODEL || "claude-opus-5-5");
const PROJECT = getArg("--project", process.cwd());
const TASK = getArg("--task", "Audit this website and report the problems you find.");
const MAX_STEPS = Number(getArg("--steps", "12"));

if (!KEY) {
  console.error("no API key; pass --key or set KEY");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// the tool set a coding harness exposes
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    type: "function",
    function: {
      name: "Read",
      description: "Read a text file from the project. Returns the contents.",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string", description: "Path, relative to the project root" } },
        required: ["file_path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Write",
      description: "Write a file, replacing it completely.",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string" }, content: { type: "string" } },
        required: ["file_path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Edit",
      description: "Replace an exact string in a file.",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string", description: "Text to replace" },
          new_string: { type: "string", description: "Replacement text" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Glob",
      description: "List files in the project, optionally filtered by extension.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Extension or glob, for example html or *.css" },
          path: { type: "string", description: "Directory, relative to the project root" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Grep",
      description: "Search file contents and return matching lines.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Text or regex to search for" },
          path: { type: "string" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Bash",
      description: "Run a read-only shell command inside the project directory.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// a real executor, scoped to the project directory
// ---------------------------------------------------------------------------

const resolve = (p) => (p && p.startsWith("/") ? p : join(PROJECT, p || ""));

function walk(dir, out = []) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function exec(name, args) {
  try {
    if (name === "Read") {
      const file = resolve(args.file_path);
      if (!existsSync(file)) return `Error: ENOENT no such file: ${args.file_path}`;
      const text = readFileSync(file, "utf8");
      return text.length > 6000 ? text.slice(0, 6000) + "\n...[truncated]" : text;
    }
    if (name === "Write") {
      writeFileSync(resolve(args.file_path), String(args.content ?? ""));
      return `ok: wrote ${String(args.content ?? "").length} bytes to ${args.file_path}`;
    }
    if (name === "Edit") {
      const file = resolve(args.file_path);
      if (!existsSync(file)) return `Error: ENOENT no such file: ${args.file_path}`;
      const text = readFileSync(file, "utf8");
      if (!text.includes(args.old_string)) return `Error: old_string not found in ${args.file_path}`;
      writeFileSync(file, text.replace(args.old_string, args.new_string));
      return `ok: edited ${args.file_path}`;
    }
    if (name === "Glob") {
      const want = String(args.pattern || "").replace(/^\*/, "").replace(/^\./, "");
      const dir = args.path ? resolve(args.path) : PROJECT;
      const files = walk(dir).map((f) => relative(PROJECT, f));
      const hits = want && want !== "*" ? files.filter((f) => f.endsWith(want)) : files;
      return hits.length ? hits.join("\n") : "no files matched";
    }
    if (name === "Grep") {
      const dir = args.path ? resolve(args.path) : PROJECT;
      const re = new RegExp(String(args.pattern || "").replace(/[.*+?^${}()|[\]\\]/g, (c) => (".*+?^${}()|[]\\".includes(c) ? "\\" + c : c)), "i");
      const hits = [];
      for (const f of walk(dir)) {
        if (!/\.(html|css|js|json|md|txt|xml)$/i.test(f)) continue;
        let text = "";
        try { text = readFileSync(f, "utf8"); } catch { continue; }
        text.split("\n").forEach((line, i) => {
          if (re.test(line)) hits.push(`${relative(PROJECT, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
      return hits.length ? hits.slice(0, 40).join("\n") : "no matches";
    }
    if (name === "Bash") {
      const cmd = String(args.command || "");
      // A deliberately small, read-only command set. A real harness sandboxes
      // here; the point of the simulation is the protocol, not the shell.
      if (/^ls\b/.test(cmd)) return readdirSync(PROJECT).join("\n");
      if (/^wc -l\b/.test(cmd)) {
        const target = cmd.split(/\s+/).pop();
        const file = resolve(target);
        if (!existsSync(file)) return `wc: ${target}: No such file`;
        return String(readFileSync(file, "utf8").split("\n").length);
      }
      if (/^find\b/.test(cmd)) return walk(PROJECT).map((f) => relative(PROJECT, f)).join("\n");
      if (/^cat\b/.test(cmd)) {
        const target = cmd.split(/\s+/).pop();
        const file = resolve(target);
        if (!existsSync(file)) return `cat: ${target}: No such file`;
        return readFileSync(file, "utf8").slice(0, 4000);
      }
      return `bash: ${cmd}: not permitted in this sandbox (read-only)`;
    }
    return `unknown tool: ${name}`;
  } catch (err) {
    return `Error: ${err.message}`;
  }
}

// ---------------------------------------------------------------------------
// the loop
// ---------------------------------------------------------------------------

const messages = [{ role: "user", content: TASK }];
const history = [];

async function turn() {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, cwd: PROJECT }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!json) return { error: `non-JSON response (${res.status}): ${text.slice(0, 200)}` };
  if (json.error) return { error: `${res.status} ${json.error.message || JSON.stringify(json.error)}` };
  const choice = json.choices?.[0];
  return {
    content: choice?.message?.content || "",
    calls: choice?.message?.tool_calls || [],
    finish: choice?.finish_reason,
  };
}

// A refusal is not the same as finishing. The loop must distinguish the two,
// or a harness cannot tell "done" from "the model gave up".
const REFUSAL = /(don't have|do not have|no access|cannot access|can't access|not available|not connected|not installed|no such tool|unable to (run|use|access)|upload|paste the|provide the (file|url|content)|آپلود کنید|در دسترس نیست|نمی‌توانم)/i;

let completed = 0;
let stalled = false;
for (let step = 1; step <= MAX_STEPS; step++) {
  const r = await turn();
  if (r.error) {
    console.log(`\nstep ${step}: ERROR ${r.error}`);
    stalled = true;
    break;
  }
  const label = r.calls.length
    ? r.calls.map((c) => `${c.function.name}(${c.function.arguments.slice(0, 60)})`).join("  ")
    : `prose (${r.finish})`;
  console.log(`\nstep ${step}: ${label}`);
  if (r.content) console.log(`  text: ${r.content.slice(0, 200).replace(/\n/g, " ")}`);

  if (!r.calls.length) {
    const refused = REFUSAL.test(r.content);
    console.log(refused
      ? "\n--- the model refused instead of using the tools ---"
      : "\n--- the model finished and wrote its answer ---");
    if (refused) stalled = true;
    console.log(r.content);
    break;
  }

  messages.push({
    role: "assistant",
    content: r.content || null,
    tool_calls: r.calls.map((c) => ({ id: c.id, type: "function", function: c.function })),
  });

  for (const c of r.calls) {
    let a = {};
    try { a = JSON.parse(c.function.arguments); } catch {}
    const out = exec(c.function.name, a);
    completed += 1;
    console.log(`  -> ${c.function.name}: ${String(out).slice(0, 90).replace(/\n/g, " | ")}`);
    messages.push({ role: "tool", tool_call_id: c.id, name: c.function.name, content: String(out) });
  }
}

console.log(`\n=== ${completed} tool calls, ${messages.length} messages, outcome: ${stalled ? "STALLED" : "FINISHED"} ===`);
process.exit(stalled ? 1 : 0);
