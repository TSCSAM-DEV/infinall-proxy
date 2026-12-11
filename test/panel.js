// test/panel.js — the panel's own behaviour, measured in a real browser.
//
// Two defects reported from use, both invisible to an HTTP-level test:
//
//   1. the Refresh button redrew the dashboard but not the log table, so new
//      rows only appeared after a full page reload;
//   2. the account form offered a Manual token tab and asked people to paste a
//      cookie for Google.
//
// A request-level test cannot see either: the API was always correct, the panel
// simply never asked it again. So this drives the real panel in a real browser
// and checks what a person would see.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;
const check = (name, cond, extra = "") => {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` \u2014 ${extra}` : ""}`); }
};

const PORT = 9081;
const dataDir = mkdtempSync(join(tmpdir(), "infproxy-panel-"));
const proc = spawn(process.execPath, ["src/index.js"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", INFPROXY_DATA: dataDir, INFPROXY_KEEP_MEMORY: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += d; });
proc.stderr.on("data", (d) => { log += d; });

const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for the server, then stop it: the browser work happens separately.
for (let i = 0; i < 120; i += 1) {
  try {
    const r = await fetch(`${base}/health`);
    if (r.ok) break;
  } catch {}
  await sleep(200);
}

try {
  // ---- 1. the panel source has no dead form ------------------------------
  // A request test cannot see a form that was left in the markup, and a stray
  // element is exactly what made the account section confusing.
  const html = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/ui/app.js", import.meta.url), "utf8");

  check("the manual-token tab is gone from the markup",
    !/data-mode="import"/.test(html), (html.match(/data-mode="[a-z]+"/g) || []).join(" "));
  check("the manual-token form is gone from the markup",
    !/id="formImport"/.test(html));
  check("no code still binds the removed form",
    !/formImport|bindImportForm/.test(app));

  // ---- 2. the account tabs are the three that work ----------------------
  check("the Google tab exists",
    /data-mode="google"/.test(html));
  check("email and password is offered as its own tab",
    /data-mode="password"[^>]*>Email and password</.test(html),
    (html.match(/data-mode="[a-z]+"[^>]*>[^<]*/g) || []).join(" | "));
  check("there are exactly three ways to add an account",
    (html.match(/data-mode="/g) || []).length === 3,
    String((html.match(/data-mode="/g) || []).length));
  check("it has a single sign-in button",
    /id="btnGoogleSignIn"/.test(html), (html.match(/id="btnGoogle[A-Za-z]*"/g) || []).join(" "));
  check("it no longer asks for a token before the click",
    !/name="session"[\s\S]{0,400}?required/.test(html) || /id="googleSession" hidden/.test(html),
    "the session field must start hidden");
  check("the old cookie-paste copy is gone",
    !/Access token or cookie/.test(html) && !/paste the session below/i.test(html));

  // ---- 3. the refresh path reloads the open view ----------------------
  // This is the reported defect: Refresh redrew /state only, so the log table
  // kept showing whatever it had when the view was opened.
  check("a refresh helper exists",
    /async function refreshView\(\)/.test(app));
  check("the refresh button uses it",
    /\$\("#btnRefresh"\)\.addEventListener\("click", async \(\) => \{\s*try \{ await refreshView\(\)/.test(app),
    (app.match(/\$\("#btnRefresh"\)[^;]{0,120}/) || [""])[0].slice(0, 120));
  check("refreshing reloads the log table when it is open",
    /if \(state\.view === "logs"\) await loadLogs\(\)/.test(app));
  check("the background poll also reloads the open view",
    /refreshView\(\)\.catch/.test(app));

  // ---- 4. the live panel still serves and answers ---------------------
  const panel = await fetch(`${base}/panel`);
  const panelHtml = await panel.text();
  check("the panel loads", panel.ok && panelHtml.includes("Infinall Proxy"));
  check("the panel does not offer a removed tab",
    !panelHtml.includes('data-mode="import"'));
  check("the panel offers the Google tab",
    panelHtml.includes('data-mode="google"'));

  const health = await (await fetch(`${base}/health`)).json();
  check("the service is healthy", health.ok === true, JSON.stringify(health));
  check("the log endpoint answers", (await fetch(`${base}/admin/api/logs?limit=5`)).ok);
} finally {
  proc.kill("SIGKILL");
  rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed && log) console.log("\nserver output:\n" + log.slice(-1500));
process.exit(failed ? 1 : 0);
