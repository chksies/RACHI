import Fastify from "fastify";
import type { Db } from "./db.js";
import { findExisting } from "./dedup.js";
import { EditError, editApplication, STATUSES } from "./edit.js";
import { emailsFor, type EmailFetcher } from "./emails.js";
import { senderCompany } from "./parsers/index.js";
import { resolveReview } from "./pipeline.js";
import { pollStatus, triggerPoll } from "./poller.js";
import type { Application, ApplicationStatus } from "./types.js";
import { esc, hue, initial, page } from "./ui.js";

const REVIEW_STATUSES: ApplicationStatus[] = ["applied", "interviewing", "rejected"];

const gmailLink = (id: string) => {
  const account = process.env.GMAIL_ACCOUNT;
  return `https://mail.google.com/mail/${account ? `?authuser=${encodeURIComponent(account)}` : ""}#all/${encodeURIComponent(id)}`;
};

interface ReviewRow {
  gmail_message_id: string;
  sender: string | null;
  subject: string | null;
  kind: string | null;
  received_at: string | null;
}

const SEARCH_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`;

const DASHBOARD_SCRIPT = `<script>
(function () {
  var tbody = document.getElementById("rows"), q = document.getElementById("q");
  var rows = [].slice.call(tbody.querySelectorAll("tr[data-status]"));
  var order = { applied: 0, interviewing: 1, offer: 2, rejected: 3, withdrawn: 4 };
  var sortKey = null, sortDir = 1;

  function rel(d) {
    if (!d) return "\\u2014";
    var days = Math.floor((Date.now() - Date.parse(d + "T00:00:00")) / 864e5);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < 14) return days + " days ago";
    if (days < 60) return Math.round(days / 7) + " weeks ago";
    return Math.round(days / 30) + " months ago";
  }
  rows.forEach(function (r) { var c = r.querySelector(".date"); c.textContent = rel(r.dataset.date); c.title = r.dataset.date || ""; });

  function apply() {
    var f = location.hash.slice(1) || "all", text = q.value.toLowerCase(), shown = 0;
    rows.forEach(function (r) {
      r.hidden = (f !== "all" && r.dataset.status !== f) || r.textContent.toLowerCase().indexOf(text) < 0;
      if (!r.hidden) shown++;
    });
    document.getElementById("empty").hidden = shown > 0;
    document.getElementById("shown").textContent = shown === rows.length ? rows.length + " applications" : "Showing " + shown + " of " + rows.length;
    [].forEach.call(document.querySelectorAll("[data-f]"), function (c) { c.classList.toggle("active", c.dataset.f === f); });
  }

  function sortBy(key) {
    sortDir = sortKey === key ? -sortDir : key === "company" ? 1 : -1;
    sortKey = key;
    var val = function (r) { return key === "date" ? r.dataset.date || "" : key === "status" ? order[r.dataset.status] : r.dataset.company; };
    rows.sort(function (a, b) { var x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * sortDir; });
    var empty = document.getElementById("empty");
    rows.forEach(function (r) { tbody.insertBefore(r, empty); });
    [].forEach.call(document.querySelectorAll("th[data-sort]"), function (th) {
      var on = th.dataset.sort === key;
      th.classList.toggle("sorted", on);
      th.querySelector(".arrow").textContent = on ? (sortDir > 0 ? "\\u2191" : "\\u2193") : "";
    });
  }

  [].forEach.call(document.querySelectorAll("th[data-sort]"), function (th) { th.addEventListener("click", function () { sortBy(th.dataset.sort); }); });

  // Click a row to read the emails behind it. All text goes in via textContent, never innerHTML.
  var drawer = document.getElementById("drawer"), dBody = document.getElementById("d-body"), opener = null;
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  var editBox = document.getElementById("d-edit"), editBtn = document.getElementById("d-edit-btn"), dirty = false;
  var STATUSES = ${JSON.stringify(STATUSES)};
  function closeEdit() { editBox.hidden = true; editBox.textContent = ""; editBtn.hidden = false; }
  function closeDrawer() {
    closeEdit();
    drawer.hidden = true; document.body.classList.remove("noscroll");
    if (dirty) { location.reload(); return; } // counts, filters and the status bar catch up
    if (opener) opener.focus();
  }
  // Redraw one table row (and the panel header) from the server's copy of the application.
  function updateRow(r, a) {
    r.dataset.status = a.status; r.dataset.company = a.company.toLowerCase(); r.dataset.date = a.date_applied || "";
    var co = r.querySelector(".co"); co.lastChild.textContent = a.company;
    var badge = co.querySelector(".badge"); badge.textContent = a.initial; badge.style.background = "hsl(" + a.hue + " 52% 44%)";
    r.querySelector(".role").textContent = a.role || "";
    var d = r.querySelector(".date"); d.textContent = rel(a.date_applied); d.title = a.date_applied || "";
    var p = r.querySelector(".pill"); p.textContent = a.status; p.className = "pill " + a.status;
    document.getElementById("d-title").textContent = a.company;
    document.getElementById("d-sub").textContent = a.role || "";
    var dp = document.getElementById("d-pill"); dp.textContent = a.status; dp.className = "pill " + a.status;
    dirty = true;
  }
  function showEdit(r) {
    editBox.textContent = "";
    var form = el("form", "edit"), err = el("div", "form-err");
    function field(label, input) { var l = el("label", "fld"); l.appendChild(el("span", null, label)); l.appendChild(input); return l; }
    var company = el("input"); company.value = r.querySelector(".co").lastChild.textContent; company.required = true; company.maxLength = 120;
    var role = el("input"); role.value = r.querySelector(".role").textContent; role.maxLength = 200; role.placeholder = "Optional";
    var status = el("select");
    STATUSES.forEach(function (s) { var o = el("option", null, s); o.value = s; status.appendChild(o); });
    status.value = r.dataset.status;
    var date = el("input"); date.type = "date"; date.value = r.dataset.date || "";
    var two = el("div", "two"); two.appendChild(field("Status", status)); two.appendChild(field("Date applied", date));
    var actions = el("div", "form-actions"), save = el("button", "btn applied", "Save"), cancel = el("button", "btn quiet", "Cancel");
    save.type = "submit"; cancel.type = "button"; actions.appendChild(save); actions.appendChild(cancel);
    [field("Company", company), field("Role", role), two, err, actions].forEach(function (n) { form.appendChild(n); });
    cancel.addEventListener("click", closeEdit);
    form.addEventListener("submit", function (e) {
      e.preventDefault(); save.disabled = true; err.textContent = "";
      fetch("/api/applications/" + r.dataset.id, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ company: company.value, role: role.value, status: status.value, date_applied: date.value })
      })
        .then(function (res) { return res.json().then(function (j) { if (!res.ok) throw new Error(j.error || "Could not save"); return j; }); })
        .then(function (a) { updateRow(r, a); closeEdit(); })
        .catch(function (e2) { err.textContent = e2.message; save.disabled = false; });
    });
    editBox.appendChild(form); editBox.hidden = false; editBtn.hidden = true; company.focus();
  }
  function renderEmails(list) {
    dBody.textContent = "";
    if (!list.length) { dBody.appendChild(el("div", "empty", "No emails saved for this application yet.")); return; }
    list.forEach(function (m) {
      var card = el("article", "mail"), head = el("div", "mail-head");
      if (m.kind) head.appendChild(el("span", "kind", m.kind));
      head.appendChild(el("span", "shown", m.received_at ? m.received_at.slice(0, 10) : ""));
      var open = el("a", "gl", "Open in Gmail"); open.href = m.gmail_url; open.target = "_blank"; open.rel = "noopener";
      head.appendChild(open);
      card.appendChild(head);
      card.appendChild(el("div", "mail-subject", m.subject || "(no subject)"));
      if (m.sender) card.appendChild(el("div", "meta", m.sender));
      card.appendChild(el("pre", "mail-body", m.body == null ? "Could not load the email text. Use Open in Gmail." : m.body));
      dBody.appendChild(card);
    });
  }
  function openRow(r) {
    opener = r; closeEdit();
    document.getElementById("d-title").textContent = r.querySelector(".co").lastChild.textContent;
    document.getElementById("d-sub").textContent = r.querySelector(".role").textContent;
    var pill = document.getElementById("d-pill"); pill.textContent = r.dataset.status; pill.className = "pill " + r.dataset.status;
    dBody.textContent = ""; dBody.appendChild(el("div", "empty", "Loading\\u2026"));
    drawer.hidden = false; document.body.classList.add("noscroll");
    document.getElementById("d-close").focus();
    var id = r.dataset.id;
    fetch("/api/applications/" + id + "/emails").then(function (res) { if (!res.ok) throw 0; return res.json(); })
      .then(function (list) { if (opener === r && !drawer.hidden) renderEmails(list); })
      .catch(function () { dBody.textContent = ""; dBody.appendChild(el("div", "empty", "Could not load emails.")); });
  }
  rows.forEach(function (r) {
    r.tabIndex = 0; r.setAttribute("role", "button");
    r.addEventListener("click", function () { openRow(r); });
    r.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openRow(r); } });
  });
  document.getElementById("d-close").addEventListener("click", closeDrawer);
  editBtn.addEventListener("click", function () { if (opener) showEdit(opener); });
  drawer.addEventListener("click", function (e) { if (e.target === drawer) closeDrawer(); });
  addEventListener("keydown", function (e) { if (e.key === "Escape" && !drawer.hidden) closeDrawer(); });
  addEventListener("hashchange", apply);
  q.addEventListener("input", apply);
  apply();
})();
</script>`;

const REVIEW_SCRIPT = `<script>
function bump() {
  var c = document.getElementById("count"), n = Math.max(0, Number(c.textContent) - 1);
  c.textContent = n;
  var nav = document.getElementById("nav-review"); nav.textContent = n; nav.setAttribute("data-n", n);
  if (n === 0) document.getElementById("all-clear").hidden = false;
}
function done(id) {
  var el = document.getElementById("r-" + id);
  el.classList.add("gone");
  setTimeout(function () { el.remove(); bump(); }, 250);
}
function send(url, payload, fail) {
  return fetch(url, payload ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : { method: "POST" })
    .then(function (res) { if (!res.ok) throw new Error(); }).catch(function () { alert(fail); throw 0; });
}
function file(id, status) {
  var el = document.getElementById("r-" + id);
  send("/review/" + encodeURIComponent(id) + "/apply", { company: el.querySelector(".co-in").value.trim(), role: el.querySelector(".ro-in").value.trim(), status: status }, "Could not save that one")
    .then(function () { done(id); }, function () {});
}
function dismiss(id) {
  send("/review/" + encodeURIComponent(id) + "/resolve", null, "Could not dismiss that email").then(function () { done(id); }, function () {});
}
</script>`;

export function buildServer(db: Db, fetchById?: EmailFetcher) {
  const app = Fastify({ logger: true });

  // The emails behind one application, oldest first, for the panel opened by clicking a row.
  app.get<{ Params: { id: string } }>("/api/applications/:id/emails", async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "invalid id" });
    const emails = await emailsFor(db, id, fetchById);
    return reply.header("cache-control", "no-store").send(
      emails.map((e) => ({ ...e, gmail_url: gmailLink(e.gmail_message_id) })),
    );
  });

  // Manual correction from the panel: rename, change role / status / date. Sends back what the row needs to redraw itself.
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> | null }>("/api/applications/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "invalid id" });
    try {
      const a = editApplication(db, id, req.body ?? {});
      return { ...a, hue: hue(a.company), initial: initial(a.company) };
    } catch (err) {
      if (err instanceof EditError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  const reviewCount = () => (db.prepare("SELECT COUNT(*) AS n FROM review_queue WHERE resolved = 0").get() as { n: number }).n;

  // Pre-apply check: "have I already applied to this company?"
  app.get<{ Querystring: { company?: string; role?: string } }>("/check", async (req, reply) => {
    const { company, role } = req.query;
    if (!company) return reply.code(400).send({ error: "company is required" });
    const hit = findExisting(db, company, role ?? null);
    return hit
      ? { applied: true, company: hit.company, role: hit.role, date_applied: hit.date_applied, status: hit.status }
      : { applied: false };
  });

  app.get("/api/applications", async () => db.prepare("SELECT * FROM applications ORDER BY date_applied DESC, id DESC").all());

  // Drives the sync indicator: when the next Gmail check happens, whether one is running, and whether anything changed.
  app.get("/api/status", async (_req, reply) => reply.header("cache-control", "no-store").send({ ...pollStatus, reviewCount: reviewCount() }));

  // "Check now"
  app.post("/api/poll", async (_req, reply) => (triggerPoll() ? { started: true } : reply.code(409).send({ started: false })));

  app.get("/", async (_req, reply) => {
    const rows = db.prepare("SELECT * FROM applications ORDER BY date_applied DESC, id DESC").all() as Application[];
    const countOf = (status: string) => rows.filter((r) => r.status === status).length;
    const review = reviewCount();
    // Fixed order; "offer" and "withdrawn" only appear once there is one.
    const statuses = (["applied", "interviewing", "rejected", "offer", "withdrawn"] as const).filter(
      (s) => (s !== "offer" && s !== "withdrawn") || countOf(s) > 0,
    );

    const cards = [
      `<a class="card" href="#all" data-f="all" style="--tone:var(--accent)"><span class="num">${rows.length}</span><span class="lbl">Total</span></a>`,
      ...statuses.map(
        (s) => `<a class="card" href="#${s}" data-f="${s}" style="--tone:var(--${s})"><span class="num">${countOf(s)}</span><span class="lbl">${s}</span></a>`,
      ),
      review ? `<a class="card review" href="/review"><span class="num">${review}</span><span class="lbl">Need review &rarr;</span></a>` : "",
    ].join("");

    const split = rows.length
      ? `<div class="split">${statuses
          .filter((s) => countOf(s))
          .map((s) => `<i style="width:${(countOf(s) / rows.length) * 100}%;background:var(--${s})" title="${countOf(s)} ${s}"></i>`)
          .join("")}</div>`
      : `<div class="split"></div>`;

    const body = `
