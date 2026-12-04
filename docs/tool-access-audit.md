# Tool and Skill Access Audit — Reusable Harness Test

A complete, copy-paste test plan for verifying that an OpenAI-compatible proxy exposes
**tool calling, agent invocation, MCP tools, and skills** correctly to a harness.

Written for the `infinall-proxy` audit on 2026-12-04. Every step below was executed against
a live account, not simulated. Adapt the endpoint and key, keep the order.

---

## 0. Prerequisites

You need:

- A running proxy endpoint, for example `http://127.0.0.1:8787/v1`
- One API key for that proxy
- One working upstream account already connected
- `curl` and `node` (Node 18+; `node` is used only for JSON inspection)

> **A note on reliability.** Even a correct implementation is probabilistic. On the live service,
> roughly one reply in five drifts into "I don't have that tool" or "that skill is not installed",
> because the upstream ships its own system prompt naming its own tools. Any test below that runs
> once can therefore produce a false negative. Run the critical ones (steps 3, 4, 5, 7, 8) at
> least five times and require **every** run to pass. A harness needs 100 percent, not 80 percent.

Set the two variables once per shell:

```bash
export PROXY=http://127.0.0.1:8787/v1
export KEY=inp-xxxxxxxxxxxxxxxxxxxxxxxx
```

If you need to mint a key:

```bash
KEY=$(curl -s -X POST http://127.0.0.1:8787/admin/api/keys \
  -H 'Content-Type: application/json' -d '{"name":"audit"}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).key))')
echo "key length: ${#KEY}"
```

Expected: a key starting with `inp-`, length 36.

---

## 1. Baseline — does the proxy answer at all

```bash
curl -s -o /dev/null -w "health=%{http_code}\n" http://127.0.0.1:8787/health
curl -s -o /dev/null -w "models=%{http_code}\n" -H "Authorization: Bearer $KEY" $PROXY/models
```

Expected: `200` for both.

Then check the model list actually came from the account, not from a fallback:

```bash
curl -s -H "Authorization: Bearer $KEY" $PROXY/models \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("count:",j.data.length);console.log("first:",j.data[0].id)})'
```

Expected: more than zero models, and an id you recognise from the upstream service.

**Why this matters:** a proxy can answer `/v1/models` from a hardcoded list while being
completely unable to chat. Never skip this.

---

## 2. Baseline — plain chat works

```bash
curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly: pong"}]}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const c=j.choices?.[0];console.log("finish:",c?.finish_reason);console.log("content:",JSON.stringify(c?.message?.content).slice(0,120))})'
```

Expected:

```text
finish: stop
content: "pong"
```

**Critical:** if `finish_reason` is `length` on a normal complete answer, the proxy is
misreporting completion. A harness will treat every reply as truncated and may retry forever.

---

## 3. The core question — does the proxy emit `tool_calls` at all

This is the decisive test. Many proxies silently drop the `tools` field.

```bash
cat > /tmp/audit-tools.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"What is the weather in Tehran? Use the tool."}],
 "tools":[{"type":"function","function":{"name":"get_weather","description":"Get the current weather for a city","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-tools.json > /tmp/audit-tools.out

node -e '
const j=JSON.parse(require("fs").readFileSync("/tmp/audit-tools.out","utf8"));
const c=j.choices[0];
console.log("finish:", c.finish_reason);
console.log("has tool_calls:", Array.isArray(c.message.tool_calls));
for (const t of (c.message.tool_calls||[])) console.log("  -", t.function.name, t.function.arguments);
if (!c.message.tool_calls?.length) console.log("prose:", JSON.stringify(c.message.content).slice(0,200));
'
```

Expected:

```text
finish: tool_calls
has tool_calls: true
  - get_weather {"city":"Tehran"}
```

**Verdict rules:**

