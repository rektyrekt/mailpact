/**
 * The public status page: plain HTML, no scripts, one small stylesheet from
 * the same host. It refreshes itself every minute.
 */
import type { StatusView } from "./service.js";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const LABEL: Record<string, string> = {
  operational: "Working normally",
  degraded: "Limited",
  down: "Down",
  unknown: "Not checked yet",
};

const HEADLINE: Record<string, string> = {
  operational: "Everything is working",
  degraded: "Working, with some limits right now",
  down: "Something is down. We're on it.",
  unknown: "Checks haven't run yet",
};

export function statusPage(v: StatusView): string {
  const rows = v.components
    .map((c) => {
      const bars = c.history
        .map((h) => {
          const cls = h.uptime === null ? "none" : h.uptime >= 99.5 ? "up" : h.uptime >= 95 ? "part" : "bad";
          const tip = h.uptime === null ? `${h.day}: no data` : `${h.day}: ${h.uptime}% up`;
          return `<span class="bar ${cls}" title="${esc(tip)}"></span>`;
        })
        .join("");
      return `<section class="comp">
  <div class="head"><h2>${esc(c.name)}</h2><span class="pill ${esc(c.status)}">${esc(LABEL[c.status] ?? c.status)}</span></div>
  ${c.detail ? `<p class="detail">${esc(c.detail)}</p>` : ""}
  <div class="bars" aria-label="Last ${c.history.length} days">${bars}</div>
  <div class="legend"><span>${c.history.length} days ago</span><span>${c.uptime_percent === null ? "" : `${c.uptime_percent}% up`}</span><span>Today</span></div>
</section>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>${esc(v.service)} status</title>
<link rel="stylesheet" href="/status.css">
</head>
<body>
<main>
<header><a class="brand" href="https://carrierbots.com/">${esc(v.service)}</a><span class="sub">System status</span></header>
<div class="banner ${esc(v.status)}">${esc(HEADLINE[v.status] ?? v.status)}</div>
${rows}
<footer>
<p>Checked every 5 minutes. Last update ${esc(v.updated_at.slice(0, 16).replace("T", " "))} UTC. Times and days are UTC.</p>
<p>Something wrong that this page doesn't show? Write to <a href="mailto:abuse@carrierbots.com">abuse@carrierbots.com</a>. Machine-readable: <a href="/status.json">status.json</a>.</p>
</footer>
</main>
</body>
</html>`;
}

export const STATUS_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "cache-control": "max-age=30",
  "referrer-policy": "no-referrer",
};

export const STATUS_CSS = `*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#14172b;background:#f6f7fb}
main{max-width:46rem;margin:0 auto;padding:2rem 1rem 3rem}
header{display:flex;align-items:baseline;gap:.75rem;margin-bottom:1.5rem}
.brand{font-weight:800;font-size:1.35rem;color:#1f3dff;text-decoration:none}
.sub{color:#5a6075}
.banner{padding:1rem 1.25rem;border-radius:12px;font-weight:700;font-size:1.1rem;margin-bottom:1.5rem;color:#fff;background:#1a8f4c}
.banner.degraded{background:#ffd23f;color:#14172b}
.banner.down{background:#d12f2f}
.banner.unknown{background:#5a6075}
.comp{background:#fff;border:1px solid #e3e5ee;border-radius:12px;padding:1rem 1.25rem;margin-bottom:1rem}
.head{display:flex;justify-content:space-between;align-items:center;gap:1rem}
h2{font-size:1rem;margin:0}
.pill{font-size:.85rem;font-weight:700;padding:.15rem .6rem;border-radius:999px;background:#e3f5ea;color:#11683a;white-space:nowrap}
.pill.degraded{background:#fff4c7;color:#6b5300}
.pill.down{background:#fde3e3;color:#9b1c1c}
.pill.unknown{background:#eceef4;color:#5a6075}
.detail{margin:.5rem 0 0;color:#5a6075;font-size:.95rem}
.bars{display:flex;gap:2px;margin-top:.85rem;height:2rem}
.bar{flex:1;border-radius:2px;background:#1a8f4c}
.bar.part{background:#ffd23f}
.bar.bad{background:#d12f2f}
.bar.none{background:#e3e5ee}
.legend{display:flex;justify-content:space-between;font-size:.8rem;color:#7a8095;margin-top:.3rem}
footer{margin-top:2rem;color:#5a6075;font-size:.9rem}
footer a{color:#1f3dff}
@media (prefers-color-scheme:dark){body{background:#0f1120;color:#e8eaf3}.comp{background:#171a2e;border-color:#262a44}.pill.unknown,.bar.none{background:#262a44}.sub,.detail,footer,.legend{color:#a3a8c0}.brand,footer a{color:#8fa0ff}}
`;
