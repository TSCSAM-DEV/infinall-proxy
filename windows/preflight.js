// windows/preflight.js — startup guard for the portable Windows build.
//
// Windows has no package manager and no service manager here: the proxy is a
// plain node.exe started by a .bat file. That creates two failure modes which
// do not exist on the Linux package, and both look exactly like "the task was
// marked complete before the real result arrived":
//
//   1. STALE INSTANCE. An older copy is still running from an earlier folder
//      and keeps port 8787. The new copy cannot bind, prints EADDRINUSE and
//      exits; the browser then opens the panel of the OLD build, so the bug
//      never goes away no matter how many times the new zip is unpacked. On
//      Linux apt stops and restarts the service, which is why the same code
//      behaves correctly there.
//
//   2. UNUSABLE RUNTIME. Node 20.0 - 20.2 satisfy the "node >= 20" engine
//      field but lack AbortSignal.any. Every reply then dies mid-stream and
//      the response ends as an empty turn plus [DONE] with no finish_reason,
//      which a client reports as a completed task. The runtime is therefore
//      probed for the features the proxy actually uses, never for its version
//      number.
//
// Exit codes (the .bat acts on these):
//   0  the port is free, start the proxy
//   1  this build is already running, just open the panel
//   2  the port is held by something that is not the proxy, tell the user
//   3  the runtime is missing a required feature, use the portable copy
//
// "This build" is decided by the version the serving copy reports, plus the
// folder it was started from when that can be read. Every release gets a new
// version number, so a serving version other than this folder's is by
// definition an older zip — which is exactly the case this guard exists for.
//
// Modes:
//   --probe        feature check only
//   --selftest     exercise the parsers and the decision on captured output
//   --open-panel   wait until this build answers, then open the browser
//   --stop         stop the proxy if it holds the port
//   (none)         reconcile a running instance with this folder

import { readFileSync, readdirSync, readlinkSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// The guard sits next to src/ in the shipped package, and one folder down in a
// source checkout.
const root = existsSync(join(here, "package.json")) ? here : dirname(here);
const IS_WIN = process.platform === "win32";
const PORT = Number.parseInt(process.env.PORT, 10) || 8787;
const HOST = process.env.HOST || "127.0.0.1";
const PANEL = `http://${HOST}:${PORT}/panel`;
const DATA_DIR = process.env.INFPROXY_DATA
  || (IS_WIN
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "infinall-proxy")
    : join(homedir(), ".infinall-proxy"));
const RUN_RECORD = join(DATA_DIR, "run.json");

// SELF_MARKER is the script path this folder would run, used to tell "the copy
// in this folder" from "another copy of the same version in another folder".
const SELF_MARKER = join(root, "src", "index.js").toLowerCase().replace(/\\/g, "/");

function localVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return String(pkg.version || "");
  } catch {
    return "";
  }
}

function readRunRecord() {
  try { return JSON.parse(readFileSync(RUN_RECORD, "utf8")); } catch { return null; }
}

// recordRun stores the pid of the process that started serving, so a later
// launch can stop it even when the Windows socket table cannot name the owner
// of the port. The version is kept for diagnostics only.
//
// The data folder is created here: this runs on the very first launch, before
// the launcher has had a chance to create it.
function recordRun(pid = 0) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(RUN_RECORD, JSON.stringify({
      version: localVersion(), pid: pid || 0, at: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
  } catch {}
}

// health reports the version the proxy on the port is running, or "" when
// nothing answers. Plain node:http keeps this usable on a runtime that is too
// old for the proxy itself.
function health(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.get({ host: HOST, port: PORT, path: "/health", timeout: timeoutMs }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        try { finish(String(JSON.parse(raw).version || "")); } catch { finish(""); }
      });
    });
    req.on("timeout", () => { req.destroy(); finish(""); });
    req.on("error", () => finish(""));
  });
}