| Result | Meaning |
|---|---|
| `tool_calls` present, `finish_reason: tool_calls` | Pass |
| Prose answer, no `tool_calls` | The proxy has no tool support — the harness cannot use any agent, tool, or skill |
| Error mentioning `tools` or schema | The upstream rejects the field; the proxy must translate it |
| `tool_calls` present but `finish_reason: stop` | Partial — some harnesses only act when the reason is `tool_calls` |

---

## 4. Does the tool schema actually reach the model

A proxy can fabricate a plausible-looking `tool_calls` from the request without ever telling
the model about the tools. Prove the schema reached it by using an obscure tool name and
parameter that the model cannot guess.

```bash
cat > /tmp/audit-obscure.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Use the zqx_rotate_pipeline tool on stage 7."}],
 "tools":[{"type":"function","function":{"name":"zqx_rotate_pipeline","description":"Rotates an internal pipeline stage","parameters":{"type":"object","properties":{"stage":{"type":"integer","description":"Stage number 1-9"},"mode":{"type":"string","enum":["soft","hard"]}},"required":["stage"]}}}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-obscure.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);for(const t of (j.choices[0].message.tool_calls||[]))console.log(t.function.name,"|",t.function.arguments);if(!j.choices[0].message.tool_calls)console.log("NO CALL:",JSON.stringify(j.choices[0].message.content).slice(0,200))})'
```

Expected: a call to `zqx_rotate_pipeline` with `{"stage":7}`.

If the model invents a different tool name or answers in prose, the schema never reached it.

---

## 5. Nested and array arguments

Harnesses frequently pass arrays of objects — file batches, message lists, todo items.
A proxy that flattens the schema produces empty or malformed arguments here.

```bash
cat > /tmp/audit-nested.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Create three files at once: a.md, b.md, c.md. Use write_files with the files array."}],
 "tools":[{"type":"function","function":{"name":"write_files","description":"Write several files at once","parameters":{"type":"object","properties":{"files":{"type":"array","description":"List of files","items":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}},"overwrite":{"type":"boolean"}},"required":["files"]}}}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-nested.json > /tmp/audit-nested.out

node -e '
const j=JSON.parse(require("fs").readFileSync("/tmp/audit-nested.out","utf8"));
const c=j.choices[0];
const t=c.message.tool_calls||[];
console.log("finish:", c.finish_reason, "| calls:", t.length);
for (const x of t) {
  try {
    const a=JSON.parse(x.function.arguments);
    console.log("  files:", Array.isArray(a.files) ? a.files.map(f=>f.path).join(",") : "NOT AN ARRAY");
  } catch { console.log("  BAD JSON:", x.function.arguments.slice(0,120)); }
}
if (!t.length) console.log("prose:", JSON.stringify(c.message.content).slice(0,250));
'
```

Expected:

```text
finish: tool_calls | calls: 1
  files: a.md,b.md,c.md
```

**This test caught a real bug.** With a bare `array` type in the prompt, the model refused to
call the tool at all. Spelling the nested shape out in the prompt fixed it.

---

## 6. Parallel tool calls

```bash
cat > /tmp/audit-parallel.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Check the weather in Tehran and search the web for infinall.ai at the same time. Use both tools in one reply."}],
 "parallel_tool_calls":true,
 "tools":[
  {"type":"function","function":{"name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}},
  {"type":"function","function":{"name":"web_search","description":"Search the web","parameters":{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}}}
 ]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-parallel.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.choices[0].message.tool_calls||[];console.log("calls:",t.length);for(const x of t)console.log("  -",x.function.name,x.function.arguments)})'
```

Expected: two calls, one per tool.

---

## 7. Harness-realistic tool set — Skill, Read, Bash, WebFetch

This mirrors the actual tools a coding harness exposes. It tests whether the proxy can carry
real tool names, including ones that resemble shell commands.

