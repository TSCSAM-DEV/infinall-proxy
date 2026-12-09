// src/openai.js — OpenAI-compatible surface over the infinall chat service.
//
// The upstream protocol is not token-by-token: it starts a run and then streams
// an event log. Plain-string data frames carry assistant text; typed frames
// carry thinking, search, sources, model routing and credits. This module
// flattens all of that into chat.completion / chat.completion.chunk objects.

import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import {
  UpstreamError, buildChatForm, startRun, streamRun, fetchModels, fetchChatSettings,
} from "./upstream.js";
import {
  buildToolPrompt, buildJsonPrompt, workspaceHint, parseToolCalls, openAiToolCalls,
  assistantTextForHistory, toolResultText, functionTools, toolChoice,
  makeToolFilter,
} from "./tools.js";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export const textOf = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : ""))
      .join("");
  }
  return "";
};

const hex = (n = 12) => randomBytes(n).toString("hex");
const nowSec = () => Math.floor(Date.now() / 1000);
const estimateTokens = (s) => Math.max(1, Math.ceil(String(s || "").length / 4));
// Estimating from a character count avoids allocating a throwaway string the
// size of the whole request just to measure it.
export const estimateChars = (chars) => Math.max(1, Math.ceil((chars || 0) / 4));

// firstUserText returns the first user message in the list, which is the
// stable basis for a conversation title.
function firstUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    if (m?.role === "user") {
      const t = textOf(m.content).trim();
      if (t) return t.slice(0, 120);
    }
  }
  return "";
}

// conversationKey decides which upstream conversation a request belongs to.
//
// The upstream keeps one conversation per id: sending a known id appends to it
// instead of creating a new chat. Without a stable id every request becomes a
// fresh conversation in the user's Infinall sidebar, which is what turned a
// working harness into hundreds of one-message chats.
//
// Order of preference:
//   1. an id the caller supplied (conversation_id, metadata, or the OpenAI
//      `user` field, which harnesses reuse per session)
//   2. a stable id derived from the client's API key, so one harness maps to
//      one conversation and the history stays in a single place
//   3. a hash of the first user message, for stateless callers
export function conversationKey(body, accountId, keyId = "") {
  const given =
    body?.conversation_id ||
    body?.metadata?.conversation_id ||
    (typeof body?.user === "string" && body.user.trim() ? body.user.trim() : "");
  if (given) return createHash("sha256").update(`c|${accountId}|${given}`).digest("hex").slice(0, 32);

  // A harness sends no conversation id, but every request carries the same API
  // key. Deriving the id from the key keeps one client in one conversation
  // instead of creating a chat per message.
  if (keyId) return createHash("sha256").update(`k|${accountId}|${keyId}`).digest("hex").slice(0, 32);

  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    if (m?.role === "user") {
      const t = textOf(m.content).trim();
      if (t) return createHash("sha256").update(`c|${accountId}|${t.slice(0, 4000)}`).digest("hex").slice(0, 32);
    }
  }
  return hex(16);
}

// ---------------------------------------------------------------------------
// model catalog
// ---------------------------------------------------------------------------

let catalog = { at: 0, models: [], access: null };

const FALLBACK_MODELS = [
  { id: "auto", name: "Auto", context: 200000, reasoning: true },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", context: 200000, reasoning: true },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", context: 200000, reasoning: true },
  { id: "gpt-6.2-astra", name: "GPT 6.2 Astra", context: 200000, reasoning: true },
  { id: "gpt-6.2-sol", name: "GPT 6.2 Sol", context: 200000, reasoning: true },
];

function normalizeModel(m) {
  const id = String(m?.id || "").trim();
  if (!id) return null;
  return {
    id,
    name: String(m.name || id),
    description: String(m.description || ""),
    context: Number(m.context_window || m.contextWindow || m.max_input_tokens || 0) || 0,
    output: Number(m.max_output_tokens || m.maxOutputTokens || 0) || 0,
    reasoning: Boolean(m.reasoning ?? m.supports_reasoning),
    vision: Boolean(m.vision ?? m.supports_images),
    locked: Boolean(m.locked),
    credits: m.credits ?? null,
    raw: m,
  };
}

