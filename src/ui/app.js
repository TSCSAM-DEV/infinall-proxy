// Panel logic — vanilla ES module, no build step.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  data: null,
  view: "dashboard",
  addMode: "otp",
  otpSession: null,
  otpEmail: "",
  keyReveal: "",
};

const num = (n) => Number(n || 0).toLocaleString("en-US");
const pct = (n) => `${Math.round(n)}%`;

const VIEW_META = {
  dashboard: ["Dashboard", "Overall service and account health"],
  accounts: ["Accounts", "Add and manage your Infinall accounts"],
  keys: ["API keys", "Keys for the OpenAI-compatible endpoint"],
  models: ["Models", "Models available to your account"],
  logs: ["Logs", "Recent requests through the proxy"],
  settings: ["Settings", "Proxy behaviour and backup"],
  about: ["About", "Developer links and licence"],
};

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

async function api(path, opts = {}) {
  const res = await fetch(`/admin/api/${path}`, {
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 403 && data?.error?.code === "panel_local_only") {
    throw new Error("The panel is reachable only from this machine");
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

// ---------------------------------------------------------------------------
// toasts
// ---------------------------------------------------------------------------

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 4200);
}

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

function setView(name) {
  state.view = name;
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  $$(".view").forEach((v) => { v.hidden = v.id !== `view-${name}`; });
  const [title, sub] = VIEW_META[name] || ["", ""];
  $("#pageTitle").textContent = title;
  $("#pageSub").textContent = sub;
  if (name === "logs") loadLogs();
  if (name === "settings") { loadMemory(); loadChats(); }
}

// ---------------------------------------------------------------------------
// load + render
// ---------------------------------------------------------------------------

async function load() {
  const data = await api("state");
  state.data = data;
  renderAll();
  $("#conn").className = "conn ok";
  $("#connText").textContent = "Connected";
}

// refreshView reloads whatever the open view shows.
//
// The Refresh button used to call load() only, which fetches /state and redraws
// the dashboard, accounts, keys and models. The log table is filled from a
// different endpoint and was never redrawn, so new rows only appeared after a
// full page reload. Anything else that renders from its own endpoint has the
// same problem, so this is the one place that decides what to reload.
async function refreshView() {
  await load();
  if (state.view === "logs") await loadLogs();
  if (state.view === "settings") { await loadMemory(); await loadChats(); }
}

function renderAll() {
  const d = state.data;
  if (!d) return;
  $("#verText").textContent = `Version ${d.version}`;
  $("#badgeAccounts").textContent = num(d.accounts.length);
  $("#badgeAccounts").hidden = d.accounts.length === 0;

  renderDashboard();
  renderAccounts();
  renderKeys();
  renderModels();
  renderSettings();
  const av = $("#aboutVersion");
  if (av) av.textContent = `Version ${d.version}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function renderDashboard() {
  const d = state.data;
  const accounts = d.accounts;
  const enabled = accounts.filter((a) => a.enabled);
  const usable = enabled.filter((a) => !a.cooling);

  $("#stAccounts").textContent = num(usable.length);
  $("#stAccountsNote").textContent = accounts.length
    ? `${num(accounts.length - enabled.length)} disabled of ${num(accounts.length)}`
    : "No account connected";

  const t = d.usage.byDay[today()] || { requests: 0, failures: 0, tokens: 0 };
  $("#stRequests").textContent = num(t.requests);
  $("#stRequestsNote").textContent = `All time: ${num(d.usage.total.requests)}`;

  $("#stTokens").textContent = num(d.usage.total.tokens);
  const rate = t.requests ? (t.failures / t.requests) * 100 : 0;
  $("#stErrors").textContent = pct(rate);
  $("#stErrorsNote").textContent = `${num(t.failures)} errors in ${num(t.requests)} requests`;

  renderChart();
  renderHealth();
  renderQuick();
}

function renderChart() {
  const d = state.data;
  const days = [];
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(Date.now() - i * 86400_000);
    const key = dt.toISOString().slice(0, 10);
    days.push({
      key,
      label: names[dt.getDay()],
      value: d.usage.byDay[key]?.requests || 0,
    });
  }
  const max = Math.max(1, ...days.map((x) => x.value));
  $("#chartRange").textContent = `Busiest day: ${num(max)}`;
  $("#chart").innerHTML = days.map((x) => {
    const h = x.value ? Math.max(6, Math.round((x.value / max) * 100)) : 0;
    return `<div class="bar-wrap">
      <div class="bar-val">${x.value ? num(x.value) : ""}</div>
      <div class="bar ${x.value ? "" : "empty"}" style="height:${h}%"></div>
      <div class="bar-label">${x.label}</div>
    </div>`;
  }).join("");
}

function renderHealth() {
  const d = state.data;
  if (!d.accounts.length) {
    $("#health").innerHTML = `<div class="empty">No accounts to show.</div>`;
    return;
  }
  $("#health").innerHTML = d.accounts.map((a) => {
    let cls = "ok";
    let label = "Healthy";
    if (!a.enabled) { cls = "off"; label = "Disabled"; }
    else if (a.needsReauth) { cls = "err"; label = "Sign in again"; }
    else if (a.cooling) {
      const why = /busy|overload/i.test(a.cooldownReason || "") ? "Upstream busy"
        : /rate|429|too many/i.test(a.cooldownReason || "") ? "Rate limited"
        : /stall|timeout|empty|no output/i.test(a.cooldownReason || "") ? "No output"
        : "Cooling";
      cls = "warn";
      label = `${why} ${num(a.cooldownSeconds)}s`;
    }
    else if (a.lastError) { cls = "err"; label = "Last error"; }
    return `<div class="health-row">
      <span class="name">${escapeHtml(a.label || a.email || a.id)}</span>
      <span class="pill ${cls}">${label}</span>
    </div>`;
  }).join("");
}

function renderQuick() {
  const d = state.data;
  const base = `${d.baseUrl}/v1`;
  const key = state.keyReveal || "Create a key on the API keys page";
  $("#quick").innerHTML = `
    <div class="kv"><span class="k">Base URL</span><span class="v mono">${escapeHtml(base)}</span>
      <button class="btn small" data-copy="${escapeAttr(base)}">Copy</button></div>
    <div class="kv"><span class="k">API key</span><span class="v mono">${escapeHtml(key)}</span>
      <button class="btn small" data-copy="${escapeAttr(state.keyReveal || "")}">Copy</button></div>
    <div class="kv"><span class="k">Example request</span>
      <span class="v mono">curl ${escapeHtml(base)}/chat/completions -H "Authorization: Bearer KEY" -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'</span>
      <span></span></div>`;
}

function renderAccounts() {
  const d = state.data;
  const rows = d.accounts.map((a) => {
    let status = `<span class="pill ok">Active</span>`;
    if (!a.enabled) status = `<span class="pill off">Disabled</span>`;
    else if (a.needsReauth) status = `<span class="pill err" title="The refresh cookie was revoked. Use the One-time code tab to add this account again.">Sign in again</span>`;
    else if (a.cooling) {
      // Say why, not just that it is cooling: a busy upstream and an expired
      // token look identical to the operator otherwise.
      const why = /busy|overload/i.test(a.cooldownReason || "") ? "Upstream busy"
        : /rate|429|too many/i.test(a.cooldownReason || "") ? "Rate limited"
        : /stall|timeout|empty|no output/i.test(a.cooldownReason || "") ? "No output from upstream"
        : "Cooling";
      status = `<span class="pill warn" title="${escapeAttr(a.cooldownReason || "")}">${why} ${num(a.cooldownSeconds)}s</span>`;
    }
    else if (!a.hasToken) status = `<span class="pill err">No token</span>`;

    const err = a.lastError
      ? `<span class="mono" style="font-size:11px;color:#ffb4b4">${escapeHtml(a.lastError.slice(0, 70))}</span>`
      : `<span class="muted">—</span>`;

    return `<tr data-id="${a.id}">
      <td><div class="cell-name"><strong>${escapeHtml(a.label || a.email || "Unnamed")}</strong>
        <span>${escapeHtml(a.email || a.id)}</span></div></td>
      <td>${escapeHtml(a.plan || "—")}${a.primary ? ' <span class="tag">primary</span>' : ""}</td>
      <td>${status}</td>
      <td class="num">${num(a.stats?.requests || 0)}</td>
      <td>${err}</td>
      <td><div class="row-actions">
        <button class="btn small" data-act="test" data-id="${a.id}">Test</button>
        <button class="btn small" data-act="primary" data-id="${a.id}" ${a.primary ? "disabled" : ""}>Primary</button>
        <button class="btn small" data-act="toggle" data-id="${a.id}">${a.enabled ? "Disable" : "Enable"}</button>
        <button class="btn small danger" data-act="delete" data-id="${a.id}">Delete</button>
      </div></td>
    </tr>`;
  });

  $("#accountsTable tbody").innerHTML = rows.join("");
  $("#accountsEmpty").hidden = d.accounts.length > 0;
  $("#accountsTable").hidden = d.accounts.length === 0;
  $("#accountsCount").textContent = `${num(d.accounts.length)} account${d.accounts.length === 1 ? "" : "s"}`;
}

function renderKeys() {
  const d = state.data;
  const rows = d.keys.map((k) => `<tr>
    <td>${escapeHtml(k.name)}</td>
    <td class="mono">${escapeHtml(k.prefix)}…</td>
    <td class="num">${num(k.usage?.requests || 0)}</td>
    <td class="muted">${k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString("en-US") : "—"}</td>
    <td>${k.enabled ? '<span class="pill ok">Active</span>' : '<span class="pill off">Disabled</span>'}</td>
    <td><div class="row-actions">
      <button class="btn small" data-keyact="toggle" data-id="${k.id}">${k.enabled ? "Disable" : "Enable"}</button>
      <button class="btn small danger" data-keyact="delete" data-id="${k.id}">Delete</button>
    </div></td>
  </tr>`);
  $("#keysTable tbody").innerHTML = rows.join("");
  $("#keysEmpty").hidden = d.keys.length > 0;
  $("#keysTable").hidden = d.keys.length === 0;
}

function renderModels() {
  const d = state.data;
  const models = d.models || [];
  $("#modelsEmpty").hidden = models.length > 0;
  $("#models").innerHTML = models.map((m) => {
    const tags = [];
    if (m.reasoning) tags.push('<span class="tag reason">reasoning</span>');
    if (m.vision) tags.push('<span class="tag vision">vision</span>');
    if (m.locked) tags.push('<span class="tag locked">locked</span>');
    if (m.context) tags.push(`<span class="tag">${num(Math.round(m.context / 1000))}k</span>`);
    return `<div class="model">
      <span class="id mono">${escapeHtml(m.id)}</span>
      <span class="name">${escapeHtml(m.name || "")}</span>
      <div class="tags">${tags.join("")}</div>
    </div>`;
  }).join("");
  if (!models.length) {
    $("#models").innerHTML = "";
  }
}

function renderSettings() {
  const d = state.data;
  const f = $("#formSettings");
  f.defaultModel.value = d.settings.defaultModel || "auto";
  f.allowLocalWithoutKey.checked = !!d.settings.allowLocalWithoutKey;
  f.logBodies.checked = !!d.settings.logBodies;
  f.retryOtherAccounts.checked = !!d.settings.retryOtherAccounts;
}

async function loadChats() {
  const box = $("#chatList");
  if (!box) return;
  try {
    const { conversations } = await api("conversations");
    if (!conversations.length) {
      box.innerHTML = `<div class="empty">No chats on the upstream account.</div>`;
      return;
    }
    box.innerHTML = `<div class="health-row"><span class="name">${num(conversations.length)} chats</span>
      <span class="pill ok">${num(conversations.filter((c) => c.messageCount > 1).length)} with history</span></div>` +
      conversations.slice(0, 8).map((c) => `<div class="health-row">
        <span class="name">${escapeHtml(c.title.slice(0, 60) || "(untitled)")}</span>
        <span class="pill off">${num(c.messageCount)} msg</span>
      </div>`).join("");
  } catch (err) {
    box.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

async function loadMemory() {
  const box = $("#memoryList");
  if (!box) return;
  try {
    const { memories, autoClear } = await api("memory");
    if (!memories.length) {
      box.innerHTML = `<div class="empty">Empty${autoClear ? " — cleared automatically before every request" : ""}.</div>`;
      return;
    }
    box.innerHTML = memories.map((m) => `<div class="health-row">
      <span class="pill warn">${escapeHtml(m.category || "fact")}</span>
      <span class="name">${escapeHtml(String(m.content || "").slice(0, 140))}</span>
    </div>`).join("");
  } catch (err) {
    box.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

async function loadLogs() {
  try {
    const limit = Number($("#logLimit").value) || 100;
    const { logs } = await api(`logs?limit=${limit}`);
    const d = state.data;
    const byId = Object.fromEntries((d?.accounts || []).map((a) => [a.id, a.label || a.email]));
    $("#logsTable tbody").innerHTML = logs.map((l) => {
      // A silent stop is only diagnosable with the request shape: how many
      // messages, whether tools were attached, what the last turn was, and
      // whether the reply carried text or a call.
      const shape = [
        l.msgs !== undefined ? `${l.msgs} msg` : "",
        l.tools !== undefined ? `${l.tools} tools` : "",
        l.lastRole ? `last ${l.lastRole}` : "",
        l.toolMsgs ? "tool result" : "",
        l.calls !== undefined ? `${l.calls} call` : "",
        l.textLen !== undefined ? `${l.textLen} ch` : "",
      ].filter(Boolean).join(" · ");
      const detail = l.error || l.prompt || "";
      return `<tr>
      <td class="muted">${new Date(l.at).toLocaleTimeString("en-US")}</td>
      <td>${escapeHtml(byId[l.accountId] || "—")}</td>
      <td class="mono" style="font-size:11.5px">${escapeHtml(l.model || "—")}</td>
      <td class="num">${l.tokens ? num(l.tokens) : "—"}</td>
      <td>${l.truncated ? '<span class="pill warn">Cut short</span>' : l.ok ? '<span class="pill ok">OK</span>' : '<span class="pill err">Error</span>'}</td>
      <td class="muted" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
        ${escapeHtml(detail || shape)}</td>
    </tr>`;
    }).join("");
    $("#logsEmpty").hidden = logs.length > 0;
    $("#logsTable").hidden = logs.length === 0;
  } catch (err) {
    toast(err.message, "err");
  }
}

// ---------------------------------------------------------------------------
// escaping
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}
const escapeAttr = escapeHtml;

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

function bindNav() {
  $("#nav").addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item");
    if (btn) setView(btn.dataset.view);
  });
  document.addEventListener("click", (e) => {
    const go = e.target.closest("[data-goto]");
    if (go) setView(go.dataset.goto);
  });
}

function bindAddMode() {
  $("#addMode").addEventListener("click", (e) => {
    const b = e.target.closest(".seg-btn");
    if (!b) return;
    state.addMode = b.dataset.mode;
    $$(".seg-btn", $("#addMode")).forEach((x) => x.classList.toggle("active", x === b));
    $("#formOtp").hidden = state.addMode !== "otp";
    $("#formGoogle").hidden = state.addMode !== "google";
    $("#formPassword").hidden = state.addMode !== "password";
    // The session field is revealed by the Google button, not by the tab, so a
    // person who never clicks it is never asked for a token.
    if (state.addMode !== "google") hideGoogleSessionField();
  });
}

// bindGoogleForm drives the single Google button.
//
// What is possible, measured rather than assumed:
//
//   * Google's OAuth client belongs to Infinall and only accepts their origin.
//     A popup from this panel is closed with origin_mismatch, and a loopback
//     redirect is refused with redirect_uri_mismatch. So the credential cannot
//     be minted here.
//   * Their API answers no CORS header for our origin, and their app posts
//     nothing back to an opener. So the panel cannot read the session it
//     creates in the other tab.
//
// One click can therefore start the sign-in, but the session has to be carried
// back by the person doing it. That is what this button does: it opens the
// sign-in page, then asks for the one value that page stores, in a small field
// that appears only after the click. There is no separate "manual token" tab
// and no cookie juggling — the field takes whatever the browser has and the
// server sorts out which one it is.
function bindGoogleForm() {
  const form = $("#formGoogle");
  const btn = $("#btnGoogleSignIn");
  const hint = $("#googleHint");

  btn?.addEventListener("click", () => {
    // Open the real sign-in page. This is the only step Google accepts.
    window.open("https://app.infinall.ai/", "_blank", "noopener,noreferrer");
    hint.className = "hint";
    hint.textContent = "Sign in there with Google, then paste the session it gives you.";
    showGoogleSessionField();
  });

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const raw = String(form.session?.value || "").trim();
    if (!raw) {
      hint.className = "hint err";
      hint.textContent = "Paste the session first.";
      return;
    }
    // The field accepts either shape the upstream stores: a bare access token,
    // or a cookie string containing the refresh token. The server route is the
    // same one the other methods use, so a bad value is reported in one place.
    const looksLikeCookie = /infinall_session=|refresh_token=|[a-z_]+=[^;\s]+;/.test(raw);
    const payload = looksLikeCookie ? { cookies: raw } : { accessToken: raw };

    hint.className = "hint";
    hint.textContent = "Checking…";
    try {
      const res = await api("accounts/import", { method: "POST", body: payload });
      if (res.warning) toast(res.warning, "warn");
      else toast("Account added", "ok");
      form.reset();
      hint.textContent = "";
      hideGoogleSessionField();
      await load();
    } catch (err) {
      hint.className = "hint err";
      hint.textContent = err.message;
    }
  });
}

function showGoogleSessionField() {
  const box = $("#googleSession");
  if (box) box.hidden = false;
}

function hideGoogleSessionField() {
  const box = $("#googleSession");
  if (box) box.hidden = true;
}

function bindOtp() {
  const form = $("#formOtp");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#btnOtp");
    const hint = $("#otpHint");
    const email = form.email.value.trim();
    const label = form.label.value.trim();

    if (!state.otpSession) {
      btn.disabled = true;
      hint.className = "hint";
      hint.textContent = "Sending the code…";
      try {
        const res = await api("accounts/identify", { method: "POST", body: { email } });
        state.otpSession = res.sessionId;
        state.otpEmail = email;
        $("#otpStep2").hidden = false;
        btn.textContent = "Verify and add";
        hint.className = "hint ok";
        hint.textContent = `Code sent to ${res.maskedTarget || email}.`;
        form.code.focus();
      } catch (err) {
        hint.className = "hint err";
        hint.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
      return;
    }

    btn.disabled = true;
    hint.className = "hint";
    hint.textContent = "Verifying…";
    try {
      await api("accounts/verify", {
        method: "POST",
        body: {
          sessionId: state.otpSession,
          code: form.code.value.trim(),
          referralCode: form.referralCode.value.trim(),
          email: state.otpEmail,
          label,
        },
      });
      toast("Account added", "ok");
      resetOtp(form);
      await load();
    } catch (err) {
      hint.className = "hint err";
      hint.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

function resetOtp(form) {
  state.otpSession = null;
  state.otpEmail = "";
  form.reset();
  $("#otpStep2").hidden = true;
  $("#btnOtp").textContent = "Send code";
  $("#otpHint").textContent = "";
}

function bindPasswordForm() {
  const form = $("#formPassword");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const hint = $("#pwHint");
    hint.className = "hint";
    hint.textContent = "Signing in…";
    try {
      await api("accounts/login", {
        method: "POST",
        body: {
          email: form.email.value.trim(),
          password: form.password.value,
          label: form.email.value.trim(),
        },
      });
      toast("Account added", "ok");
      form.reset();
      hint.textContent = "";
      await load();
    } catch (err) {
      hint.className = "hint err";
      hint.textContent = err.message;
    }
  });
}

function bindAccountActions() {
  $("#accountsTable").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const { act, id } = btn.dataset;
    btn.disabled = true;
    try {
      if (act === "test") {
        const r = await api(`accounts/${id}/test`, { method: "POST" });
        const plan = r.me?.plan ? `plan ${r.me.plan}` : "healthy";
        toast(`Account answered; ${plan}`, "ok");
      } else if (act === "primary") {
        await api(`accounts/${id}`, { method: "PATCH", body: { primary: true } });
      } else if (act === "toggle") {
        const acc = state.data.accounts.find((a) => a.id === id);
        await api(`accounts/${id}`, { method: "PATCH", body: { enabled: !acc.enabled } });
      } else if (act === "delete") {
        if (!confirm("Delete this account?")) return;
        await api(`accounts/${id}`, { method: "DELETE" });
        toast("Account deleted", "ok");
      }
      await load();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });
}

function bindKeys() {
  $("#formKey").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      const res = await api("keys", {
        method: "POST",
        body: { name: form.name.value.trim(), rpm: Number(form.rpm.value) || 0 },
      });
      state.keyReveal = res.key;
      $("#keyValue").textContent = res.key;
      $("#keyReveal").hidden = false;
      form.reset();
      await load();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("#btnCopyKey").addEventListener("click", () => copy($("#keyValue").textContent));

  $("#keysTable").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-keyact]");
    if (!btn) return;
    const { keyact, id } = btn.dataset;
    try {
      if (keyact === "toggle") {
        const k = state.data.keys.find((x) => x.id === id);
        await api(`keys/${id}`, { method: "PATCH", body: { enabled: !k.enabled } });
      } else if (keyact === "delete") {
        if (!confirm("Delete this key?")) return;
        await api(`keys/${id}`, { method: "DELETE" });
      }
      await load();
    } catch (err) {
      toast(err.message, "err");
    }
  });
}

function bindMisc() {
  $("#btnRefresh").addEventListener("click", async () => {
    try { await refreshView(); toast("Refreshed"); } catch (err) { toast(err.message, "err"); }
  });

  $("#btnReloadModels").addEventListener("click", async () => {
    const btn = $("#btnReloadModels");
    btn.disabled = true;
    try {
      await api("models/refresh", { method: "POST" });
      await load();
      toast("Model list updated", "ok");
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });

  $("#logLimit").addEventListener("change", loadLogs);

  $("#btnClearMemory").addEventListener("click", async () => {
    const btn = $("#btnClearMemory");
    btn.disabled = true;
    try {
      const r = await api("memory", { method: "DELETE" });
      toast(r.removed ? `Cleared ${r.removed} fact${r.removed === 1 ? "" : "s"}` : "Nothing to clear", "ok");
      await loadMemory();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });

  $("#btnPruneChats").addEventListener("click", async () => {
    if (!confirm("Delete every upstream chat except the ones this proxy keeps?")) return;
    const btn = $("#btnPruneChats");
    btn.disabled = true;
    try {
      const r = await api("conversations", { method: "DELETE" });
      toast(r.removed ? `Deleted ${r.removed} chat${r.removed === 1 ? "" : "s"}` : "Nothing to delete", "ok");
      await loadChats();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });

  $("#formSettings").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const hint = $("#settingsHint");
    try {
      await api("settings", {
        method: "PATCH",
        body: {
          defaultModel: f.defaultModel.value.trim() || "auto",
          allowLocalWithoutKey: f.allowLocalWithoutKey.checked,
          logBodies: f.logBodies.checked,
          retryOtherAccounts: f.retryOtherAccounts.checked,
        },
      });
      hint.className = "hint ok";
      hint.textContent = "Saved";
      await load();
    } catch (err) {
      hint.className = "hint err";
      hint.textContent = err.message;
    }
  });

  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-copy]");
    if (c && c.dataset.copy) copy(c.dataset.copy);
  });
}

async function copy(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied", "ok");
  } catch {
    toast("Copy failed", "err");
  }
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function boot() {
  try {
    $("#app").hidden = false;
    await load();
    setView(state.view);
    setInterval(() => {
      if (document.visibilityState === "visible") refreshView().catch(() => {});
    }, 30_000);
  } catch (err) {
    $("#conn").className = "conn bad";
    $("#connText").textContent = "Disconnected";
    $("#app").hidden = false;
  }
}

bindNav();
bindAddMode();
bindOtp();
bindGoogleForm();
bindPasswordForm();
bindAccountActions();
bindKeys();
bindMisc();
boot();