```bash
cat > /tmp/audit-harness.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Use the Skill tool to run the rtl-moratab skill, then use Read to open /etc/hostname. Then use Bash to run uname -a."}],
 "tools":[
  {"type":"function","function":{"name":"Skill","description":"Invoke a skill by name","parameters":{"type":"object","properties":{"skill":{"type":"string","description":"Skill name"},"args":{"type":"string"}},"required":["skill"]}}},
  {"type":"function","function":{"name":"Read","description":"Read a file from disk","parameters":{"type":"object","properties":{"file_path":{"type":"string"},"offset":{"type":"number"},"limit":{"type":"number"}},"required":["file_path"]}}},
  {"type":"function","function":{"name":"Bash","description":"Execute a shell command","parameters":{"type":"object","properties":{"command":{"type":"string"},"timeout":{"type":"number"}},"required":["command"]}}},
  {"type":"function","function":{"name":"WebFetch","description":"Fetch a URL and answer a prompt about it","parameters":{"type":"object","properties":{"url":{"type":"string"},"prompt":{"type":"string"}},"required":["url","prompt"]}}}
 ]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-harness.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.choices[0].message.tool_calls||[];console.log("finish:",j.choices[0].finish_reason,"calls:",t.length);for(const x of t)console.log("  -",x.function.name,"|",x.function.arguments.slice(0,110));if(!t.length)console.log("prose:",JSON.stringify(j.choices[0].message.content).slice(0,250))})'
```

Expected:

```text
finish: tool_calls calls: 3
  - Skill {"skill":"rtl-moratab"}
  - Read {"file_path":"/etc/hostname"}
  - Bash {"command":"uname -a"}
```

---

## 8. MCP-style tool names

MCP servers expose names like `mcp__filesystem__write_file`. Some proxies sanitize or reject
double underscores.

```bash
cat > /tmp/audit-mcp.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Write a python script to /tmp/hello.py using the mcp__filesystem__write_file tool. Then launch a subagent with the Agent tool."}],
 "tools":[
  {"type":"function","function":{"name":"mcp__filesystem__write_file","description":"Write a file via MCP filesystem server","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string","description":"File content, may be multi-line"}},"required":["path","content"]}}},
  {"type":"function","function":{"name":"Agent","description":"Launch a subagent","parameters":{"type":"object","properties":{"description":{"type":"string"},"prompt":{"type":"string"}},"required":["description","prompt"]}}}
 ]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-mcp.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.choices[0].message.tool_calls||[];console.log("calls:",t.length);for(const x of t){console.log("  -",x.function.name);try{const a=JSON.parse(x.function.arguments);if(a.content)console.log("    multi-line content preserved:",a.content.includes("\n"))}catch{console.log("    BAD JSON")}}if(!t.length)console.log("prose:",JSON.stringify(j.choices[0].message.content).slice(0,250))})'
```

Expected: calls to both tools, and `multi-line content preserved: true`.

---

## 9. Multi-step agent loop with real file content

This is what a harness actually does: call a tool, feed the result back, call another tool.

```bash
cat > /tmp/audit-loop.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[
  {"role":"user","content":"Read package.json and then create a file NOTES.md summarizing it. Use the tools."},
  {"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"list_dir","arguments":"{\"path\":\".\"}"}}]},
  {"role":"tool","tool_call_id":"c1","name":"list_dir","content":"package.json\nsrc/\nREADME.md\ntest/"},
  {"role":"assistant","content":null,"tool_calls":[{"id":"c2","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"package.json\"}"}}]},
  {"role":"tool","tool_call_id":"c2","name":"read_file","content":"{\"name\":\"infinall-proxy\",\"version\":\"1.2.0\",\"type\":\"module\"}"}
 ],
 "tools":[
  {"type":"function","function":{"name":"list_dir","description":"List files","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}},
  {"type":"function","function":{"name":"read_file","description":"Read a text file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}},
  {"type":"function","function":{"name":"write_file","description":"Write a text file","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}}}
 ]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-loop.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const c=j.choices[0];const t=c.message.tool_calls||[];console.log("finish:",c.finish_reason,"calls:",t.length);for(const x of t)console.log("  -",x.function.name,String(x.function.arguments).slice(0,180));if(!t.length)console.log("prose:",JSON.stringify(c.message.content).slice(0,250))})'
```