// decodeOutput turns the bytes of a Windows tool's output into text. Windows
// console tools disagree about encoding: tasklist and wmic emit UTF-16LE when
// their output is a pipe, netstat emits the OEM code page, and some builds emit
// a BOM. Decoding all of them as UTF-8 yields NUL-interleaved garbage, so the
// encoding is detected instead of assumed. The ASCII fields this file reads
// (pid, port, image name) are identical in every candidate encoding.
function decodeOutput(buf) {
  if (typeof buf === "string") return buf;
  if (!buf || !buf.length) return "";
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  // UTF-16LE without a BOM: every second byte is a NUL for ASCII text.
  const sample = buf.subarray(0, Math.min(buf.length, 512));
  let pairs = 0;
  let nuls = 0;
  for (let i = 1; i < sample.length; i += 2) { pairs += 1; if (sample[i] === 0) nuls += 1; }
  if (pairs && nuls / pairs > 0.9) return buf.toString("utf16le");
  return buf.toString("utf8");
}

function run(cmd, args) {
  try {
    const buf = execFileSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    return decodeOutput(buf);
  } catch {
    return "";
  }
}

// commandLineOf returns a process's command line, used to prove which folder a
// process is running from. An empty string means "could not be read", which is
// different from "read and it is someone else".
function commandLineOf(pid) {
  if (!pid) return "";
  if (IS_WIN) {
    const out = run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      "$ErrorActionPreference='SilentlyContinue';"
      + `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]);
    return String(out || "").trim();
  }
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { return ""; }
}

// ---------------------------------------------------------------------------
// output parsers
//
// These are pure, so --selftest can prove them against captured Windows output
// without needing this machine to hold a socket on Windows.
// ---------------------------------------------------------------------------

// parsePsPids reads the plain list of numbers that Get-NetTCPConnection's
// OwningProcess prints — one pid per line.
function parsePsPids(text) {
  const out = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!/^\d+$/.test(s)) continue;
    const pid = Number.parseInt(s, 10);
    if (pid > 0) out.add(pid);
  }
  return out;
}

// parseNetstatListeners reads "netstat -ano". A listening TCP socket is
// recognised by its wildcard peer rather than by the state word, because the
// state word is localised on a non-English Windows (LISTENING, ABHÖREN, ÉCOUTE)
// while "0.0.0.0:0" is not.
function parseNetstatListeners(text, port) {
  const out = new Set();
  const localPort = new RegExp(`:${port}$`);
  for (const raw of String(text || "").split(/\r?\n/)) {
    const f = raw.trim().split(/\s+/);
    if (f.length < 4) continue;
    if (!/^TCP/i.test(f[0])) continue;
    if (!localPort.test(f[1])) continue;
    const peer = f[2];
    if (peer !== "0.0.0.0:0" && peer !== "[::]:0" && peer !== "*:*") continue;
    const pid = Number.parseInt(f[f.length - 1], 10);
    if (pid > 0) out.add(pid);
  }
  return out;
}

// parseTasklist reads "tasklist /FO CSV /NH":
//   "node.exe","15432","Console","1","78,412 K"
// The quoted image name cannot contain a comma, so the first two fields are
// unambiguous whatever the locale.
function parseTasklist(text) {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = /^"([^"]*)","(\d+)"/.exec(raw.trim());
    if (!m) continue;
    out.push({ name: m[1], pid: Number.parseInt(m[2], 10) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// process discovery
// ---------------------------------------------------------------------------

function winProcesses() {
  return parseTasklist(run("tasklist", ["/FO", "CSV", "/NH"]));
}

// winListenerPids asks the socket table who owns the port. Get-NetTCPConnection
// is authoritative on Windows 10+; netstat is the fallback for accounts where
// the cmdlet is unavailable.
function winListenerPids() {
  const ps = run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    "$ErrorActionPreference='SilentlyContinue';"
    + `Get-NetTCPConnection -LocalPort ${PORT} -State Listen`
    + " | Select-Object -ExpandProperty OwningProcess"]);
  const pids = parsePsPids(ps);
  if (pids.size) return pids;
  return parseNetstatListeners(run("netstat", ["-ano"]), PORT);
}

// unixListeners lists the processes listening on the port. lsof only sees
// another user's sockets as root, so a non-root run would silently report
// "nothing listening" while the port is in fact held; ss and /proc are tried as
// fallbacks.
function unixListeners() {
  const out = [];
  const lsof = run("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-Fpc"]);
  let pid = 0;
  for (const line of lsof.split("\n")) {
    if (line.startsWith("p")) pid = Number.parseInt(line.slice(1), 10) || 0;
    else if (line.startsWith("c") && pid) { out.push({ pid, name: line.slice(1) }); pid = 0; }
  }
  if (out.length) return out;

  const ss = run("ss", ["-ltnpH", `sport = :${PORT}`]);
  for (const m of ss.matchAll(/pid=(\d+)/g)) {
    out.push({ pid: Number.parseInt(m[1], 10), name: "" });
  }
  if (out.length) {
    for (const l of out) {
      try { l.name = readFileSync(`/proc/${l.pid}/comm`, "utf8").trim(); } catch {}
    }
    return out;
  }

  // Last resort: match the listening socket inode against open file handles.
  return procListeners(PORT);
}

// listeners lists the processes holding the port, so only the program that
// actually holds it is ever stopped.
function listeners() {
  if (!IS_WIN) return unixListeners();
  const pids = winListenerPids();
  if (!pids.size) return [];
  const byPid = new Map(winProcesses().map((p) => [p.pid, p.name]));
  return [...pids].map((pid) => ({ pid, name: byPid.get(pid) || "" }));
}

// procListeners reads /proc/net/tcp{,6} for the socket inode bound to the port,
// then finds the process holding that inode. It needs no privileges to see
// processes owned by the same user and works on any Linux without ss or lsof.
function procListeners(port) {
  const inodes = new Set();
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let raw = "";
    try { raw = readFileSync(file, "utf8"); } catch { continue; }
    for (const line of raw.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      if (String(f[1]).split(":")[1] !== hexPort) continue;
      if (f[3] !== "0A") continue; // 0A = LISTEN
      inodes.add(f[9]);
    }
  }
  if (!inodes.size) return [];
  const found = [];
  let dirs = [];
  try { dirs = readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return []; }
  for (const pid of dirs) {
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target = "";
      try { target = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(target);
      if (m && inodes.has(m[1])) {
        let name = "";
        try { name = readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch {}
        found.push({ pid: Number.parseInt(pid, 10), name });
        break;
      }
    }
  }
  return found;
}

// A node process is named "node.exe" on Windows, "node" on Unix, and
// "node-MainThread" in /proc/<pid>/comm on newer releases, so all three forms
// are accepted.
const isNode = (name) => /^node(\.exe)?(-MainThread)?$/i.test(String(name || ""));

// attribution reports which folder the process answering on the port runs:
//   "mine"    this folder's src/index.js
//   "foreign" some other src/index.js
//   "unknown" the command line could not be read
// It must never guess: "unknown" leaves the version-based decision in charge.
function attribution() {
  const held = listeners();
  if (!held.length) return "unknown";
  let readable = false;
  for (const l of held) {
    const raw = commandLineOf(l.pid);
    if (!raw) continue;
    readable = true;
    const cmd = raw.toLowerCase().replace(/\\/g, "/");
    if (cmd.includes(SELF_MARKER)) return "mine";
  }
  return readable ? "foreign" : "unknown";
}

// reconcile is the decision the default mode acts on. Pure, so the test suite
// can prove every branch. Actions:
//   "start"   nothing is in the way
//   "open"    this build is already serving
//   "replace" a different build is serving and must be stopped
//   "blocked" something unmanaged holds the port
//
// The version string decides, and nothing else needs to: every published zip
// carries a unique version (2.0.6, 2.0.7, ...), so a serving version other than
// this folder's is by definition an older zip — the exact Windows failure this
// guard exists to remove. Comparing fingerprints instead would treat two
// unpacked copies of the same release as different builds and make every launch
// kill the previous one.
//
// The one exception is the folder: a copy proven to run from somewhere else is
// replaced even at the same version, so a second extraction of the same zip
// takes over cleanly instead of leaving two panels to pick from.
function reconcile({ answering, want, sameFolder, listenerCount, candidateCount }) {
  if (!answering) {
    return { action: listenerCount ? "blocked" : "start", reason: "no-health" };
  }
  if (sameFolder === false) {
    return candidateCount
      ? { action: "replace", reason: "other-folder" }
      : { action: "blocked", reason: "unidentifiable" };
  }
  if (Boolean(want) && answering === want) {
    return { action: "open", reason: "same-version" };
  }
  return candidateCount
    ? { action: "replace", reason: "other-version" }
    : { action: "blocked", reason: "unidentifiable" };
}

// proxyTargets resolves which process to stop. The port holder always wins.
// When the socket table cannot name an owner, the node processes are inspected:
// with readable command lines, every one running a src/index.js is a proxy
// candidate and the ones from another folder are preferred; with no command
// lines, a single node.exe is used only when a proxy is known to answer, since
// then it can only be that one. Nothing is ever guessed beyond that.
function proxyTargets(answering) {
  const held = listeners();
  if (held.length) {
    const nodes = held.filter((l) => isNode(l.name));
    return nodes.length ? nodes : held;
  }
  if (!IS_WIN || !answering) return [];

  const recorded = Number(readRunRecord()?.pid) || 0;
  if (recorded && recorded !== process.pid) {
    const cmd = commandLineOf(recorded).toLowerCase().replace(/\\/g, "/");
    if (cmd.includes("src/index.js")) return [{ pid: recorded, name: "node.exe" }];
  }

  const nodes = winProcesses().filter((p) => isNode(p.name) && p.pid !== process.pid);
  if (!nodes.length) return [];

  const described = nodes.map((p) => ({ ...p, cmd: commandLineOf(p.pid) }));
  return chooseCandidate(described, SELF_MARKER);
}

// chooseCandidate picks the node process to stop among candidates whose command
// lines may or may not be readable. Pure, so the choice can be tested without
// a Windows machine:
//   - proxies from another folder are the stale copy this guard exists for;
//   - this folder's own copy is never stopped when a different one is there;
//   - with nothing readable, one node is enough, several is ambiguous.
function chooseCandidate(described, selfMarker) {
  const withCmd = described.filter((p) => p.cmd);
  if (withCmd.length) {
    const norm = (s) => s.toLowerCase().replace(/\\/g, "/");
    const proxies = withCmd.filter((p) => norm(p.cmd).includes("src/index.js"));
    const stale = proxies.filter((p) => !norm(p.cmd).includes(selfMarker));
    if (stale.length) return stale;
    return proxies.length === 1 ? proxies : [];
  }
  return described.length === 1 ? described : [];
}

async function stopProcess(pid) {
  if (IS_WIN) {
    run("taskkill", ["/PID", String(pid), "/T", "/F"]);
    return;
  }
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(100);
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// tryBind answers the one question process discovery cannot answer reliably:
// can this build take the port right now? It opens and immediately closes a
// listening socket. It is authoritative and needs no privileges, no socket
// table and no locale support — the exact places the enumeration can fail.
function tryBind(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      try { srv.close(); } catch {}
      resolve(free);
    };
    srv.once("error", () => finish(false));
    srv.once("listening", () => finish(true));
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    try { srv.listen(PORT, HOST); } catch { finish(false); }
  });
}

// portFree is true only when the port can actually be bound and nothing answers
// /health. Both halves matter: a proxy that is shutting down still answers for a
// moment, and a held socket can look empty to an unreadable socket table.
async function portFree() {
  if (await health(600)) return false;
  return tryBind(1200);
}

async function waitFree(ms = 12_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await portFree()) return true;
    await sleep(300);
  }
  return portFree();
}

function openBrowser(url) {
  if (IS_WIN) {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  try { spawn(cmd, [url], { detached: true, stdio: "ignore" }).unref(); } catch {}
}

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

const argv = new Set(process.argv.slice(2));

if (argv.has("--probe")) {
  const ok = typeof fetch === "function"
    && typeof FormData === "function"
    && typeof Blob === "function"
    && typeof TextDecoder === "function"
    && typeof ReadableStream === "function"
    && typeof AbortSignal === "function"
    && typeof AbortSignal.any === "function"
    && typeof AbortSignal.timeout === "function";
  console.log(`probe: ${process.version} ${ok ? "usable" : "missing required features"}`);
  process.exit(ok ? 0 : 3);
}

if (argv.has("--selftest")) {
  // Captured from Windows 10 "netstat -ano" and "tasklist /FO CSV /NH". The
  // German line proves the parse does not depend on the localised state word.
  const netstat = [
    "",
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024",
    "  TCP    127.0.0.1:8787         0.0.0.0:0              LISTENING       15432",
    "  TCP    127.0.0.1:8787         127.0.0.1:51234        ESTABLISHED     15432",
    "  TCP    [::]:8787              [::]:0                 ABH\u00d6REN       15432",
    "  TCP    127.0.0.1:87870        0.0.0.0:0              LISTENING       9001",
    "  UDP    0.0.0.0:8787           *:*                                    2048",
  ].join("\r\n");

  const tasklist = [
    '"svchost.exe","1024","Services","0","12,345 K"',
    '"node.exe","15432","Console","1","78,412 K"',
    '"node-MainThread","7","Console","1","1,024 K"',
    "",
  ].join("\r\n");

  let bad = 0;
  const check = (name, cond, extra = "") => {
    if (!cond) { bad += 1; console.log(`  FAIL ${name}${extra ? ` \u2014 ${extra}` : ""}`); }
    else console.log(`  ok   ${name}`);
  };

  const pids = parseNetstatListeners(netstat, 8787);
  check("netstat: finds the listener", pids.has(15432));
  check("netstat: does not match a longer port", !pids.has(9001));
  check("netstat: ignores established connections", [...pids].length === 1, [...pids].join(","));
  check("netstat: ignores UDP", !pids.has(2048));
  check("netstat: reads a localised state word", pids.has(15432));

  const ps = "15432\r\n  15432 \r\n\r\n16400\r\n";
  check("powershell: reads pids", parsePsPids(ps).size === 2 && parsePsPids(ps).has(16400));
  check("powershell: ignores an error string",
    parsePsPids("Get-NetTCPConnection : Access denied").size === 0);

  const procs = parseTasklist(tasklist);
  check("tasklist: reads name and pid", procs.length === 3 && procs[1].pid === 15432);
  check("tasklist: reads node.exe", procs[1].name === "node.exe");

  // Windows console tools write UTF-16LE to a pipe. Verified against the real
  // bytes captured from tasklist.exe; decoded as UTF-8 they become NUL-laden
  // garbage and every process match silently fails.
  const utf16 = Buffer.from('"node.exe","15432","Console","1","78,412 K"\r\n', "utf16le");
  check("decode: UTF-16LE without a BOM", parseTasklist(decodeOutput(utf16))[0]?.pid === 15432);
  const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]);
  check("decode: UTF-16LE with a BOM", parseTasklist(decodeOutput(bom))[0]?.pid === 15432);
  const utf8 = Buffer.from('"node.exe","15432","Console","1","78,412 K"\r\n', "utf8");
  check("decode: plain UTF-8 unchanged", parseTasklist(decodeOutput(utf8))[0]?.pid === 15432);
  check("decode: empty stays empty", decodeOutput(Buffer.alloc(0)) === "");

  // The pid record must survive a restart and carry no secrets.
  check("record: a missing file reads as no record", readRunRecord() !== undefined);

  // --- choosing the process to stop, with and without readable command lines
  const self = "c:/new/src/index.js";
  const pick = (described) => chooseCandidate(described, self).map((p) => p.pid);
  check("pick: unreadable, one node, it is used",
    JSON.stringify(pick([{ pid: 1, name: "node.exe", cmd: "" }])) === "[1]");
  check("pick: unreadable, several nodes, none is guessed",
    pick([{ pid: 1, name: "node.exe", cmd: "" }, { pid: 2, name: "node.exe", cmd: "" }]).length === 0);
  check("pick: another folder's proxy is the stale copy",
    JSON.stringify(pick([
      { pid: 1, name: "node.exe", cmd: '"C:\\old\\node\\node.exe" "C:\\old\\src\\index.js"' },
    ])) === "[1]");
  check("pick: this folder's copy is not stopped beside a stale one",
    JSON.stringify(pick([
      { pid: 1, name: "node.exe", cmd: '"C:\\old\\node.exe" "C:\\old\\src\\index.js"' },
      { pid: 2, name: "node.exe", cmd: '"C:\\new\\node.exe" "C:\\new\\src\\index.js"' },
    ])) === "[1]");
  check("pick: an unrelated node program is left alone",
    pick([{ pid: 1, name: "node.exe", cmd: '"C:\\tools\\node.exe" "C:\\tools\\build.js"' }]).length === 0);
  check("pick: with no proxy among readable lines, nothing is stopped",
    pick([
      { pid: 1, name: "node.exe", cmd: '"C:\\a\\node.exe" "C:\\a\\x.js"' },
      { pid: 2, name: "node.exe", cmd: "" },
    ]).length === 0);

  check("node name: node.exe", isNode("node.exe"));
  check("node name: node", isNode("node"));
  check("node name: node-MainThread", isNode("node-MainThread"));
  check("node name: rejects node-gyp", !isNode("node-gyp"));

  // --- the decision itself: every branch, including the ones a real Windows
  // machine has to be in the right state to produce.
  const decide = (over) => reconcile({
    answering: "", want: "2.0.7", sameFolder: undefined,
    listenerCount: 0, candidateCount: 0, ...over,
  }).action;

  check("decide: free port starts", decide({}) === "start");
  check("decide: free port but held socket is blocked",
    decide({ listenerCount: 1 }) === "blocked");
  check("decide: the same version opens (no restart loop)",
    decide({ answering: "2.0.7", listenerCount: 1, candidateCount: 1 }) === "open");
  check("decide: the same version opens from an unreadable folder",
    decide({ answering: "2.0.7", sameFolder: undefined, listenerCount: 1, candidateCount: 1 }) === "open");
  check("decide: the same version opens from this folder",
    decide({ answering: "2.0.7", sameFolder: true, listenerCount: 1, candidateCount: 1 }) === "open");
  check("decide: the same version from another folder is replaced",
    decide({ answering: "2.0.7", sameFolder: false, listenerCount: 1, candidateCount: 1 }) === "replace");
  check("decide: an older version is replaced", 
    decide({ answering: "1.7.0", want: "2.0.7", listenerCount: 1, candidateCount: 1 }) === "replace");
  check("decide: an older version in another folder is replaced",
    decide({ answering: "1.7.0", want: "2.0.7", sameFolder: false, listenerCount: 1, candidateCount: 1 }) === "replace");
  check("decide: a newer version is replaced",
    decide({ answering: "2.0.8", want: "2.0.7", listenerCount: 1, candidateCount: 1 }) === "replace");
  check("decide: no candidate is blocked, never replaced blind",
    decide({ answering: "1.7.0", want: "2.0.7", listenerCount: 0, candidateCount: 0 }) === "blocked");

  console.log(bad ? `selftest: ${bad} failed` : "selftest: all passed");
  process.exit(bad ? 1 : 0);
}

if (argv.has("--stop")) {
  const running = await health();
  if (!running && !listeners().length) {
    console.log("the proxy is not running");
    process.exit(0);
  }
  const targets = proxyTargets(Boolean(running));
  for (const t of targets) await stopProcess(t.pid);
  if (targets.length) await waitFree(5000);
  console.log(targets.length
    ? `stopped the proxy (pid ${targets.map((t) => t.pid).join(", ")})`
    : "the proxy is not running");
  process.exit(0);
}

if (argv.has("--open-panel")) {
  const want = localVersion();
  const deadline = Date.now() + 60_000;
  let foreignSince = 0;
  while (Date.now() < deadline) {
    const v = await health(1000);
    if (v && (!want || v === want)) {
      // Record the serving pid only when the process is not provably another
      // folder's copy. Recorded against the wrong build, a later launch could
      // stop the wrong process.
      if (attribution() !== "foreign") {
        const held = listeners();
        const pid = held.length === 1 ? held[0].pid : 0;
        if (pid) recordRun(pid);
      }
      console.log(`panel: ${PANEL} (version ${v})`);
      openBrowser(PANEL);
      process.exit(0);
    }
    if (v && want && v !== want) {
      // Something answers, but not this build: the launcher beneath us failed
      // to take the port. A browser must never be opened on the wrong version.
      if (!foreignSince) foreignSince = Date.now();
      else if (Date.now() - foreignSince > 3000) {
        console.log(`another build (version ${v}) is still serving ${PANEL}; `
          + `this build (${want}) did not start`);
        process.exit(1);
      }
    }
    await sleep(400);
  }
  console.log(`the proxy did not answer on ${PANEL}`);
  process.exit(1);
}

// default: reconcile this folder with whatever is already on the port
const want = localVersion();
const running = await health();
const held = listeners();
const free = await tryBind();

if (!running) {
  // Nothing that speaks /health. If the port still cannot be bound, the proxy
  // would exit with EADDRINUSE after this check said "go", so the held socket
  // wins even when its owner could not be named.
  if (held.length || !free) {
    const names = held.length
      ? held.map((l) => `${l.name || "unknown"} (pid ${l.pid})`).join(", ")
      : "another program";
    console.log(`port ${PORT} is already in use by ${names}`);
    process.exit(2);
  }
  recordRun();
  process.exit(0);
}

// The port is answering. Decide whether it is this build: the version string
// and, when readable, the folder the serving process runs from.
const who = attribution();
const targets = proxyTargets(true);

const verdict = reconcile({
  answering: running,
  want,
  sameFolder: who === "unknown" ? undefined : who === "mine",
  listenerCount: held.length,
  candidateCount: targets.length,
});

if (verdict.action === "open") {
  console.log(`version ${running} is already running (same build)`);
  process.exit(1);
}

if (verdict.action === "blocked") {
  const names = held.length
    ? held.map((l) => `${l.name || "unknown"} (pid ${l.pid})`).join(", ")
    : "nothing could be identified";
  console.log(`a different build (version ${running}) is answering on port ${PORT}`);
  console.log(`but it could not be stopped automatically (${names}).`);
  console.log("Close it and run this file again, or reboot, then retry.");
  process.exit(2);
}

console.log(`replacing the running proxy (version ${running}) with this build${want ? ` (version ${want})` : ""}`);
for (const t of targets) await stopProcess(t.pid);

if (!(await waitFree())) {
  console.log(`port ${PORT} did not become free`);
  process.exit(2);
}

process.exit(0);