export async function loadCatalog(account, { force = false, ttlMs = 5 * 60_000 } = {}) {
  if (!force && catalog.models.length && Date.now() - catalog.at < ttlMs) return catalog;
  const data = await fetchModels(account);
  const models = Array.isArray(data.models) ? data.models.map(normalizeModel).filter(Boolean) : [];
  catalog = {
    at: Date.now(),
    models: models.length ? models : catalog.models,
    access: data.access ?? catalog.access,
    council: data.council ?? null,
  };
  return catalog;
}

export function catalogSnapshot() {
  return catalog;
}

export function openaiModelList() {
  const models = catalog.models.length ? catalog.models : FALLBACK_MODELS;
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: "infinall",
      permission: [],
      root: m.id,
      parent: null,
      context_window: m.context || undefined,
      max_output_tokens: m.output || undefined,
      capabilities: { reasoning: !!m.reasoning, vision: !!m.vision },
    })),
  };
}

export function resolveModel(requested) {
  const models = catalog.models.length ? catalog.models : FALLBACK_MODELS;
  const want = String(requested || "").trim();
  if (!want) return config.defaultModel;
  const exact = models.find((m) => m.id === want);
  if (exact) return exact.id;
  const lower = want.toLowerCase();
  const ci = models.find((m) => m.id.toLowerCase() === lower);
  if (ci) return ci.id;
  // Accept display names ("Claude Opus 5.5") from clients that paste them.
  const byName = models.find((m) => m.name.toLowerCase() === lower);
  if (byName) return byName.id;
  const loose = models.find((m) => m.id.toLowerCase().includes(lower) || lower.includes(m.id.toLowerCase()));
  if (loose) return loose.id;
  return want; // let upstream decide; it may accept aliases we do not know
}

// ---------------------------------------------------------------------------
// request translation
// ---------------------------------------------------------------------------

const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

function decodeDataUrl(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!m) return null;
  const mime = m[1] || "image/png";
  const data = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
  return { mime, data };
}

async function collectFiles(body) {
  const files = [];
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const last = msgs[msgs.length - 1];
  const parts = Array.isArray(last?.content) ? last.content : [];
  let i = 0;
  for (const p of parts) {
    if (p?.type !== "image_url") continue;
    const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
    if (!url) continue;
    let buf = null;
    let mime = "image/png";
    if (url.startsWith("data:")) {
      const d = decodeDataUrl(url);
      if (d) { buf = d.data; mime = d.mime; }
    } else if (/^https?:\/\//.test(url)) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        if (r.ok) {
          const ab = await r.arrayBuffer();
          if (ab.byteLength <= MAX_IMAGE_BYTES) {
            buf = Buffer.from(ab);
            mime = r.headers.get("content-type") || mime;
          }
        }
      } catch {}
    }
    if (!buf || buf.length > MAX_IMAGE_BYTES) continue;
    const ext = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : mime.includes("gif") ? "gif" : "png";
    files.push({ blob: new Blob([buf], { type: mime }), name: `image-${++i}.${ext}` });
  }
  return files;
}