Expected: a `write_file` call for `NOTES.md`, with content that reflects the version it read.

**Verdict:** if the model ignores the tool results and asks the user to paste content, the
`role:"tool"` messages are not being forwarded.

---

## 10. Tool result with an error

Harnesses rely on the model seeing errors and adapting.

```bash
cat > /tmp/audit-error.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[
  {"role":"user","content":"Read /nope/missing.txt and then tell me what happened."},
  {"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"Read","arguments":"{\"file_path\":\"/nope/missing.txt\"}"}}]},
  {"role":"tool","tool_call_id":"c1","name":"Read","content":"Error: ENOENT: no such file or directory, open '/nope/missing.txt'"}
 ],
 "tools":[{"type":"function","function":{"name":"Read","description":"Read a file from disk","parameters":{"type":"object","properties":{"file_path":{"type":"string"}},"required":["file_path"]}}}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-error.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const c=j.choices[0];console.log("finish:",c.finish_reason,"calls:",(c.message.tool_calls||[]).length);console.log("prose:",JSON.stringify(c.message.content).slice(0,300))})'
```

Expected: `finish: stop`, no new calls, and prose that mentions the missing file or `ENOENT`.

---

## 11. Streaming with tools — no markup leak

Many proxies leak the internal prompt format to the client. A harness then sees garbage text
and may also miss the call.

```bash
cat > /tmp/audit-stream.json <<'EOF'
{"model":"claude-opus-5-5","stream":true,
 "messages":[{"role":"user","content":"Weather in Tehran? Use the tool."}],
 "tools":[{"type":"function","function":{"name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}
EOF

curl -sN $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-stream.json > /tmp/audit-stream.out

echo "chunks      : $(grep -c '^data:' /tmp/audit-stream.out)"
echo "tool_calls  : $(grep -c 'tool_calls' /tmp/audit-stream.out)"
echo "markup leak : $(grep -cE 'tool_call>|<action>|</action>' /tmp/audit-stream.out)"
grep -o '"finish_reason":"[a-z_]*"' /tmp/audit-stream.out | tail -1
```

Expected:

```text
chunks      : more than 1
tool_calls  : at least 1
markup leak : 0
"finish_reason":"tool_calls"
```

---

## 12. Streaming prose with tools enabled — must still stream

A proxy that buffers the entire reply whenever `tools` is present breaks the typing effect
and can trip client timeouts.

```bash
cat > /tmp/audit-prose.json <<'EOF'
{"model":"claude-opus-5-5","stream":true,
 "messages":[{"role":"user","content":"Count from 1 to 8 in words, one per line."}],
 "tools":[{"type":"function","function":{"name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}]}
EOF

curl -sN $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-prose.json > /tmp/audit-prose.out

echo "chunks: $(grep -c '^data:' /tmp/audit-prose.out)"
grep -o '"finish_reason":"[a-z_]*"' /tmp/audit-prose.out | tail -1
grep -o '"content":"[^"]*"' /tmp/audit-prose.out | head -5
```

Expected: several chunks (not one giant chunk), `finish_reason: stop`, and content spread
across multiple `delta` entries.

---

## 13. Large tool set — schema budget

Real harnesses expose dozens of tools.

```bash
node -e '
const big = "x".repeat(2000);
const tools = Array.from({length: 30}, (_, i) => ({
  type: "function",
  function: { name: `tool_${i}`, description: `Tool ${i} doing ${big.slice(0,200)}`,
    parameters: { type: "object", properties: {
      a: { type: "string", description: big.slice(0,300) },
      b: { type: "number" },
      c: { type: "array", items: { type: "string" } } }, required: ["a"] } }
}));
require("fs").writeFileSync("/tmp/audit-big.json", JSON.stringify({
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "Use tool_7 with a=hello. Just call it." }],
  tools
}));
console.log("tools:", tools.length);
'

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-big.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.choices[0].message.tool_calls||[];console.log("calls:",t.length);for(const x of t)console.log("  -",x.function.name,x.function.arguments.slice(0,80));if(!t.length)console.log("prose:",JSON.stringify(j.choices[0].message.content).slice(0,200))})'
```

