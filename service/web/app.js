// CarrierBots web inbox. Plain JavaScript, no libraries, nothing from other sites.
// Every piece of mail is put on the page as text (textContent), never as HTML.
"use strict";

const app = document.getElementById("app");
const state = { me: null, inbox: null, view: "inbox", box: "held", messages: [], open: null, openMsg: null, domains: null };

// --- small helpers -----------------------------------------------------------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty answer */
  }
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || `Something went wrong (${res.status}).`);
    err.status = res.status;
    err.code = data.error && data.error.code;
    throw err;
  }
  return data;
}

function toast(text) {
  const t = h("div", { class: "toast", role: "status" }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function longWhen(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function failed(e) {
  if (e.status === 401) return showSignIn();
  toast(e.message);
}

// --- signing in --------------------------------------------------------------
function showSignIn(error) {
  document.getElementById("who").hidden = true;
  const email = h("input", { type: "email", id: "email", name: "email", required: true, autocomplete: "email", placeholder: "you@example.com" });
  const msg = h("p", { class: error ? "msg err" : "msg", role: "alert" }, error || "");
  const btn = h("button", { class: "btn blue", type: "submit" }, "Email me a sign-in link");
  const form = h(
    "form",
    {
      class: "panel",
      onsubmit: async (ev) => {
        ev.preventDefault();
        btn.disabled = true;
        msg.className = "msg";
        msg.textContent = "Sending…";
        try {
          await api("POST", "/web/login", { email: email.value.trim() });
          app.replaceChildren(
            h(
              "div",
              { class: "signin" },
              h(
                "div",
                { class: "panel" },
                h("h1", {}, "Check your email"),
                h("p", {}, `If ${email.value.trim()} has a CarrierBots account, a sign-in link is on its way. It works once, for 15 minutes.`),
                h("p", {}, "No email after a few minutes? Check your spam folder, or try again."),
                h("button", { class: "btn line", type: "button", onclick: () => showSignIn() }, "Back"),
              ),
            ),
          );
        } catch (e) {
          msg.className = "msg err";
          msg.textContent = e.message;
          btn.disabled = false;
        }
      },
    },
    h("h1", {}, "Your agents' mail"),
    h("p", {}, "See what your AI agents sent and received, approve their mail, or pause them. We'll email you a link to sign in: no password needed."),
    h("label", { for: "email" }, "Your email address"),
    email,
    btn,
    msg,
  );
  app.replaceChildren(h("div", { class: "signin" }, form));
  email.focus();
}

async function finishSignIn(token) {
  history.replaceState(null, "", "/inbox");
  try {
    await api("POST", "/web/login/finish", { token });
    await load();
  } catch (e) {
    showSignIn(e.message);
  }
}

// --- the inbox -----------------------------------------------------------------
async function load() {
  try {
    state.me = await api("GET", "/web/me");
  } catch (e) {
    if (e.status === 401) return showSignIn();
    app.replaceChildren(h("p", { class: "center" }, e.message));
    return;
  }
  document.getElementById("who-email").textContent = state.me.email;
  document.getElementById("who").hidden = false;
  const keep = state.inbox && state.me.inboxes.find((i) => i.id === state.inbox.id);
  state.inbox = keep || state.me.inboxes[0] || null;
  if (state.inbox && !keep) state.box = state.inbox.waiting ? "held" : "in";
  render();
  if (state.inbox) await loadMessages();
}

async function loadMessages() {
  const id = state.inbox.id;
  try {
    const r = await api("GET", `/web/inboxes/${encodeURIComponent(id)}/messages?box=${state.box}`);
    if (!state.inbox || state.inbox.id !== id) return;
    state.messages = r.messages;
  } catch (e) {
    return failed(e);
  }
  renderList();
  // On a wide screen, open the newest message so the reader isn't empty.
  if (!state.open && state.messages.length && matchMedia("(min-width: 1100px)").matches) openMessage(state.messages[0].id);
}

async function openMessage(id) {
  state.open = id;
  state.openMsg = null;
  renderList();
  try {
    state.openMsg = await api("GET", `/web/inboxes/${encodeURIComponent(state.inbox.id)}/messages/${encodeURIComponent(id)}`);
  } catch (e) {
    return failed(e);
  }
  renderReader();
}

function pickInbox(i) {
  state.view = "inbox";
  state.inbox = i;
  state.box = i.waiting ? "held" : "in";
  state.messages = [];
  state.open = null;
  state.openMsg = null;
  render();
  loadMessages();
}

function statusText(i) {
  if (i.status === "paused") return i.paused_by === "you" ? "Paused by you" : "Paused by us";
  return "Active";
}

function renderSide() {
  const items = state.me.inboxes.map((i) =>
    h(
      "li",
      {},
      h(
        "button",
        { type: "button", "aria-current": state.view === "inbox" && state.inbox && state.inbox.id === i.id ? "true" : "false", onclick: () => pickInbox(i) },
        h("span", { class: "addr" }, i.address),
        h(
          "span",
          { class: "sub" },
          i.waiting ? h("span", { class: "badge" }, `${i.waiting} waiting`) : null,
          i.status === "paused" ? h("span", { class: "badge grey" }, "Paused") : null,
          `${i.usage.sent} of ${i.usage.limit} sent today`,
        ),
      ),
    ),
  );
  return h(
    "nav",
    { class: "side", "aria-label": "Your agents" },
    h("h2", {}, "Your agents"),
    items.length ? h("ul", { class: "agents" }, items) : h("p", { class: "note" }, "No agents yet. Run npx carrierbots setup to make one."),
    h("h2", { class: "gap" }, "Settings"),
    h(
      "ul",
      { class: "agents" },
      h("li", {}, h("button", { type: "button", "aria-current": state.view === "domains" ? "true" : "false", onclick: showDomains }, h("span", { class: "addr" }, "Your own domain"), h("span", { class: "sub" }, "Addresses like agent@yourcompany.com"))),
    ),
    state.me.unconfirmed.length
      ? h("p", { class: "note" }, `Waiting for you to confirm (use the link in the email we sent): ${state.me.unconfirmed.join(", ")}`)
      : null,
  );
}

async function changeSetting(key, value, input) {
  input.disabled = true;
  try {
    const card = await api("PUT", `/web/inboxes/${encodeURIComponent(state.inbox.id)}/settings`, { [key]: value });
    updateCard(card);
    toast("Saved.");
  } catch (e) {
    input.checked = !value;
    failed(e);
  } finally {
    input.disabled = false;
  }
}

function updateCard(card) {
  const i = state.me.inboxes.findIndex((x) => x.id === card.id);
  if (i >= 0) state.me.inboxes[i] = card;
  if (state.inbox && state.inbox.id === card.id) state.inbox = card;
  render();
  renderList();
}

async function pauseOrResume() {
  const i = state.inbox;
  const pausing = i.status !== "paused";
  if (pausing && !confirm(`Pause ${i.address}? It stops sending mail until you resume it. It still receives mail.`)) return;
  try {
    updateCard(await api("POST", `/web/inboxes/${encodeURIComponent(i.id)}/${pausing ? "pause" : "resume"}`, {}));
    toast(pausing ? "Paused. It can't send mail now." : "Resumed. It can send mail again.");
  } catch (e) {
    failed(e);
  }
}

async function deleteInbox() {
  const i = state.inbox;
  const typed = prompt(`Delete ${i.address} and all its mail? This can't be undone, and the address is never given to anyone else.\n\nType the address to confirm:`);
  if (typed === null) return;
  if (typed.trim().toLowerCase() !== i.address.toLowerCase()) return toast("The address didn't match. Nothing was deleted.");
  try {
    await api("DELETE", `/web/inboxes/${encodeURIComponent(i.id)}`, {});
    state.inbox = null;
    toast(`Deleted ${i.address}.`);
    await load();
  } catch (e) {
    failed(e);
  }
}

function render() {
  if (!state.me) return;
  if (state.view === "domains") return renderDomains();
  const i = state.inbox;
  if (!i) {
    app.replaceChildren(
      h("div", { class: "shell" }, renderSide(), h("section", { class: "content" }, h("div", { class: "banner" }, "You have no agents on CarrierBots yet."))),
    );
    return;
  }
  const hold = h("input", { type: "checkbox", checked: i.hold_outgoing, onchange: (ev) => changeSetting("hold_outgoing", ev.target.checked, ev.target) });
  const line = h("input", { type: "checkbox", checked: i.disclosure_line, onchange: (ev) => changeSetting("disclosure_line", ev.target.checked, ev.target) });
  const tab = (box, label) =>
    h(
      "button",
      {
        type: "button",
        role: "tab",
        "aria-selected": state.box === box ? "true" : "false",
        onclick: () => {
          state.box = box;
          state.open = null;
          state.openMsg = null;
          render();
          loadMessages();
        },
      },
      label,
    );
  const content = h(
    "section",
    { class: "content" },
    h(
      "div",
      { class: "head" },
      h(
        "div",
        {},
        h("h1", {}, i.address),
        h("p", { class: "meta" }, `${statusText(i)} · ${i.usage.sent} of ${i.usage.limit} messages sent today · limits reset at midnight UTC`),
      ),
      i.status === "paused" && i.paused_by === "us"
        ? null
        : h("button", { class: i.status === "paused" ? "btn sun" : "btn line", type: "button", onclick: pauseOrResume }, i.status === "paused" ? "Resume sending" : "Pause sending"),
    ),
    i.status === "paused" && i.paused_by === "us"
      ? h("div", { class: "banner warn" }, `We paused this agent's sending: ${i.pause_reason || "after abuse checks"}. Write to abuse@${state.me.domain} to have it looked at.`)
      : null,
    i.waiting ? h("div", { class: "banner warn" }, `${i.waiting} message${i.waiting === 1 ? " is" : "s are"} waiting for your OK.`) : null,
    h(
      "div",
      { class: "settings" },
      h(
        "label",
        { class: "toggle" },
        hold,
        h("div", {}, h("b", {}, "Ask me before sending"), h("span", {}, "Each email this agent writes waits here until you approve it.")),
      ),
      h(
        "label",
        { class: "toggle" },
        line,
        h(
          "div",
          {},
          h("b", {}, "Show the \u201cSent by an AI agent\u201d line"),
          h(
            "span",
            {},
            "The visible line at the end of each email. If you turn it off, the email still carries the hidden headers that tell mail software an AI agent sent it, on your behalf. Those can't be turned off.",
          ),
        ),
      ),
    ),
    i.status === "paused" && i.paused_by === "us"
      ? null
      : h(
          "div",
          { class: "danger" },
          h("div", {}, h("b", {}, "Delete this inbox"), h("span", {}, "Deletes the address and all its mail. It can't be undone.")),
          h("button", { class: "btn line", type: "button", onclick: deleteInbox }, "Delete inbox"),
        ),
    h("div", { class: "tabs", role: "tablist" }, tab("held", `Needs your OK${i.waiting ? ` (${i.waiting})` : ""}`), tab("in", "Received"), tab("out", "Sent")),
    h("div", { class: "split" }, h("ul", { class: "list", id: "list" }), h("div", { id: "reader" })),
  );
  app.replaceChildren(h("div", { class: "shell" }, renderSide(), content));
  renderList();
  renderReader();
}

function renderList() {
  const list = document.getElementById("list");
  if (!list) return;
  if (!state.messages.length) {
    const empty = { held: "Nothing is waiting for your OK.", in: "No mail received yet.", out: "Nothing sent yet." }[state.box];
    list.replaceChildren(h("li", { class: "empty" }, empty));
    return;
  }
  list.replaceChildren(
    ...state.messages.map((m) =>
      h(
        "li",
        { class: state.box === "in" && !m.seen ? "unread" : "" },
        h(
          "button",
          { type: "button", "aria-current": state.open === m.id ? "true" : "false", onclick: () => openMessage(m.id) },
          h("span", { class: "who2" }, state.box === "in" ? m.from || "(unknown sender)" : `To: ${m.to.join(", ")}`),
          h("span", { class: "when" }, when(m.at)),
          h("span", { class: "subj" }, m.subject || "(no subject)"),
        ),
      ),
    ),
  );
}

async function decide(approve) {
  const m = state.openMsg;
  const path = `/web/inboxes/${encodeURIComponent(state.inbox.id)}/messages/${encodeURIComponent(m.id)}/${approve ? "approve" : "reject"}`;
  if (!approve && !confirm("Delete this email without sending it?")) return;
  try {
    const r = await api("POST", path, {});
    if (approve) toast(r.rejected && r.rejected.length ? `Sent to ${r.accepted.length}; not delivered to ${r.rejected.join(", ")}.` : "Sent.");
    else toast("Deleted. It was not sent.");
    state.open = null;
    state.openMsg = null;
    await load();
  } catch (e) {
    failed(e);
  }
}

function renderReader() {
  const box = document.getElementById("reader");
  if (!box) return;
  const m = state.openMsg;
  if (!m) {
    box.replaceChildren(state.open ? h("div", { class: "reader" }, h("p", { class: "meta" }, "Opening…")) : h("div", {}));
    return;
  }
  const chips = [];
  if (m.mailpact_verified) chips.push(h("span", { class: "chip ok verified", title: "The machine-readable request is signed by the sender's domain, and it checked out." }, "\u2713 Mailpact verified"));
  else if (m.not_verified_because) chips.push(h("span", { class: "chip bad", title: m.not_verified_because }, "Request not verified"));
  if (m.sent_by_ai_agent) chips.push(h("span", { class: "chip" }, m.agent_of.length ? `AI agent for ${m.agent_of.join(", ")}` : "AI agent"));
  for (const [k, v] of Object.entries(m.checks || {})) chips.push(h("span", { class: `chip ${v === "pass" ? "ok" : v === "none" ? "" : "bad"}` }, `${k.toUpperCase()} ${v}`));
  box.replaceChildren(
    h(
      "article",
      { class: "reader" },
      m.direction === "held"
        ? h(
            "div",
            { class: "actions" },
            h("p", {}, "Your agent wants to send this. Nothing has gone out yet."),
            h("button", { class: "btn blue", type: "button", onclick: () => decide(true) }, "Send it"),
            h("button", { class: "btn red", type: "button", onclick: () => decide(false) }, "Don't send"),
          )
        : null,
      h("h2", {}, m.subject || "(no subject)"),
      h(
        "dl",
        { class: "fields" },
        h("dt", {}, "From"),
        h("dd", {}, m.from || ""),
        h("dt", {}, "To"),
        h("dd", {}, m.to.join(", ")),
        m.cc.length ? [h("dt", {}, "Cc"), h("dd", {}, m.cc.join(", "))] : null,
        h("dt", {}, "Date"),
        h("dd", {}, longWhen(m.date)),
      ),
      chips.length ? h("div", { class: "chips" }, chips) : null,
      m.intent ? h("div", { class: "intent" }, h("b", {}, "Machine-readable request: "), `${m.intent.type}${m.intent.summary ? ` \u2014 ${m.intent.summary}` : ""}`) : null,
      h("pre", { class: "body" }, m.text || "(no text)"),
      m.attachments.length
        ? h("p", { class: "atts" }, `Attachments: ${m.attachments.map((a) => `${a.filename || "unnamed"} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(", ")}`)
        : null,
    ),
  );
}

// --- your own domain -----------------------------------------------------------
async function showDomains() {
  state.view = "domains";
  state.domains = null;
  render();
  try {
    state.domains = await api("GET", "/web/domains");
  } catch (e) {
    return failed(e);
  }
  render();
}

function copyButton(text) {
  return h(
    "button",
    {
      class: "btn line small",
      type: "button",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast("Copied.");
        } catch {
          toast("Couldn't copy: select the text and copy it by hand.");
        }
      },
    },
    "Copy",
  );
}

async function domainAction(method, path, body, done) {
  try {
    const r = await api(method, path, body);
    if (done) done(r);
    state.domains = await api("GET", "/web/domains");
    render();
  } catch (e) {
    failed(e);
  }
}

function renderDomains() {
  const d = state.domains;
  const content = h("section", { class: "content" }, h("div", { class: "head" }, h("div", {}, h("h1", {}, "Your own domain"), h("p", { class: "meta" }, "Give your agents addresses on a domain you own, like scheduler@yourcompany.com."))));
  if (!d) content.append(h("p", { class: "meta" }, "Loading…"));
  else if (!d.enabled)
    content.append(
      h(
        "div",
        { class: "banner" },
        `Not available yet. For now, every agent gets an address on ${d.service_domain}. Own domains need extra mail setup on our side, and we'll switch this on when it's ready.`,
      ),
    );
  else {
    const input = h("input", { type: "text", id: "domain", placeholder: "yourcompany.com", autocomplete: "off", spellcheck: "false" });
    content.append(
      h(
        "form",
        {
          class: "panel row",
          onsubmit: (ev) => {
            ev.preventDefault();
            domainAction("POST", "/web/domains", { domain: input.value.trim() }, () => toast("Added. Now add the records below at your domain's DNS provider."));
          },
        },
        h("label", { for: "domain" }, "Add a domain"),
        input,
        h("button", { class: "btn blue", type: "submit" }, "Add"),
      ),
    );
    if (!d.domains.length) content.append(h("p", { class: "meta" }, "No domains yet."));
    for (const dom of d.domains) {
      const enc = encodeURIComponent(dom.domain);
      content.append(
        h(
          "article",
          { class: "reader" },
          h(
            "div",
            { class: "head" },
            h("h2", {}, dom.domain),
            h("span", { class: dom.status === "verified" ? "chip ok" : "chip" }, dom.status === "verified" ? "\u2713 Verified" : "Waiting for DNS records"),
          ),
          dom.status === "verified"
            ? h("p", { class: "meta" }, dom.addresses.length ? `Addresses: ${dom.addresses.join(", ")}` : "Verified. Your agents can now take addresses here.")
            : h("p", { class: "meta" }, "Log in where you bought the domain (its DNS settings page), add each record below, then press Check. DNS changes can take a few minutes, sometimes an hour."),
          h(
            "div",
            { class: "records" },
            dom.records.map((r) =>
              h(
                "div",
                { class: "record" },
                h("div", { class: "rhead" }, h("b", {}, `${r.type}${r.priority !== null ? ` (priority ${r.priority})` : ""}`), r.required ? h("span", { class: "badge" }, "Needed") : h("span", { class: "badge grey" }, "Recommended")),
                h("p", { class: "meta" }, r.purpose),
                h("div", { class: "kv" }, h("span", {}, "Name / host"), h("code", {}, r.host), copyButton(r.host)),
                h("div", { class: "kv" }, h("span", {}, "Value"), h("code", {}, r.value), copyButton(r.value)),
                r.note ? h("p", { class: "meta" }, r.note) : null,
              ),
            ),
          ),
          h(
            "div",
            { class: "row" },
            h(
              "button",
              {
                class: "btn blue",
                type: "button",
                onclick: () =>
                  domainAction("POST", `/web/domains/${enc}/verify`, {}, (r) =>
                    toast(r.verified ? "All set: the domain is verified." : `Not yet. Still missing: ${r.checks.filter((c) => c.required && !c.ok).map((c) => (c.type === "PROVIDER" ? `${c.name} is ${c.detail}` : `${c.type} ${c.name}`)).join(", ")}`),
                  ),
              },
              "Check my records",
            ),
            h(
              "button",
              {
                class: "btn red",
                type: "button",
                onclick: () => {
                  if (confirm(`Remove ${dom.domain}?`)) domainAction("DELETE", `/web/domains/${enc}`, {}, () => toast("Removed."));
                },
              },
              "Remove",
            ),
          ),
        ),
      );
    }
  }
  app.replaceChildren(h("div", { class: "shell" }, renderSide(), content));
}

document.getElementById("logout").addEventListener("click", async () => {
  try {
    await api("POST", "/web/logout", {});
  } catch {
    /* signed out anyway */
  }
  state.me = null;
  showSignIn();
});

const token = location.pathname === "/inbox/login" ? location.hash.slice(1) : "";
if (token) finishSignIn(token);
else load();