<div class="cards">${cards}</div>${split}
<div class="panel">
  <div class="tools">
    <label class="search">${SEARCH_ICON}<input id="q" placeholder="Search company or role" autocomplete="off"></label>
    <span class="shown" id="shown"></span>
  </div>
  <div class="scroll"><table>
    <thead><tr>
      <th data-sort="company">Company<span class="arrow"></span></th>
      <th class="col-role">Role</th>
      <th data-sort="date">Applied<span class="arrow"></span></th>
      <th data-sort="status">Status<span class="arrow"></span></th>
      <th class="col-src">Source</th>
    </tr></thead>
    <tbody id="rows">
${rows
  .map(
    (r) => `<tr data-id="${r.id}" data-status="${esc(r.status)}" data-company="${esc(r.company.toLowerCase())}" data-date="${esc(r.date_applied ?? "")}">
<td><div class="co"><span class="badge" style="background:hsl(${hue(r.company)} 52% 44%)">${esc(initial(r.company))}</span>${esc(r.company)}</div></td>
<td class="role col-role">${esc(r.role)}</td>
<td class="date">${esc(r.date_applied)}</td>
<td><span class="pill ${esc(r.status)}">${esc(r.status)}</span></td>
<td class="src col-src">${esc(r.source)}</td></tr>`,
  )
  .join("\n")}