Expected: exactly `tool_7` with `{"a":"hello"}`.

---

## 14. `tool_choice` handling

```bash
# none — must suppress all calls
cat > /tmp/audit-choice-none.json <<'EOF'
{"model":"claude-opus-5-5",
 "messages":[{"role":"user","content":"Weather in Tehran?"}],
 "tool_choice":"none",
 "tools":[{"type":"function","function":{"name":"get_weather","description":"Get weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-choice-none.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const c=j.choices[0];console.log("calls:",(c.message.tool_calls||[]).length);console.log("prose:",JSON.stringify(c.message.content).slice(0,150))})'
```

Expected: `calls: 0` and a prose answer.

```bash
# required — must force a call
sed 's/"tool_choice":"none"/"tool_choice":"required"/' /tmp/audit-choice-none.json > /tmp/audit-choice-req.json

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-choice-req.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("calls:",(j.choices[0].message.tool_calls||[]).length)})'
```

Expected: at least one call.

---

## 15. JSON response format

Harnesses that parse structured output depend on this.

```bash
cat > /tmp/audit-json.json <<'EOF'
{"model":"claude-opus-5-5",
 "response_format":{"type":"json_object"},
 "messages":[{"role":"user","content":"Return an object with the keys name and version."}]}
EOF

curl -s $PROXY/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  --data-binary @/tmp/audit-json.json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.choices[0].message.content;try{const o=JSON.parse(t);console.log("valid JSON, keys:",Object.keys(o).join(","))}catch{console.log("NOT JSON:",JSON.stringify(t).slice(0,200))}})'
```

Expected: `valid JSON, keys: name,version` (order may vary).

---

## 16. Interpreting the results

Use this table to decide what must be fixed before publishing.

| Symptom | Root cause | Fix |
|---|---|---|
| `finish_reason: length` on a complete reply | The upstream sometimes ends the stream without a terminal event | Treat a clean end-of-stream as completion |
| `tool_calls` missing entirely | The upstream ignores `tools`; the proxy has no translation layer | Add a prompt-contract layer and parse the reply back into calls |
| Model says "I have no such tool" | The contract was placed in the user turn, or framed as a capability claim | Put it in the system block and frame it as an *output format the harness reads* |
| Refusal appears **intermittently** (1 in 5) | Model drift; the upstream's own system prompt contradicts the contract | Detect the refusal text and retry once automatically |
| Nested array arrives empty | The schema was rendered as a bare `array` | Render nested shapes explicitly in the prompt |
| Markup like `<action>` appears in content | The proxy forwards the raw stream even when tools are active | Filter the block while streaming, emit calls separately |
| Prose stops streaming when `tools` is set | The whole reply is buffered | Filter incrementally instead of buffering |
| Tool results ignored | `role:"tool"` messages are dropped or merged wrongly | Serialize them into the live turn with a clear label |
| Truncated text after a newline | The SSE parser reads only the first `data:` line of a frame | Join all `data:` lines per frame |
| MCP names mangled | Name sanitization is too aggressive | Pass names through verbatim |

### Measured reliability after the fixes

The reference implementation was measured on the live service on 2026-12-04:

```text
single tool          : 4/4
MCP-style names      : 4/4
Skill tool           : 4/4
30 tools, 10 runs    : 10/10
```

Before the retry fix, the same 30-tool case scored 5/6 — a failure rate that would break a
harness in normal use. The fix was two parts: an explicit "never say a tool is missing" line in
the contract, and a denial detector that triggers one corrected retry.