// historyFrom maps the message list into the {role, content, pinned} rows the
// service keeps. System/developer messages are folded into the first user turn
// because the upstream chat has no separate system slot.
export function historyFrom(body) {
  // The names the caller advertised; a failed tool result lists them so the
  // model can correct a wrong name instead of repeating it.
  const availableNames = functionTools(body).map((t) => t.name);
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  if (!msgs.length) return { history: [], message: "", system: "" };

  const system = msgs.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n\n").trim();
  const rest = msgs.filter((m) => m.role !== "system" && m.role !== "developer");

  // Last user message becomes `message`; everything before it is history.
  // A trailing run of tool results also has to become the message, because the
  // upstream has no way to attach them to the turn that requested them.
  let lastUser = -1;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (rest[i].role === "user") { lastUser = i; break; }
  }
  if (lastUser < 0) {
    return { history: [], message: system || "", system };
  }

  // A heavy project grows without bound: a coding agent appends a tool result
  // per step, and a single file dump can be hundreds of kilobytes. Sending all
  // of it made the upstream take a minute or more, then answer briefly or not at
  // all — the "timeout or any error instead of an answer" symptom. The history
  // is therefore capped, newest first: the recent turns are what the model
  // needs, and the older ones only add latency.
  //
  // Each entry is also clipped, because one enormous tool result is enough to
  // blow the budget on its own. The clipping keeps the head and the tail of a
  // result: the beginning usually says what it is, and the end carries the error
  // or the last lines of a file.
  //
  // The budget is a byte budget, not a character budget. The upstream rejects a
  // body over 512 KiB outright (measured: 524288 bytes answers 413 "That
  // request body is too large"), and a Persian or emoji-heavy entry costs two to
  // four bytes per character. Counting characters therefore let a payload pass
  // the budget and still be refused upstream, which is one of the ways a heavy
  // project produced an error instead of an answer.
  const MAX_HISTORY_CHARS = Number.parseInt(process.env.INFPROXY_MAX_HISTORY_CHARS, 10) || 400_000;
  const MAX_ENTRY_CHARS = Math.min(
    Number.parseInt(process.env.INFPROXY_MAX_ENTRY_CHARS, 10) || 40_000,
    MAX_HISTORY_CHARS,
  );

  // The ceiling the upstream enforces, minus room for the tool contract, the
  // system block and the multipart framing that travel in the same body.
  const UPSTREAM_BODY_CEILING = 512 * 1024;
  const BODY_HEADROOM = 64 * 1024;

  const bytes = (s) => Buffer.byteLength(String(s || ""), "utf8");

  const clip = (text, limit = MAX_ENTRY_CHARS) => {
    if (text.length <= limit) return text;
    const head = Math.floor(limit * 0.7);
    const tailPart = limit - head;
    const dropped = text.length - limit;
    return `${text.slice(0, head)}\n\n[... ${dropped} characters omitted by the proxy ...]\n\n${text.slice(-tailPart)}`;
  };

  const history = [];
  for (let i = 0; i < lastUser; i++) {
    const m = rest[i];
    let content = "";
    let role = "user";
    if (m.role === "tool") {
      content = toolResultText(m, availableNames).trim();
      // A tool result answers the assistant, so it must not be attributed to
      // the user; otherwise the model reads its own output as a new order.
      role = "assistant";
    } else if (m.role === "assistant") {
      content = assistantTextForHistory(m);
      role = "assistant";
    } else {
      content = textOf(m.content).trim();
      role = "user";
    }
    if (!content) continue;
    history.push({ role, content: clip(content), pinned: false });
  }

  // Everything from the last user turn onward is the live message, including
  // any tool results the harness appended after it.
  //
  // In an agent loop the last user message stays at the top of the list while
  // the harness appends assistant calls and tool results underneath. Treating
  // that whole run as one message builds a wall of text that grows with every
  // iteration; after twenty calls the model sees the task repeated dozens of
  // times and starts answering "I cannot run commands here". Only the newest
  // turn is the live message, and the rest becomes history, which the upstream
  // compresses on its own.
  //
  // A parallel tool call produces a *run* of tool results with nothing between
  // them. Splitting that run would deliver only the last result and hand the
  // others over as history, where they answer nothing; the model then reports
  // the other calls as failed or missing. The whole trailing run stays together
  // as the live message.
  const tail = rest.slice(lastUser).map((m) => {
    if (m.role === "tool") return { kind: "tool", text: toolResultText(m, availableNames) };
    if (m.role === "assistant") return { kind: "assistant", text: assistantTextForHistory(m) };
    return { kind: "user", text: textOf(m.content) };
  }).filter((e) => e.text && e.text.trim());

  let liveStart = tail.length - 1;
  while (liveStart > 0 && !tail[liveStart].text.trim()) liveStart -= 1;
  // Walk back over a contiguous block of tool results so a parallel batch is
  // never cut in half.
  while (liveStart > 0 && tail[liveStart].kind === "tool" && tail[liveStart - 1].kind === "tool") {
    liveStart -= 1;
  }
  // When the live turn is a batch of tool results, the assistant call that
  // produced them belongs with it, or the results have no visible request.
  if (tail[liveStart]?.kind === "tool" && liveStart > 0 && tail[liveStart - 1].kind === "assistant") {
    liveStart -= 1;
  }

  // A heavy project grows without bound: a coding agent appends a tool result
  // per step, and a single file dump can be hundreds of kilobytes. Sending all
  // of it made the upstream take a minute or more, then answer briefly or not at
  // all — the "timeout or any error instead of an answer" symptom. The history
  // is therefore capped, newest first: the recent turns are what the model
  // needs, and the older ones only add latency.
  //
  // Each entry is also clipped, because one enormous tool result is enough to
  // blow the budget on its own. The clipping keeps the head and the tail of a
  // result: the beginning usually says what it is, and the end carries the error
  // or the last lines of a file.
  const live = clip(tail.slice(liveStart).map((e) => e.text).join("\n\n"), MAX_HISTORY_CHARS);
  // Budget in bytes, so a multi-byte payload cannot pass the check and then be
  // refused by the upstream.
  const ceiling = Math.max(64_000, UPSTREAM_BODY_CEILING - BODY_HEADROOM);
  let budget = Math.min(MAX_HISTORY_CHARS, ceiling) - bytes(live);
  const kept = [];
  for (let i = liveStart - 1; i >= 0; i--) {
    const text = tail[i].text.trim();
    if (!text) continue;
    const clipped = clip(text);
    const cost = bytes(clipped);
    if (cost > budget) break;
    budget -= cost;
    // A tool result answers the assistant, so it is attributed to the assistant
    // and never to the user; replayed as user text it reads like an injection.
    const role = tail[i].kind === "user" ? "user" : "assistant";
    kept.unshift({ role, content: clipped, pinned: false });
  }
  history.push(...kept);

  // The loop above already capped each entry; the total has to be capped too,
  // because a long agent run produces hundreds of them. The newest turns are
  // the ones the model needs, so the budget is spent from the end backwards.
  const capped = [];
  let remaining = budget;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    const cost = bytes(entry.content);
    if (cost > remaining) break;
    remaining -= cost;
    capped.unshift(entry);
  }
  history.length = 0;
  history.push(...capped);

  // A mid-loop turn carries only a tool result. Without the original request
  // nearby, the model sees a message labelled as system instructions that
  // contains a call tag and an unexplained result, and reads it as an
  // injection attempt: "the actions format isn't how I actually work". The
  // task is therefore restated in the live message whenever the turn is a
  // continuation rather than a fresh user message.
  const task = (() => {
    for (let i = rest.length - 1; i >= 0; i--) {
      if (rest[i].role === "user") {
        const t = textOf(rest[i].content).trim();
        if (t) return t;
      }
    }
    return "";
  })();
  const hasToolResult = tail.some((e) => e.kind === "tool");
  const message = hasToolResult && task
    ? `[Task you are working on]\n${task}\n\n[Latest step]\n${live}`
    : live;

  return { history, message, system };
}

