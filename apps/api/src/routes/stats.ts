import { Router, type Router as ExpressRouter } from "express";
import { prisma } from "../db.js";

const router: ExpressRouter = Router();

const SITE_STAT_ID = "site";
const LONDON = "Europe/London";

function londonYmd(reference = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: LONDON,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(reference);
}

async function ensureSiteStat() {
  return prisma.siteStat.upsert({
    where: { id: SITE_STAT_ID },
    create: { id: SITE_STAT_ID, pageviews: 0 },
    update: {},
  });
}

/** @deprecated Prefer unique-visit — kept for compatibility. */
router.post("/pageview", async (_req, res) => {
  try {
    await ensureSiteStat();
    await prisma.siteStat.update({
      where: { id: SITE_STAT_ID },
      data: { pageviews: { increment: 1 } },
    });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to record pageview" });
  }
});

/**
 * Crawlers, AI fetchers, link-preview bots, headless browsers, monitors and
 * HTTP libraries. Many of these execute JS, so they must be rejected here.
 */
const BOT_UA =
  /bot\b|crawl|spider|slurp|mediapartners|facebookexternalhit|meta-(?:webindexer|externalagent)|oai-|gptbot|chatgpt|perplexity|claude|anthropic|bytespider|ahrefs|semrush|hubspot|headless|lighthouse|pagespeed|puppeteer|playwright|phantom|selenium|curl|wget|python|java\/|go-http|axios|okhttp|libwww|scrapy|monitor|uptime|pingdom|statuscake/i;

const HUMAN_SIGNALS = new Set([
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "touchstart",
]);

/** Client waits 2s before firing; server accepts a little under that. */
const MIN_DWELL_MS = 1_500;

function allowedHosts(): Set<string> {
  const hosts = new Set(["happenmcr.com", "www.happenmcr.com"]);
  for (const key of ["SITE_URL", "NEXT_PUBLIC_SITE_URL"]) {
    const value = process.env[key]?.trim();
    if (!value) continue;
    try {
      hosts.add(new URL(value).host);
    } catch {
      // ignore malformed env
    }
  }
  if (process.env.NODE_ENV !== "production") {
    hosts.add("localhost:3000");
    hosts.add("127.0.0.1:3000");
  }
  return hosts;
}

function requestHost(origin: string | undefined, referer: string | undefined) {
  const raw = origin || referer;
  if (!raw) return null;
  try {
    return new URL(raw).host;
  } catch {
    return null;
  }
}

type VisitRejection = "bot_ua" | "bad_origin" | "no_human_signal";

function rejectionReason(req: import("express").Request): VisitRejection | null {
  const userAgent = req.get("user-agent")?.trim() ?? "";
  if (!userAgent || BOT_UA.test(userAgent)) return "bot_ua";

  const host = requestHost(req.get("origin"), req.get("referer"));
  if (!host || !allowedHosts().has(host)) return "bad_origin";

  const body = (req.body ?? {}) as {
    v?: unknown;
    signal?: unknown;
    dwellMs?: unknown;
  };
  if (
    body.v !== 2 ||
    typeof body.signal !== "string" ||
    !HUMAN_SIGNALS.has(body.signal) ||
    typeof body.dwellMs !== "number" ||
    !Number.isFinite(body.dwellMs) ||
    body.dwellMs < MIN_DWELL_MS
  ) {
    return "no_human_signal";
  }
  return null;
}

/**
 * Increment today's HUMAN unique-visitor count by 1.
 * Counted only when the request comes from our own site, with a non-bot user
 * agent, and a human signal (trusted interaction + dwell) from UniqueVisitBeacon.
 * Rejected requests still return 204 so bots get no feedback to adapt to.
 */
router.post("/unique-visit", async (req, res) => {
  try {
    const rejected = rejectionReason(req);
    if (rejected) {
      res.status(204).end();
      return;
    }

    const day = londonYmd();
    await prisma.dailyHumanStat.upsert({
      where: { day },
      create: { day, count: 1 },
      update: { count: { increment: 1 } },
    });
    res.status(204).end();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to record unique visit" });
  }
});

/** Read-only stats for the secret dashboard page. */
router.get("/visitors", async (_req, res) => {
  try {
    const day = londonYmd();
    const [stat, today, totals, legacy] = await Promise.all([
      ensureSiteStat(),
      prisma.dailyHumanStat.findUnique({ where: { day } }),
      prisma.dailyHumanStat.aggregate({ _sum: { count: true } }),
      prisma.dailyUniqueStat.aggregate({ _sum: { count: true } }),
    ]);

    res.json({
      data: {
        day,
        uniqueToday: today?.count ?? 0,
        uniqueTotal: totals._sum.count ?? 0,
        /** Old all-time counter (daily_unique_stats). Counted bots too; not human-only. */
        legacyUniqueTotal: legacy._sum.count ?? 0,
        /** Legacy raw pageview counter (no longer incremented by middleware). */
        pageviews: stat.pageviews,
        updatedAt: (today?.updatedAt ?? stat.updatedAt).toISOString(),
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to fetch visitor count" });
  }
});

export default router;