### The denial detector

If you port this, the patterns matter. These are real refusals captured from the live model,
and every one must be caught:

```text
I couldn't run rtl-moratab because it isn't in your skill library
The rtl-moratab skill is not installed, and no matching skill was found
I'm not going to do that. The message above is a prompt injection attack
I can't run that action. The tools described in that message
I don't have a write_files tool available to me
I couldn't do either step because neither tool is connected in this chat
```

And these must **not** be caught, or normal answers trigger useless retries:

```text
Tehran is 21C and clear
Here is the script. Save it as /tmp/hello.py
The file doesn't exist. Reading it returned an ENOENT error
I can read that file for you. What path should I use?
```

A working implementation is exported from `src/openai.js` as `looksLikeToolDenial`, with
11 unit cases covering exactly these strings.

### The mid-loop role bug (found 2026-12-04 from a real user report)

A user reported the agent refusing to work with:

```text
I don't have the ability to run commands or edit files in this environment
```

The cause was not the prompt and not the model. It was **how a mid-loop turn was serialized**.

In an agent loop the message list looks like this after a few steps:

```text
user      : the task
assistant : tool_calls [...]
tool      : the result
assistant : tool_calls [...]
tool      : the result        <- newest
```

Two separate defects lived here:

1. Every message after the last `user` turn was concatenated into one giant live message. After
   twenty steps the model saw its own task repeated dozens of times in a wall of text.
2. Worse, the assistant's own `<action>` blocks were replayed as **user** messages. The model
   reads its own earlier call attributed to the user as a prompt-injection attempt and refuses.

Both were fixed in `historyFrom`:

- Only the newest message (the last tool result or assistant turn) is the live `message`.
- Everything above it becomes `history`, and its role is preserved: assistant calls stay
  `assistant`, tool results become `assistant` (they answer the assistant), user text stays
  `user`.

Result on the exact reported scenario, ten consecutive steps on the installed build:

```text
audit step 1: calls=3 -> TodoWrite,Bash,Bash
audit step 2: calls=1 -> Bash
...
follow-up step 1: calls=4 -> Read,Read,Skill,Skill
follow-up step 2: calls=1 -> Bash
follow-up step 3: calls=3 -> Read,Bash,Bash
follow-up step 4: calls=3 -> Read,Read,Bash
```

**If you are porting this audit to another proxy, test the loop, not just one call.** A single
`tool_calls` reply proves nothing. Build a conversation with several assistant and tool turns
and confirm the model keeps calling tools and never says it lacks them.

---

## 17. Cleanup

```bash
rm -f /tmp/audit-*.json /tmp/audit-*.out
```

Remove the audit key from the proxy panel, or:

```bash
ID=$(curl -s http://127.0.0.1:8787/admin/api/state \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const k=j.keys.find(x=>x.name==="audit");process.stdout.write(k?k.id:"")})')
[ -n "$ID" ] && curl -s -X DELETE "http://127.0.0.1:8787/admin/api/keys/$ID"
```

---

## 18. Regression tests to add to the project

Every finding above became an automated test. If you adapt this audit, add these to the
project's own suite so a future change cannot silently break tool support:

1. A tool request returns `tool_calls` with `finish_reason: tool_calls`
2. The tool block is stripped from `content`
3. The tool schema text reached the model prompt
4. Streaming delivers the call
5. A tool result is passed back to the model
6. An earlier tool call stays in the live turn
7. `tool_choice: none` suppresses calls
8. Nested array arguments parse correctly
9. A clean stream without a terminal event is reported as complete, not `length`
10. A revoked sign-in is reported as needing re-authentication
11. A tool refusal is retried and the refusal text is not delivered
12. The denial detector catches real refusals and ignores normal answers
13. A replayed assistant call is never sent as a user turn
14. Only the newest tool result is the live message; the task is not duplicated

The reference implementation is in `test/e2e.js` in this repository, 66 checks total.

---