// The upstream has no separate system slot, so instructions ride at the top of
// the message behind an explicit marker. The tool contract has to live inside
// that block: a model told about tools in the user turn tends to answer "I do
// not have that tool", while the same text under system instructions is obeyed.
export function composeMessage({ system, message, extra = "" }) {
  const instructions = [extra, system].filter(Boolean).join("\n\n");
  if (!instructions) return message;
  return `[System instructions]\n${instructions}\n\n[User]\n${message}`;
}

// trimToBodyCeiling drops the oldest history entries until the assembled body
// fits under the upstream's 512 KiB limit.
//
// The per-request history budget cannot do this alone: the tool contract, the
// system block and the live message are added after it, and their size depends
// on the harness rather than on the conversation. Without this final check a
// request could pass every earlier budget and still be refused with 413, which
// is one of the ways a heavy project got an error instead of an answer.
export const UPSTREAM_BODY_CEILING = 512 * 1024;
const BODY_SAFETY_MARGIN = 48 * 1024;

export function trimToBodyCeiling(history, { extra = "", system = "", message = "", files = [] } = {}) {
  const bytes = (s) => Buffer.byteLength(String(s || ""), "utf8");
  // Multipart framing, boundary strings and the other small form fields.
  const FRAMING = 2_048;
  const fileBytes = files.reduce((n, f) => n + (f?.blob?.size || 0), 0);
  const fixed = bytes(composeMessage({ system, message, extra })) + fileBytes + FRAMING;
  const limit = UPSTREAM_BODY_CEILING - BODY_SAFETY_MARGIN;

  // JSON encoding escapes quotes and backslashes, so the serialised history is
  // larger than the sum of its parts; measuring the whole array is exact.
  let dropped = 0;
  while (history.length && fixed + bytes(JSON.stringify(history)) > limit) {
    history.shift();
    dropped += 1;
  }
  if (dropped) {
    // Say so in the live message. A model that silently loses its early steps
    // re-does them or claims it never saw them; one line of context prevents
    // both, and it is visible to whoever reads the reply. It goes first, since
    // it describes the part of the conversation that is now missing.
    history.unshift({
      role: "assistant",
      content: `[... ${dropped} older history entries were dropped by the proxy so the request fits the service limit ...]`,
      pinned: false,
    });
  }
  return { dropped };
}

