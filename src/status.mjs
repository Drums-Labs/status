// Drums status probe and page generator. Plain Node (>= 20), no dependencies.
//
//   node src/status.mjs probe  --history data/history.jsonl     probe every target, append one line, prune to 7 days
//   node src/status.mjs render --history data/history.jsonl --out site
//   node src/status.mjs alert  --history data/history.jsonl     email ALERT_EMAILS when a probe fails twice in a row, and when it recovers
//
// History is JSON Lines, one line per run: {"t":"<ISO UTC>","results":[{"id","status","code","ms","error"?}]}.
// status is "up", "degraded" (answered correctly but slower than SLOW_MS) or "down" (wrong answer, 5xx, timeout,
// network error).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const TIMEOUT_MS = 10_000;
export const SLOW_MS = 3_000;
export const KEEP_DAYS = 7;
export const STRIP_CHECKS = 48; // 4 h at one check per 5 min

const SUPABASE_REST = "https://eqaqsuesgrzvtrhdjrok.supabase.co/rest/v1/";

/**
 * accept(code) says whether an HTTP answer is a correct one. The Supabase REST endpoint counts as answering for any
 * status below 500 (without a key it answers 401, which still proves the API layer responds; the 2026-11-16 outage
 * showed timeouts and 5xx). `body`: the answer must also contain this.
 */
export const PROBES = [
  { id: "console", name: "Console sign-in", url: "https://console.drums.run/sign-in", accept: (c) => c === 200 },
  { id: "gw-beta", name: "Gateway beta.drums.run", url: "https://beta.drums.run/gw/healthz", accept: (c) => c === 200 },
  { id: "gw-lab", name: "Gateway lab.drums.run", url: "https://lab.drums.run/gw/healthz", accept: (c) => c === 200 },
  { id: "models", name: "Models API models.drums.run", url: "https://models.drums.run/health", accept: (c) => c === 200, body: /"ok":\s*true/ },
  { id: "supabase", name: "Control-plane database (Supabase REST)", url: SUPABASE_REST, accept: (c) => c < 500, supabase: true },
];

/**
 * Checks of our own that email us but are not on the page: PRIVATE_PROBES (secret), a JSON list of {id, name, url}.
 * 200 is up. This repository, its logs and its history are public, so only the id and the result are written down.
 */
export function privateProbes(env = process.env) {
  if (!env.PRIVATE_PROBES?.trim()) return [];
  let list;
  try {
    list = JSON.parse(env.PRIVATE_PROBES);
  } catch {
    throw new Error("PRIVATE_PROBES is not JSON"); // never the parser's message: it quotes the value
  }
  return list.map(({ id, name, url }) => {
    if (!/^[a-z0-9-]{1,20}$/.test(id ?? "") || !name || !String(url).startsWith("https://")) throw new Error("PRIVATE_PROBES: each entry needs an id, a name and an https url");
    return { id, name, url, accept: (c) => c === 200, private: true };
  });
}

export function classify({ code, ms, error }, accept, slowMs = SLOW_MS) {
  if (error || code == null || !accept(code)) return "down";
  return ms > slowMs ? "degraded" : "up";
}

