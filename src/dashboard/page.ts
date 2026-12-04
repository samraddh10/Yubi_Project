/**
 * The dashboard page: one HTML document with inline CSS and JS, no build step and no external assets.
 * Kept in a .ts module so the compiler ships it in dist/ with the server. Transcript text is untrusted
 * input, so the script only ever sets it with textContent, never innerHTML.
 */
export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Voice agent audit: live</title>
<style>
  :root { --bg:#0d1117; --panel:#161b22; --line:#30363d; --text:#e6edf3; --muted:#9da7b3; --pass:#3fb950; --fail:#f85149; --review:#d29922; --accent:#58a6ff; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display:flex; align-items:baseline; gap:16px; padding:14px 20px; border-bottom:1px solid var(--line); }
  h1 { font-size:18px; margin:0; }
  #status { color:var(--muted); }
  main { display:grid; grid-template-columns: minmax(380px, 1fr) minmax(420px, 1.3fr); gap:16px; padding:16px 20px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px 14px; min-width:0; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:0 0 10px; }
  .tiles { display:grid; grid-template-columns:repeat(5, 1fr); gap:8px; margin-bottom:16px; grid-column:1 / -1; }
  .tile { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
  .tile b { display:block; font-size:22px; font-variant-numeric:tabular-nums; }
  .tile span { color:var(--muted); font-size:12px; }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
  td, th { padding:4px 6px; text-align:left; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  td.num, th.num { text-align:right; }
  .bar { height:8px; background:var(--fail); border-radius:4px; min-width:1px; }
  .badge { display:inline-block; padding:0 7px; border-radius:10px; font-size:12px; font-weight:600; color:#0d1117; }
  .PASS { background:var(--pass); } .FAIL { background:var(--fail); } .NEEDS_REVIEW { background:var(--review); }
  .chip { display:inline-block; padding:0 5px; margin-left:4px; border:1px solid var(--line); border-radius:4px; font-size:11px; }
  .chip.fail { border-color:var(--fail); color:var(--fail); } .chip.review { border-color:var(--review); color:var(--review); }
  #feed { max-height:52vh; overflow:auto; }
  #feed div { padding:4px 2px; border-bottom:1px solid var(--line); cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  #feed div:hover, #feed div:focus { background:#1f2630; outline:none; }
  .muted { color:var(--muted); }
  .turn { padding:6px 8px; margin:4px 0; border-left:3px solid transparent; border-radius:4px; background:#0f141a; }
  .turn.agent { border-left-color:var(--accent); } .turn.customer { border-left-color:var(--muted); } .turn.system { color:var(--muted); font-style:italic; }
  .turn.hit { background:#2a1517; } .turn.soft { background:#2a2312; }
  .who { font-size:11px; color:var(--muted); text-transform:uppercase; margin-right:6px; }
  mark { background:#f8514966; color:var(--text); padding:0 1px; border-radius:2px; }
  .turn.soft mark { background:#d2992266; }
  #evaluation table { font-size:12px; }
  @media (max-width: 900px) { main { grid-template-columns:1fr; } .tiles { grid-template-columns:repeat(2, 1fr); } }
</style>
</head>
<body>
<header><h1>Voice agent audit</h1><span id="status">connecting…</span></header>
<main>
  <div class="tiles">
    <div class="tile"><b id="t-audited">0</b><span>calls audited</span></div>
    <div class="tile"><b id="t-PASS" style="color:var(--pass)">0</b><span>PASS</span></div>
    <div class="tile"><b id="t-FAIL" style="color:var(--fail)">0</b><span>FAIL</span></div>
    <div class="tile"><b id="t-NEEDS_REVIEW" style="color:var(--review)">0</b><span>NEEDS_REVIEW</span></div>
    <div class="tile"><b id="t-interventions" style="color:var(--accent)">0</b><span>mid-call interventions</span></div>
  </div>
  <section>
    <h2>Policies</h2>
    <table><thead><tr><th>Policy</th><th class="num">FAIL</th><th></th><th class="num">review</th><th class="num">interv.</th></tr></thead><tbody id="policies"></tbody></table>
    <h2 style="margin-top:16px">Live feed <span class="muted" style="text-transform:none">(newest first; click a call)</span></h2>
    <div id="feed" role="list"></div>
  </section>
  <section>
    <h2 id="detail-title">Transcript</h2>
    <div id="detail" class="muted">Click a call in the feed to see its transcript, with the evidence for each finding marked.</div>
    <div id="evaluation"></div>
  </section>
</main>
<script>
"use strict";
var policies = [], counters = null, feedEl = document.getElementById("feed");
function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function fmt(n) { return Number(n).toLocaleString("en-US"); }
function three(x) { return x === null || x === undefined || Number.isNaN(x) ? "-" : Number(x).toFixed(3); }

function renderCounters() {
  if (!counters) return;
  ["audited", "PASS", "FAIL", "NEEDS_REVIEW", "interventions"].forEach(function (k) { document.getElementById("t-" + k).textContent = fmt(counters[k]); });
  var body = document.getElementById("policies"); body.textContent = "";
  var max = Math.max(1, Math.max.apply(null, policies.map(function (p) { return counters.failByPolicy[p.id]; })));
  policies.forEach(function (p) {
    var tr = el("tr"); tr.title = p.rule;
    tr.appendChild(el("td", "", p.id + "  " + p.title));
    tr.appendChild(el("td", "num", fmt(counters.failByPolicy[p.id])));
    var barCell = el("td"); barCell.style.width = "30%"; var bar = el("div", "bar"); bar.style.width = (100 * counters.failByPolicy[p.id] / max) + "%"; barCell.appendChild(bar); tr.appendChild(barCell);
    tr.appendChild(el("td", "num", fmt(counters.reviewByPolicy[p.id])));
    tr.appendChild(el("td", "num", fmt(counters.interventionsByPolicy[p.id])));
    body.appendChild(tr);
  });
}

function addFeed(item) {
  var row = el("div"); row.tabIndex = 0; row.setAttribute("role", "listitem");
  row.appendChild(el("span", "badge " + item.verdict, item.verdict === "NEEDS_REVIEW" ? "REVIEW" : item.verdict));
  row.appendChild(document.createTextNode(" " + item.callId + " "));
  row.appendChild(el("span", "muted", item.campaign));
  item.fail.forEach(function (p) { row.appendChild(el("span", "chip fail", p)); });
  item.review.forEach(function (p) { row.appendChild(el("span", "chip review", p + "?")); });
  if (item.interventions) row.appendChild(el("span", "chip", "⚡" + item.interventions));
  row.onclick = function () { showCall(item.callId); };
  row.onkeydown = function (e) { if (e.key === "Enter") showCall(item.callId); };
  feedEl.insertBefore(row, feedEl.firstChild);
  while (feedEl.childNodes.length > 200) feedEl.removeChild(feedEl.lastChild);
}

/** Appends text to parent with every occurrence of quote wrapped in <mark>, via text nodes only. */
function appendMarked(parent, text, quotes) {
  var spans = [];
  quotes.forEach(function (q) { if (!q) return; var at = text.indexOf(q); if (at >= 0) spans.push([at, at + q.length]); });
  spans.sort(function (a, b) { return a[0] - b[0]; });
  var pos = 0;
  spans.forEach(function (s) {
    if (s[0] < pos) return;
    parent.appendChild(document.createTextNode(text.slice(pos, s[0])));
    parent.appendChild(el("mark", "", text.slice(s[0], s[1])));
    pos = s[1];
  });
  parent.appendChild(document.createTextNode(text.slice(pos)));
}

function showCall(id) {
  fetch("/api/call?id=" + encodeURIComponent(id)).then(function (r) { return r.json(); }).then(function (d) {
    var box = document.getElementById("detail"); box.textContent = ""; box.className = "";
    if (d.error) { box.textContent = d.error; return; }
    var c = d.call, v = d.verdict;
    document.getElementById("detail-title").textContent = "Transcript: " + c.callId;
    var head = el("div"); head.appendChild(el("span", "badge " + v.verdict, v.verdict));
    head.appendChild(document.createTextNode("  " + c.campaign + " · started " + c.startedAt + " · customer time zone " + c.customerTimezone));
    box.appendChild(head);
    var callLevel = v.findings.filter(function (f) { return f.turnIndex === null; });
    callLevel.forEach(function (f) { box.appendChild(el("div", "turn system", f.policyId + " (" + f.severity + "): " + f.quote)); });
    c.turns.forEach(function (t) {
      var hits = v.findings.filter(function (f) { return f.turnIndex === t.i; });
      var high = hits.some(function (f) { return f.severity === "high"; });
      var div = el("div", "turn " + t.speaker + (hits.length ? (high ? " hit" : " soft") : ""));
      div.appendChild(el("span", "who", t.i + " " + t.speaker));
      if (t.speaker === "system") div.appendChild(document.createTextNode(t.name + ": " + t.result));
      else appendMarked(div, t.text, hits.map(function (f) { return f.quote; }));
      hits.forEach(function (f) { div.appendChild(el("span", "chip " + (f.severity === "high" ? "fail" : "review"), f.policyId + " " + f.severity + " · tier " + f.tier)); });
      box.appendChild(div);
    });
    if (v.reasons.length) { var r = el("div", "muted"); r.style.marginTop = "8px"; r.textContent = "Why review: " + v.reasons.join("; "); box.appendChild(r); }
    if (d.interventions.length) { var i = el("div", "muted"); i.textContent = "Interventions raised mid-call on turns " + d.interventions.map(function (x) { return x.policyId + "@" + x.turnIndex; }).join(", "); box.appendChild(i); }
  });
}

function showFinal(f) {
  var p = f.performance, c = f.conservation;
  document.getElementById("status").textContent = "done: " + fmt(f.input.records) + " records in " + (p.wallMs / 1000).toFixed(1) + " s · DLQ " + fmt(f.dlq.total) + " · duplicates " + fmt(f.duplicates) + " · I1 conservation " + (c.ok ? "OK" : "BROKEN");
  var box = document.getElementById("evaluation"); box.textContent = "";
  if (!f.evaluation.length) return;
  box.appendChild(el("h2", "", "Accuracy against ground truth")).style.marginTop = "18px";
  var t = el("table"), head = el("tr");
  ["Set", "calls", "precision", "recall", "missed (PASS)", "false alarms"].forEach(function (h, k) { head.appendChild(el("th", k ? "num" : "", h)); });
  t.appendChild(head);
  f.evaluation.forEach(function (e) {
    var tr = el("tr");
    [e.name, fmt(e.calls), three(e.micro.precision.value), three(e.micro.recall.value), three(e.callLevel.missedViolations.value), three(e.callLevel.falseAlarms.value)].forEach(function (x, k) { tr.appendChild(el("td", k ? "num" : "", x)); });
    t.appendChild(tr);
  });
  box.appendChild(t);
}

var source = new EventSource("/events");
source.addEventListener("snapshot", function (e) {
  var s = JSON.parse(e.data); policies = s.policies; counters = s.counters;
  feedEl.textContent = ""; s.feed.forEach(addFeed); renderCounters();
  document.getElementById("status").textContent = s.final ? "" : "auditing…";
  if (s.final) showFinal(s.final);
});
source.addEventListener("verdict", function (e) { var d = JSON.parse(e.data); counters = d.counters; addFeed(d.item); renderCounters(); });
source.addEventListener("done", function (e) { showFinal(JSON.parse(e.data).final); });
source.onerror = function () { document.getElementById("status").textContent = "disconnected; retrying…"; };
</script>
</body>
</html>
`;