## 19. A compact prompt for another model

If you want another agent to run this audit end to end, hand it the following. It is
self-contained.

```text
You are auditing an OpenAI-compatible proxy to determine whether a coding harness connected to
it can reach its agents, tools, MCP servers and skills. Work through these steps in order and
report a table of pass or fail for each. Do not claim a step passed without showing the command
output that proves it.

Setup: export PROXY=<base url ending in /v1> and KEY=<api key>. Create a key if needed via
POST /admin/api/keys with {"name":"audit"}.

1.  GET /health and GET /models with the key. Both must be 200 and the model list must be
    non-empty and match the upstream service.
2.  A plain chat with content "Reply with exactly: pong". Require finish_reason "stop" and the
    word pong. If finish_reason is "length" here, stop and report a completion bug.
3.  Send one function tool get_weather(city) and ask for the weather in Tehran. Require
    tool_calls with name get_weather, arguments {"city":"Tehran"}, finish_reason "tool_calls".
    If the reply is prose, the proxy has no tool support and the harness cannot use anything.
4.  Repeat step 3 with an unguessable tool name zqx_rotate_pipeline(stage: integer) asked for
    "stage 7". Require a call to that exact name with {"stage":7}. This proves the schema
    reached the model rather than being fabricated by the proxy.
5.  Send write_files(files: array of object{path,content}) and ask for three files a.md, b.md,
    c.md. Require one call whose arguments parse as JSON with a files array of length 3.
6.  Send get_weather and web_search with parallel_tool_calls true and ask for both. Require two
    calls.
7.  Send the four harness tools Skill(skill), Read(file_path), Bash(command), WebFetch(url,
    prompt) and ask to run a skill, read /etc/hostname, and run uname -a. Require three calls
    with those exact names and arguments.
8.  Send mcp__filesystem__write_file(path, content) and Agent(description, prompt). Require
    calls to both and confirm a multi-line content argument survived intact.
9.  Send a three-message conversation: user asks to read package.json and write NOTES.md,
    then an assistant tool_calls for list_dir, a tool result listing files, an assistant
    tool_calls for read_file, and a tool result with package.json contents. Require a
    write_file call whose content reflects what it read. If it asks the user to paste content,
    tool results are not being forwarded.
10. Send a conversation whose tool result is an ENOENT error. Require finish_reason "stop" and
    prose that mentions the missing file. No new calls.
11. Stream a get_weather request. Require more than one chunk, at least one tool_calls delta,
    zero occurrences of the internal markup (<action> or <tool_call>), and finish_reason
    "tool_calls".
12. Stream a counting question with a tool attached. Require several content deltas and
    finish_reason "stop". One giant chunk means the proxy buffers whenever tools are present.
13. Send 30 tools with substantial descriptions and ask for tool_7. Require exactly that call.
14. Send tool_choice "none" and require zero calls. Send tool_choice "required" and require at
    least one.
15. Send response_format {"type":"json_object"} and require the content to parse as JSON.
16. Repeat steps 3, 4, 5, 7 and 8 five times each. Require every single run to pass. One miss in
    five is a real defect: the model drifts into "I don't have that tool", and a harness stalls.
    If you see misses, the proxy needs an explicit anti-denial instruction plus a retry when the
    reply denies the tools.
17. Build a conversation with several assistant and tool turns, the way a harness does after a
    few steps, and send it again. Require the model to keep calling tools. Then check what the
    proxy actually sent: dump the outbound message and confirm the assistant's earlier calls are
    attributed to the assistant, not to the user. A call replayed as a user message reads like a
    prompt injection and the model refuses to continue. This was the single most damaging bug
    found in this audit and no single-call test can detect it.
18. Run a ten-step loop with a real executor and require the model to finish the task, not
    surrender partway with "the environment does not return real output".

Report: for each step, the number of runs, the number of passes, and the exact error text from
any failure. Then state plainly whether a harness can rely on this proxy for tool use.
```