export async function probeOne(probe, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, env = process.env, now = () => performance.now() } = {}) {
  const headers = { "user-agent": "drums-status-probe" };
  if (probe.supabase && env.SUPABASE_ANON_KEY) {
    headers.apikey = env.SUPABASE_ANON_KEY;
    headers.authorization = `Bearer ${env.SUPABASE_ANON_KEY}`;
  }
  const t0 = now();
  let code = null;
  let error;
  try {
    const res = await fetchImpl(probe.url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
    code = res.status;
    let text = "";
    try { text = await res.text(); } catch { /* body read errors do not change the status code */ }
    if (probe.body && probe.accept(code) && !probe.body.test(text)) error = "wrong answer";
  } catch (e) {
    error = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timeout after ${timeoutMs} ms` : probe.private ? String(e?.cause?.code ?? "network error") : String(e?.cause?.code || e?.message || e);
  }
  const ms = Math.round(now() - t0);
  const out = { id: probe.id, status: classify({ code, ms, error }, probe.accept), code, ms };
  if (error) out.error = error;
  return out;
}

export async function probeAll(probes = PROBES, opts = {}) {
  return Promise.all(probes.map((p) => probeOne(p, opts)));
}

export function parseHistory(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (typeof e.t === "string" && Array.isArray(e.results) && !Number.isNaN(Date.parse(e.t))) out.push(e);
    } catch { /* a torn or hand-edited line is skipped, not fatal */ }
  }
  return out.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

export function prune(history, nowMs, days = KEEP_DAYS) {
  const cut = nowMs - days * 86_400_000;
  return history.filter((e) => Date.parse(e.t) >= cut);
}

/** Per probe: latest result, uptime over 24 h and 7 d (up or degraded counts as available), recent strip. */
export function summarize(history, nowMs, probes = PROBES) {
  return probes.map((p) => {
    const rows = history.map((e) => ({ t: e.t, r: e.results.find((r) => r.id === p.id) })).filter((x) => x.r);
    const uptime = (hours) => {
      const w = rows.filter((x) => Date.parse(x.t) >= nowMs - hours * 3_600_000);
      if (!w.length) return null;
      return w.filter((x) => x.r.status !== "down").length / w.length;
    };
    const last = rows.at(-1) ?? null;
    return {
      id: p.id, name: p.name, url: p.url,
      current: last ? { t: last.t, ...last.r } : null,
      uptime24h: uptime(24), uptime7d: uptime(24 * KEEP_DAYS),
      strip: rows.slice(-STRIP_CHECKS).map((x) => ({ t: x.t, status: x.r.status, code: x.r.code, ms: x.r.ms })),
    };
  });
}

/**
 * Alerts from the history, with no state of their own. A probe alerts "down" on the run where its last two checks are
 * both down and the check before them was not (one email per outage), and "recovered" on the first check that is not
 * down after two or more down in a row. FAILS_TO_ALERT = 2: one failed check (a blip, a slow runner) never emails.
 */
export const FAILS_TO_ALERT = 2;
/** A private check has no page to look at, so while it stays down it emails again once a day. */
export const REMIND_MS = 24 * 3_600_000;
export function alertsFor(history, probes = PROBES, n = FAILS_TO_ALERT) {
  const out = [];
  for (const p of probes) {
    const rows = history.map((e) => ({ t: e.t, r: e.results.find((r) => r.id === p.id) })).filter((x) => x.r);
    if (rows.length < n) continue;
    const down = (x) => x.r.status === "down";
    const last = rows.at(-1);
    const tail = rows.slice(-n);
    const before = rows.at(-n - 1);
    if (tail.every(down) && (!before || !down(before))) {
      out.push({ id: p.id, name: p.name, url: p.url, kind: "down", since: tail[0].t, last: { t: last.t, ...last.r }, private: p.private });
    } else if (p.private && tail.every(down)) {
      let k = rows.length - 1;
      while (k > 0 && down(rows[k - 1])) k--;
      const days = (x) => Math.floor((Date.parse(x.t) - Date.parse(rows[k].t)) / REMIND_MS);
      if (days(last) > days(rows.at(-2))) out.push({ id: p.id, name: p.name, url: p.url, kind: "down", since: rows[k].t, last: { t: last.t, ...last.r }, private: true });
    } else if (!down(last)) {
      // count the run of downs just before the last check
      let k = 0;
      for (let i = rows.length - 2; i >= 0 && down(rows[i]); i--) k++;
      if (k >= n) out.push({ id: p.id, name: p.name, url: p.url, kind: "recovered", since: rows[rows.length - 1 - k].t, last: { t: last.t, ...last.r } });
    }
  }
  return out;
}

/** Recipients from ALERT_EMAILS (comma-separated), trimmed, lowercased, de-duplicated. Empty: nobody is emailed. */
export function alertRecipients(env = process.env) {
  return [...new Set((env.ALERT_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)))];
}

/**
 * What a private check says is wrong, for the email only: its answer may hold {"problems": ["..."]}. Asked again when the
 * alert is sent, because the history is public and must not hold it. Never throws, and never logs.
 */
export async function problemsOf(alert, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!alert.private || alert.kind !== "down") return [];
  try {
    const res = await fetchImpl(alert.url, { headers: { "user-agent": "drums-status-probe" }, signal: AbortSignal.timeout(timeoutMs) });
    const { problems } = await res.json();
    return Array.isArray(problems) ? problems.filter((x) => typeof x === "string").slice(0, 10).map((x) => x.slice(0, 120)) : [];
  } catch {
    return [];
  }
}

export function alertEmail(alerts) {
  const downs = alerts.filter((a) => a.kind === "down");
  const subject = downs.length
    ? `[Drums status] DOWN: ${downs.map((a) => a.name).join(", ")}`
    : `[Drums status] Recovered: ${alerts.map((a) => a.name).join(", ")}`;
  const lines = alerts.map((a) => {
    const d = a.last.error ? a.last.error : `HTTP ${a.last.code ?? "-"} in ${a.last.ms} ms`;
    return a.kind === "down"
      ? `DOWN  ${a.name} (${a.url}): failed ${FAILS_TO_ALERT} checks in a row since ${a.since}. Last: ${d}.${(a.problems ?? []).map((x) => `\n      - ${x}`).join("")}`
      : `UP    ${a.name} (${a.url}): answering again at ${a.last.t} (down since ${a.since}). Last: ${d}.`;
  });
  const text = `${lines.join("\n")}\n\nStatus page: https://status.drums.run\n`;
  return { subject, text };
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const pct = (x) => (x == null ? "no data" : `${(Math.floor(x * 10000) / 100).toFixed(2)}%`);
const LABEL = { up: "Up", degraded: "Slow", down: "Down" };

export function renderPage(history, nowMs, probes = PROBES) {
  const sum = summarize(history, nowMs, probes);
  const updated = history.length ? history.at(-1).t : null;
  const anyDown = sum.some((s) => s.current?.status === "down");
  const anySlow = sum.some((s) => s.current?.status === "degraded");
  const overall = !updated ? ["unknown", "No checks yet"] : anyDown ? ["down", "Some services are down"] : anySlow ? ["degraded", "Some services are slow"] : ["up", "All services are answering"];
  const rows = sum.map((s) => {
    const c = s.current;
    const state = c ? c.status : "unknown";
    const detail = c ? (c.error ? escapeHtml(c.error) : `HTTP ${c.code} in ${c.ms} ms`) : "no data";
    const strip = s.strip.map((x) => `<i class="${x.status}" title="${escapeHtml(`${x.t} ${LABEL[x.status] ?? x.status} ${x.code ?? "-"} ${x.ms} ms`)}"></i>`).join("");
    return `<section class="probe">
  <div class="head"><h2>${escapeHtml(s.name)}</h2><span class="pill ${state}">${LABEL[state] ?? "Unknown"}</span></div>
  <p class="detail">${detail}</p>
  <div class="strip" aria-label="last ${s.strip.length} checks, oldest first">${strip}</div>
  <dl><div><dt>24 h</dt><dd>${pct(s.uptime24h)}</dd></div><div><dt>7 days</dt><dd>${pct(s.uptime7d)}</dd></div></dl>
</section>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Drums status</title><meta http-equiv="refresh" content="300">
<style>
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--card:#fff;--line:#e7e5e4;--up:#15803d;--deg:#b45309;--down:#b91c1c;--none:#a8a29e}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#f5f5f4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--up:#22c55e;--deg:#f59e0b;--down:#ef4444;--none:#57534e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:0;font-weight:600}
.overall{margin:16px 0 24px;padding:14px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);font-weight:600}
.overall.up{border-left:4px solid var(--up)}.overall.degraded{border-left:4px solid var(--deg)}.overall.down{border-left:4px solid var(--down)}.overall.unknown{border-left:4px solid var(--none)}
.probe{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin-bottom:12px}
.head{display:flex;justify-content:space-between;align-items:center;gap:12px}
.pill{font-size:12px;font-weight:600;padding:2px 10px;border-radius:999px;color:#fff;white-space:nowrap}
.pill.up{background:var(--up)}.pill.degraded{background:var(--deg)}.pill.down{background:var(--down)}.pill.unknown{background:var(--none)}
.detail{margin:4px 0 10px;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.strip{display:flex;gap:2px;height:22px}.strip i{flex:1;min-width:2px;border-radius:2px;background:var(--none)}
.strip i.up{background:var(--up)}.strip i.degraded{background:var(--deg)}.strip i.down{background:var(--down)}
dl{display:flex;gap:24px;margin:10px 0 0}dl div{display:flex;gap:6px}dt{color:var(--muted)}dd{margin:0;font-variant-numeric:tabular-nums}
footer,.sub{color:var(--muted);font-size:13px}footer{margin-top:24px}a{color:inherit}
</style></head>
<body><main>
<h1>Drums status</h1>
<p class="sub">Checked every 5 minutes from GitHub Actions, outside the Drums hosts, console and database. Two failed checks in a row email the team. Last check: ${updated ? escapeHtml(updated.replace(/\.\d+Z$/, "Z")) + " UTC" : "none yet"}.</p>
<div class="overall ${overall[0]}">${overall[1]}</div>
${rows}
<footer>Up: the expected answer within ${SLOW_MS / 1000} s. Slow: the expected answer, after more than ${SLOW_MS / 1000} s. Down: a wrong answer, a 5xx, or no answer within ${TIMEOUT_MS / 1000} s. Uptime counts Up and Slow. The bar shows the last ${STRIP_CHECKS} checks, oldest first. Machine-readable: <a href="status.json">status.json</a>.</footer>
</main></body></html>
`;
}

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}

async function main() {
  const cmd = process.argv[2];
  const histPath = arg("history", "data/history.jsonl");
  const history = existsSync(histPath) ? parseHistory(readFileSync(histPath, "utf8")) : [];
  const nowMs = Date.now();
  if (cmd === "probe") {
    const results = await probeAll([...PROBES, ...privateProbes()]);
    const entry = { t: new Date(nowMs).toISOString(), results };
    const kept = prune([...history, entry], nowMs);
    mkdirSync(dirname(histPath), { recursive: true });
    writeFileSync(histPath, kept.map((e) => JSON.stringify(e)).join("\n") + "\n");
    for (const r of results) console.log(`${r.id.padEnd(9)} ${r.status.padEnd(9)} ${String(r.code ?? "-").padEnd(4)} ${String(r.ms).padStart(6)} ms${r.error ? `  ${r.error}` : ""}`);
    console.log(`history: ${kept.length} checks kept (${KEEP_DAYS} days)`);
  } else if (cmd === "render") {
    const out = arg("out", "site");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "index.html"), renderPage(history, nowMs));
    writeFileSync(join(out, "status.json"), JSON.stringify({ updated: history.at(-1)?.t ?? null, probes: summarize(history, nowMs) }, null, 2) + "\n");
    console.log(`wrote ${out}/index.html and ${out}/status.json from ${history.length} checks`);
  } else if (cmd === "alert") {
    const alerts = alertsFor(history, [...PROBES, ...privateProbes()]);
    if (!alerts.length) { console.log("alert: nothing to send"); return; }
    const to = alertRecipients();
    for (const a of alerts) a.problems = await problemsOf(a);
    const { subject, text } = alertEmail(alerts);
    console.log(`alert: ${alerts.map((a) => `${a.id} ${a.kind}`).join(", ")}`);
    if (!to.length || !process.env.RESEND_API_KEY) {
      console.error("alert: ALERT_EMAILS or RESEND_API_KEY is not set; nobody was emailed");
      process.exit(1);
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json", "user-agent": "drums-status-probe" },
      body: JSON.stringify({ from: "Drums status <no-reply@mail.drums.run>", to, subject, text }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) { console.error(`alert: Resend answered ${res.status}: ${(await res.text()).slice(0, 300)}`); process.exit(1); }
    console.log(`alert: emailed ${to.length} recipient(s)`);
  } else {
    console.error("usage: node src/status.mjs probe|render|alert [--history FILE] [--out DIR]");
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