export function optionsFrom(body) {
  const opts = {
    webSearch: false,
    thinking: false,
    effort: "",
  };
  // OpenAI has no field for these; accept common extensions and the
  // infinall-specific ones so callers can turn them on deliberately.
  if (body?.web_search === true || body?.webSearch === true) opts.webSearch = true;
  if (Array.isArray(body?.tools) && body.tools.some((t) => t?.type === "web_search" || t?.type === "web_search_preview")) {
    opts.webSearch = true;
  }
  const reasoning = body?.reasoning_effort || body?.reasoning?.effort || body?.thinking_effort;
  if (reasoning) {
    opts.thinking = true;
    opts.effort = ["low", "medium", "high"].includes(String(reasoning)) ? String(reasoning) : "medium";
  }
  if (body?.thinking === true) opts.thinking = true;
  return opts;
}

// ---------------------------------------------------------------------------
// streaming bridge
// ---------------------------------------------------------------------------

function chunkBase(id, created, model) {
  return { id, object: "chat.completion.chunk", created, model };
}

function deltaChunk(id, created, model, delta, finish = null) {
  return {
    ...chunkBase(id, created, model),
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

// runChat drives one upstream run and hands events to `emit`. It returns a
// summary: text, reasoning, routed model, credits, and whether it completed.
export async function runChat({ account, body, model, signal, emit, onActivity, onStart, keyId = "", _retry = false }) {
  const { history, message: userMessage, system } = historyFrom(body);
  if (!userMessage.trim()) throw new UpstreamError("messages must contain a user message", { status: 400, kind: "input" });

  // The upstream has no tool protocol, so the contract is taught in the prompt
  // and the reply is parsed back into tool_calls below.
  const toolPrompt = buildToolPrompt(body);
  const jsonPrompt = buildJsonPrompt(body);
  const cwdPrompt = workspaceHint(body);
  const extra = [toolPrompt, cwdPrompt, jsonPrompt].filter(Boolean).join("\n\n");
  const message = composeMessage({ system, message: userMessage, extra });

  const opts = optionsFrom(body);
  const files = await collectFiles(body);
  const conversationId = conversationKey(body, account.id, keyId);

  // The upstream refuses a body over 512 KiB with HTTP 413 "That request body is
  // too large" — measured, not guessed. The history budget above already stays
  // under it, but the tool contract and the system block are added afterwards
  // and a harness with sixty tools writes a contract of its own size. If the
  // assembled body is still too big, the oldest history entries are dropped
  // rather than sending a request that is certain to be refused.
  trimToBodyCeiling(history, { extra, system, message: userMessage, files });

  // `message` was composed before the trim, so it still carries the untrimmed
  // history-free text; it only needs recomposing if the trim added its notice.
  // The notice lives in `history`, not in the message, so nothing to redo here.

  const form = buildChatForm({
    message,
    model,
    history,
    conversationId,
    // The title is only read when the conversation is first created. Using the
    // first user message keeps it stable for the life of the conversation
    // instead of renaming it on every request.
    title: body?.title || firstUserText(body) || userMessage,
    timeZone: body?.time_zone || body?.timezone || "UTC",
    webSearch: opts.webSearch,
    thinking: opts.thinking,
    effort: opts.effort,
    files,
  });

  const runId = await startRun(account, form, { signal });
  onStart?.({ runId });

  let text = "";
  let reasoning = "";
  let routedModel = model;
  let credits = 0;
  let completed = false;
  let sawRunEnd = false;
  let failure = null;
  let failureCode = "";
  const sources = [];

  // With tools in play the reply may contain a call block, so the raw stream
  // cannot be forwarded verbatim: the markup would leak to the client as text.
  // A filter forwards ordinary prose immediately and drops only the block.
  const wantsTools = functionTools(body).length > 0 && toolChoice(body).mode !== "none";
  const filter = wantsTools && emit ? makeToolFilter(emit) : null;

  const streamOutcome = await streamRun(account, runId, {
    signal,
    onEvent: (ev) => {
      if (typeof ev === "string") {
        // The service streams plain text as the assistant's answer.
        if (!ev) return;
        text += ev;
        if (filter) filter.push(ev);
        else emit?.({ type: "text", text: ev });
        return;
      }
      if (!ev || typeof ev !== "object") return;
      switch (ev.type) {
        case "thinking":
          if (ev.text) {
            reasoning += ev.text;
            emit?.({ type: "reasoning", text: String(ev.text) });
          }
          break;
        case "model":
          if (ev.model) {
            routedModel = String(ev.model);
            emit?.({ type: "model", model: routedModel });
          }
          break;
        case "credits":
          credits = Number(ev.used) || credits;
          emit?.({ type: "credits", credits });
          break;
        case "sources":
          if (Array.isArray(ev.sources)) {
            sources.push(...ev.sources);
            emit?.({ type: "sources", sources: ev.sources });
          }
          break;
        case "status":
        case "activity":
        case "todo":
        case "questions":
        case "research":
        case "search":
          onActivity?.(ev);
          emit?.({ type: "activity", event: ev });
          break;
        case "error": {
          const msg = String(ev.message || "the reply failed upstream");
          failure = msg;
          // "All AI models are busy" is the service telling us to try another
          // account, not a broken request. Retrying the same one wastes the
          // caller's time, so it is tagged for immediate failover.
          failureCode = /busy|overloaded|try again|rate.?limit/i.test(msg)
            ? "upstream_busy"
            : "";
          break;
        }
        case "run_end": {
          sawRunEnd = true;
          // The service uses several values here: done and completed mean the
          // run finished on its own. Anything else — interrupted, cancelled,
          // stopped, failed, or a status this proxy has never seen — means the
          // answer was cut short. Treating an unknown status as success is what
          // made a truncated run look finished: the harness received
          // finish_reason "stop" and stopped, with nothing in the log.
          const status = String(ev.status || "").toLowerCase();
          const finished = status === "done" || status === "completed" || status === "";
          completed = finished;
          if (!finished && !failure) {
            failureCode = "upstream_truncated";
            failure = `the reply was cut short upstream (${status || "no status"})`;
          }
          return true;
        }
        default:
          break;
      }
      return false;
    },
  });

  // Flush whatever prose the filter still holds once the run has ended.
  filter?.end();

  // The caller went away. Returning normally here made the server treat an
  // abandoned request as a finished one: it held the account's concurrency slot
  // and the upstream run kept going for nobody. A distinct error lets the
  // caller drop the run and free the slot at once.
  if (streamOutcome?.aborted || signal?.aborted) {
    throw new UpstreamError("the caller went away", {
      status: 499, code: "client_gone", kind: "client", retryable: false,
    });
  }

  // A run that ends with no text, no tool call and no error is not an empty
  // answer: the service opened a run, sent a context and a model event, then
  // closed without producing anything. Reporting success here leaves the
  // caller with a blank reply and no explanation, so it is treated as a
  // failure the pool can fail over from.
  if (!failure && !text.trim() && !reasoning.trim()) {
    throw new UpstreamError("the service returned an empty reply", {
      status: 502, code: "upstream_empty", kind: "upstream", retryable: true,
    });
  }

  if (failure && !text) {
    throw new UpstreamError(failure, {
      // A busy upstream is reported as 429 so the pool applies a short rate
      // cooldown and the request moves to the next account immediately.
      status: failureCode === "upstream_busy" ? 429 : 502,
      code: failureCode,
      kind: failureCode === "upstream_busy" ? "rate" : "upstream",
      retryable: true,
    });
  }

  // A run that was cut short after producing text is not a finished answer.
  // The partial text is still worth returning, but the finish reason has to say
  // it was truncated, or the harness treats the fragment as the whole result
  // and moves on. That is the "stopped mid-task with no log" symptom.
  const truncated = failureCode === "upstream_truncated";

  // The service is not consistent about the closing event: some runs end with
  // a typed run_end, others just stop after [DONE]. A stream that finished
  // without an error or an explicit interruption is a complete answer, so a
  // harness never sees a false "length" truncation.
  if (!sawRunEnd && !failure) completed = true;

  // Turn the taught format back into real tool calls. Streaming clients get
  // the calls through emit once the run ends, since a call is only known to be
  // complete when its closing tag has arrived.
  const parsed = wantsTools ? parseToolCalls(text) : { calls: [], text };

  // A model that was given tools sometimes answers "I have no such tool" and
  // improvises. For a harness that is worse than an error, because the agent
  // loop silently stalls. A refusal earns a corrected retry, and the retry is
  // repeated once more because the drift rate on the live service is high.
  const denial = wantsTools && !parsed.calls.length && looksLikeToolDenial(parsed.text);
  const required = toolChoice(body).mode === "required";
  const maxRetries = denial ? 2 : required ? 1 : 0;
  let attempt = Number(_retry) || 0;
  while (attempt < maxRetries && !signal?.aborted) {
    attempt += 1;
    const retry = await runChat({
      account,
      body,
      model,
      signal,
      emit: null,          // prose from a discarded attempt is never delivered
      onActivity,
      onStart: null,
      _retry: attempt,
    });
    if (retry.toolCalls.length || !looksLikeToolDenial(retry.text)) return retry;
  }

  return {
    runId,
    text: parsed.text,
    rawText: text,
    toolCalls: parsed.calls,
    reasoning,
    model: routedModel,
    credits,
    completed,
    truncated,
    truncationReason: truncated ? failure : "",
    sources,
    conversationId,
  };
}

// looksLikeToolDenial spots the failure mode where the model refuses to use a
// tool it was given. Measured on the live service, roughly one reply in five
// drifts into "that skill is not installed" or "I cannot access tools", so a
// corrected retry is worth the tokens: for a harness a missed call stalls the
// whole agent loop. The patterns below were written against real outputs.
export function looksLikeToolDenial(text) {
  const t = String(text || "").toLowerCase();
  if (!t) return false;
  // A reply that actually issued a call is never a denial. A refusal may still
  // *quote* the tag while explaining why it will not use it, so the check needs
  // the closing tag too, not just the opener.
  if (t.includes("</action>") || t.includes("</tool_call>")) return false;

  // The subject test has to cover Persian too: a harness that talks to the
  // model in Persian gets Persian refusals, and an English-only detector never
  // fires for them, so the retry never happens.
  const subject = /(tool|function|mcp|plugin|skill|action|agent|injection|ابزار|اسکیل|مهارت|تابع|اکشن|ایجنت|پلاگین|دسترس)/.test(t);
  if (!subject) return false;

  const denial = [
    /\b(don't|do not|doesn't|does not|couldn't|could not|cannot|can't|won't|will not|unable)\b[^.]{0,60}\b(access|run|use|call|invoke|execute|perform|do)\b/,
    // "I can't run that action", "I cannot perform this tool call" and similar.
    /\b(can't|cannot|couldn't|won't|unable to|not able to)\b[^.]{0,40}\b(run|perform|execute|invoke|call|use)\b[^.]{0,40}\b(action|tool|function|command|skill)\b/,
    /\b(don't|do not|doesn't|does not)\s+(have|possess|support)\b[^.]{0,40}\b(tool|function|skill|action|agent|access)\b/,
    /\b(not|isn't|aren't|is not|are not)\s+(installed|available|connected|set up|configured|present|in your|in the|part of)\b/,
    /\bno\s+(such|matching|available)\s+(tool|skill|function|action|agent)\b/,
    /\b(prompt injection|not going to do that|refuse)\b/,
    /\b(neither|none of)\b[^.]{0,40}\b(tool|function|skill|action)\b/,
    /\b(lack|missing)\b[^.]{0,30}\b(tool|function|skill|access)\b/,
    // "that is only text in a prompt", "the system message describes ... but"
    /\b(only|just)\s+(text|words|a description|instructions?)\b[^.]{0,40}\b(prompt|message|format)\b/,
    /\b(system message|system prompt)\b[^.]{0,60}\b(describes|mentions|says|claims|but)\b[^.]{0,40}\b(no|not|can't|cannot)\b/,
    /\bhave no (tools|access|ability)\b/,

    // Persian refusals. These are the ones that actually occur when the user
    // writes to the model in Persian: "در دسترس نیست", "دسترسی ندارم",
    // "نصب نشده", and the pattern where the model lists a different toolset.
    /در\s*دسترس(\s*(من|این\s*گفتگو|شما))?\s*نیست/,
    /دسترسی\s*(به|ندارم)/,
    /نمی\s*توانم[^.]{0,60}(اجرا|استفاده|صدا|فراخوانی|دسترسی|انجام)/,
    /(نصب|فعال|موجود)\s*نشده/,
    /(در|جزو)\s*(فهرست|لیست)[^.]{0,30}(نیست|وجود\s*ندارد)/,
    /ابزار(ها|های)?[^.]{0,40}(فقط|تنها)\s*(این|همین)/,
    /اسکیل[^.]{0,30}(وجود\s*ندارد|در\s*دسترس|نصب\s*نیست)/,
  ];
  return denial.some((re) => re.test(t));
}

export function chatCompletionObject({ id, model, text, reasoning, credits, finish = "stop", promptChars = 0, toolCalls = [] }) {
  const message = { role: "assistant", content: text || (toolCalls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = openAiToolCalls(toolCalls);
  const promptTokens = estimateChars(promptChars);
  const completionTokens = estimateTokens(text || JSON.stringify(toolCalls || []));
  return {
    id,
    object: "chat.completion",
    created: nowSec(),
    model,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : finish }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      estimated: true,
      infinall_credits: credits || 0,
    },
  };
}

export { chunkBase, deltaChunk, nowSec, estimateTokens, hex };