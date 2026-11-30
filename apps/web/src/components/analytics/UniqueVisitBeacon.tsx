"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/** Must NOT reuse old middleware cookie `hmcr_uv` — that one is httpOnly and JS can't read it. */
const COOKIE_UV_DAY = "hmcr_uv_js";
const STORAGE_UV_DAY = "happenmcr_uv_day";
const STORAGE_LOCK = "happenmcr_uv_lock";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const SKIP_PREFIXES = [
  "/getmethevisitorcount",
  "/auth",
  "/robots.txt",
  "/sitemap",
];

/** Minimum time on the page before a visit can count. */
const MIN_DWELL_MS = 2_000;

/**
 * Real input only. Crawlers, ad bots and link-preview fetchers render pages but
 * never press, move, type or wheel. (`scroll` is excluded: it can fire without a person.)
 */
const HUMAN_EVENTS = [
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "touchstart",
] as const;

/** Quick client-side screen; the API repeats this check and cannot be bypassed from here. */
const BOT_UA =
  /bot\b|crawl|spider|slurp|mediapartners|facebookexternalhit|meta-(?:webindexer|externalagent)|oai-|gptbot|chatgpt|perplexity|claude|anthropic|bytespider|ahrefs|semrush|hubspot|headless|lighthouse|pagespeed|puppeteer|playwright|phantom|selenium|curl|wget|python|java\/|go-http|axios|okhttp|libwww|scrapy|monitor|uptime|pingdom|statuscake/i;

function londonYmd(reference = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(reference);
}

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(
    new RegExp(
      `(?:^|; )${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^;]*)`,
    ),
  );
  return match ? decodeURIComponent(match[1]!) : null;
}

function writeCookie(name: string, value: string): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
}

function alreadyCountedToday(today: string): boolean {
  try {
    if (window.localStorage.getItem(STORAGE_UV_DAY) === today) return true;
  } catch {
    // private mode
  }
  return readCookie(COOKIE_UV_DAY) === today;
}

function markCountedToday(today: string): void {
  try {
    window.localStorage.setItem(STORAGE_UV_DAY, today);
  } catch {
    // ignore
  }
  writeCookie(COOKIE_UV_DAY, today);
}

function apiBase(): string {
  return (
    process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") ||
    "https://happenmcr.com/api"
  );
}

function shouldTrackPath(pathname: string): boolean {
  return !SKIP_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function looksAutomated(): boolean {
  if (navigator.webdriver) return true;
  return BOT_UA.test(navigator.userAgent);
}

/**
 * Count a unique HUMAN visitor, once per London calendar day.
 * Requires: not an automated browser, a trusted interaction (press, move,
 * type, wheel, touch) while the tab is visible, and at least MIN_DWELL_MS on
 * the page. Dedupe is localStorage + a JS-readable cookie.
 */
export function UniqueVisitBeacon() {
  const pathname = usePathname() || "/";
  const startedAt = useRef(Date.now());

  useEffect(() => {
    if (!shouldTrackPath(pathname)) return;
    if (typeof window === "undefined") return;
    if (looksAutomated()) return;

    const today = londonYmd();
    if (alreadyCountedToday(today)) return;

    let scheduled = false;
    let timer: number | undefined;

    const detach = () => {
      for (const name of HUMAN_EVENTS) {
        window.removeEventListener(name, onSignal, true);
      }
    };

    const send = (signal: string) => {
      if (document.visibilityState !== "visible") return;
      if (alreadyCountedToday(today)) return;

      try {
        if (sessionStorage.getItem(STORAGE_LOCK) === today) return;
        sessionStorage.setItem(STORAGE_LOCK, today);
      } catch {
        // ignore
      }

      void (async () => {
        try {
          // Re-check after await scheduling (React Strict Mode / fast remount).
          if (alreadyCountedToday(today)) return;

          const res = await fetch(`${apiBase()}/stats/unique-visit`, {
            method: "POST",
            cache: "no-store",
            headers: { "content-type": "application/json" },
            credentials: "omit",
            body: JSON.stringify({
              v: 2,
              signal,
              dwellMs: Date.now() - startedAt.current,
            }),
          });
          if (!res.ok) {
            try {
              sessionStorage.removeItem(STORAGE_LOCK);
            } catch {
              // ignore
            }
            return;
          }
          markCountedToday(today);
        } catch {
          try {
            sessionStorage.removeItem(STORAGE_LOCK);
          } catch {
            // ignore
          }
        }
      })();
    };

    function onSignal(event: Event) {
      // Synthetic events dispatched by scripts are not trusted.
      if (scheduled || !event.isTrusted) return;
      if (document.visibilityState !== "visible") return;

      scheduled = true;
      detach();
      const signal = event.type;
      const remaining = Math.max(
        0,
        MIN_DWELL_MS - (Date.now() - startedAt.current),
      );
      timer = window.setTimeout(() => send(signal), remaining);
    }

    for (const name of HUMAN_EVENTS) {
      window.addEventListener(name, onSignal, { capture: true, passive: true });
    }

    return () => {
      detach();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pathname]);

  return null;
}