<tr id="empty" hidden><td colspan="5" class="empty">No applications match.</td></tr>
    </tbody>
  </table></div>
</div>
<div class="drawer" id="drawer" hidden>
  <aside class="sheet" role="dialog" aria-modal="true" aria-labelledby="d-title">
    <header class="sheet-head">
      <div><h2 id="d-title"></h2><div class="meta" id="d-sub"></div></div>
      <span class="pill" id="d-pill"></span>
      <button type="button" id="d-edit-btn" class="btn quiet">Edit</button>
      <button type="button" id="d-close" class="x" aria-label="Close">&times;</button>
    </header>
    <div class="edit-box" id="d-edit" hidden></div>
    <div class="sheet-body" id="d-body"></div>
  </aside>
</div>`;

    return reply.type("text/html").send(page({ title: "RACHI", active: "applications", reviewCount: review, body, script: DASHBOARD_SCRIPT }));
  });

  const unresolved = () =>
    db
      .prepare("SELECT gmail_message_id, sender, subject, kind, received_at FROM review_queue WHERE resolved = 0 ORDER BY received_at DESC")
      .all() as ReviewRow[];

  app.get("/api/review", async () => unresolved());

  // Emails RACHI found job-related but could not attribute to a company.
  app.get("/review", async (_req, reply) => {
    const rows = unresolved();
    const body = `
