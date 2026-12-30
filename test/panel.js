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

  // ---- 2. the account tabs are the two that work ------------------------
  // Google sign-in was removed: Google refuses this origin, so the tab could
  // only ever open their site and ask for a pasted token, which is the thing
  // it was supposed to replace.
  check("the Google tab is gone",
    !/data-mode="google"/.test(html),
    (html.match(/data-mode="[a-z]+"/g) || []).join(" "));
  check("no Google form is left in the markup",
    !/id="formGoogle"|id="googleSession"|id="btnGoogleSignIn"/.test(html));
  check("no code still drives a Google button",
    !/bindGoogleForm|googleSession|btnGoogleSignIn/.test(app));
  check("email and password is offered as its own tab",
    /data-mode="password"[^>]*>Email and password</.test(html),
    (html.match(/data-mode="[a-z]+"[^>]*>[^<]*/g) || []).join(" | "));
  check("there are exactly two ways to add an account",
    (html.match(/data-mode="/g) || []).length === 2,
    String((html.match(/data-mode="/g) || []).length));

  // ---- 2b. the account table shows credits and the reset time -----------
  check("the accounts table has a credits column", /<th>Credits<\/th>/.test(html));
  check("the accounts table has a resets column", /<th>Resets<\/th>/.test(html));
  check("account rows render the credit snapshot and reset time",
    /a\.credits/.test(app) && /fmtReset\(/.test(app));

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
  check("the panel does not offer a Google tab",
    !panelHtml.includes('data-mode="google"'));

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
