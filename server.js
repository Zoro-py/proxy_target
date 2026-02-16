import express from "express";
import crypto from "crypto";

const app = express();

const PORT = Number(process.env.PORT || 3000);
const SERVICE_NAME = process.env.SERVICE_NAME || "proxy-target";
const PING_TOKEN = process.env.PING_TOKEN || "change-me";

const STARTED_AT = Date.now();
const RECENT_WINDOW_MS = Number(process.env.RECENT_WINDOW_MS || 5 * 60 * 1000);
const MAX_RECENT_EVENTS = Number(process.env.MAX_RECENT_EVENTS || 5000);

const counters = {
  total: 0, ping: 0, status: 0, ok200: 0, other: 0,
  byProxyId: Object.create(null),
};

let recent = []; // [{t, ok, ms, proxyId}]

const nowIso = () => new Date().toISOString();
const safeNumber = (n, f = 0) => (Number.isFinite(n) ? n : f);
const log = (obj) => console.log(JSON.stringify(obj));

function pushRecent(ev) {
  try {
    const now = Date.now();
    recent.push(ev);

    const cutoff = now - RECENT_WINDOW_MS;
    while (recent.length && recent[0].t < cutoff) recent.shift();

    if (recent.length > MAX_RECENT_EVENTS) {
      recent = recent.slice(recent.length - MAX_RECENT_EVENTS);
    }
  } catch {}
}

function updateProxyStats(proxyId, ok, ms) {
  if (!proxyId) return;
  const key = String(proxyId).slice(0, 200);
  const st = (counters.byProxyId[key] ||= { total: 0, ok: 0, fail: 0, avgMsApprox: 0 });

  st.total += 1;
  if (ok) st.ok += 1; else st.fail += 1;

  const alpha = 0.2;
  const msNum = safeNumber(ms, 0);
  st.avgMsApprox = st.avgMsApprox ? (st.avgMsApprox * (1 - alpha) + msNum * alpha) : msNum;
}

app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const requestId = (req.headers["x-request-id"] && String(req.headers["x-request-id"])) || crypto.randomUUID();
  res.setHeader("X-Request-Id", requestId);

  res.on("finish", () => {
    const end = process.hrtime.bigint();
    const ms = Number(end - start) / 1_000_000;

    const ip =
      (req.headers["x-forwarded-for"]?.toString().split(",")[0] || "").trim() ||
      req.socket.remoteAddress ||
      null;

    const proxyId = req.headers["x-proxy-id"] || null;
    const n8nRunId = req.headers["x-n8n-run-id"] || null;

    const status = res.statusCode;
    const ok = status === 200;

    counters.total += 1;
    if (req.path === "/ping") counters.ping += 1;
    else if (req.path === "/status") counters.status += 1;

    if (ok) counters.ok200 += 1;
    else if (status >= 400) counters.other += 1;

    updateProxyStats(proxyId, ok, ms);
    pushRecent({ t: Date.now(), ok, ms: safeNumber(ms, 0), proxyId: proxyId ? String(proxyId) : null });

    log({
      ts: nowIso(),
      service: SERVICE_NAME,
      requestId,
      method: req.method,
      path: req.originalUrl,
      status,
      durationMs: Math.round(ms * 1000) / 1000,
      ip,
      ua: req.headers["user-agent"] || null,
      n8nRunId,
      proxyId,
    });
  });

  next();
});

app.get("/ping", (req, res) => {
  res
    .status(200)
    .set("Cache-Control", "no-store")
    .set("X-Target", "hamrosh")
    .send(`OK:${PING_TOKEN}`);
});

app.get("/status", (req, res) => {
  try {
    const now = Date.now();
    const cutoff = now - RECENT_WINDOW_MS;

    let recentTotal = 0, recentOk = 0, recentFail = 0, sumMs = 0;

    for (let i = recent.length - 1; i >= 0; i--) {
      const ev = recent[i];
      if (!ev || ev.t < cutoff) break;
      recentTotal++;
      if (ev.ok) recentOk++; else recentFail++;
      sumMs += safeNumber(ev.ms, 0);
    }

    const avgMs = recentTotal ? sumMs / recentTotal : 0;

    res.status(200).set("Cache-Control", "no-store").json({
      ok: true,
      service: SERVICE_NAME,
      ts: nowIso(),
      uptimeSec: Math.floor((now - STARTED_AT) / 1000),
      totals: { ...counters, byProxyId: undefined }, // byProxyId رو جدا می‌دیم
      recentWindowSec: Math.floor(RECENT_WINDOW_MS / 1000),
      recent: {
        total: recentTotal,
        ok: recentOk,
        fail: recentFail,
        okRate: recentTotal ? recentOk / recentTotal : null,
        avgMs: Math.round(avgMs * 1000) / 1000,
      },
      // خروجی سبک از per-proxy: فقط top5 خراب/کند
      topBad: Object.entries(counters.byProxyId)
        .sort((a, b) => (b[1].fail - a[1].fail) || (b[1].avgMsApprox - a[1].avgMsApprox))
        .slice(0, 5)
        .map(([proxyId, v]) => ({
          proxyId,
          total: v.total,
          ok: v.ok,
          fail: v.fail,
          avgMsApprox: Math.round(v.avgMsApprox * 1000) / 1000,
        })),
    });
  } catch {
    res.status(200).json({
      ok: true,
      service: SERVICE_NAME,
      ts: nowIso(),
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      degraded: true,
      note: "status fallback",
    });
  }
});

app.get("/", (req, res) => res.status(200).send("up"));

app.listen(PORT, () => {
  log({ ts: nowIso(), service: SERVICE_NAME, msg: "started", port: PORT });
});