<h1>Needs review <span class="shown">(<span id="count">${rows.length}</span>)</span></h1>
<p class="lede">Job emails RACHI could not place. File each one as Applied, Interviewing or Rejected and RACHI works out the company itself. Type a company only to override it.</p>
<div class="items">
${rows
  .map((r) => {
    const id = esc(r.gmail_message_id);
    return `<article class="item" id="r-${id}">
  <div>
    <div><span class="kind">${esc(r.kind)}</span><span class="shown">${esc((r.received_at ?? "").slice(0, 10))}</span></div>
    <a class="subject" href="${esc(gmailLink(r.gmail_message_id))}" target="_blank" rel="noopener">${esc(r.subject || "(no subject)")}</a>
    <div class="meta">${esc(r.sender)}</div>
    <div class="fields"><input class="co-in" placeholder="Company (auto)" value="${esc(senderCompany(r.sender ?? ""))}"><input class="ro-in" placeholder="Role (optional)"></div>
  </div>
  <div class="actions">
    <button class="btn applied" onclick="file('${id}','applied')">Applied</button>
    <button class="btn interviewing" onclick="file('${id}','interviewing')">Interviewing</button>
    <button class="btn rejected" onclick="file('${id}','rejected')">Rejected</button>
    <button class="btn quiet" onclick="dismiss('${id}')">Dismiss</button>
  </div>
</article>`;
  })
  .join("\n")}
</div>
<div class="panel" id="all-clear"${rows.length ? " hidden" : ""}><div class="empty">All caught up. Nothing needs your attention.</div></div>`;

    return reply.type("text/html").send(page({ title: "RACHI: needs review", active: "review", reviewCount: rows.length, body, script: REVIEW_SCRIPT }));
  });

  // File a queued email as an application with the status the user picked.
  app.post<{ Params: { id: string }; Body: { company?: string; role?: string; status?: string } }>("/review/:id/apply", async (req, reply) => {
    const { company, role, status } = req.body ?? {};
    if (!REVIEW_STATUSES.includes(status as ApplicationStatus)) return reply.code(400).send({ error: "invalid status" });
    const outcome = resolveReview(db, req.params.id, { company, role, status: status as ApplicationStatus });
    return outcome === "not_found" ? reply.code(404).send({ error: "not found" }) : { ok: true, outcome };
  });

  app.post<{ Params: { id: string } }>("/review/:id/resolve", async (req, reply) => {
    const { changes } = db.prepare("UPDATE review_queue SET resolved = 1 WHERE gmail_message_id = ?").run(req.params.id);
    return changes ? { ok: true } : reply.code(404).send({ error: "not found" });
  });

  return app;
}
