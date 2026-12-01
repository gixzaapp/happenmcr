import type { Event } from "@happenmcr/types";
import { londonYmd } from "@/lib/format";

/** Past shows stay reachable but drop out of the index after this window. */
export const EVENT_INDEX_RETENTION_DAYS = 7;

/** Descriptions shorter than this are treated as thin for indexing. */
export const THIN_DESCRIPTION_CHARS = 80;

/**
 * Longest run we trust for indexing. Scraped listings often carry end dates
 * years ahead (e.g. a 2024 show ending in 2029); submissions are capped at 31 days.
 */
export const MAX_EVENT_RUN_DAYS = 31;

const DAY_MS = 24 * 60 * 60 * 1000;

/** End of the event, with the run length capped at MAX_EVENT_RUN_DAYS. */
export function effectiveEventEndMs(
  event: Pick<Event, "start_time" | "end_time">,
): number {
  const start = new Date(event.start_time).getTime();
  const rawEnd = event.end_time ? new Date(event.end_time).getTime() : start;
  if (!Number.isFinite(start)) return rawEnd;
  if (!Number.isFinite(rawEnd)) return start;
  return Math.min(rawEnd, start + MAX_EVENT_RUN_DAYS * DAY_MS);
}

/** True when the event ended (or started) more than retention days ago. */
export function isEventExpiredForIndex(
  event: Pick<Event, "start_time" | "end_time">,
  now = new Date(),
): boolean {
  const endMs = effectiveEventEndMs(event);
  if (!Number.isFinite(endMs)) return false;
  const cutoff = now.getTime() - EVENT_INDEX_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return endMs < cutoff;
}

export function isThinEventDescription(
  description: string | null | undefined,
): boolean {
  const text = (description ?? "").replace(/\s+/g, " ").trim();
  return text.length < THIN_DESCRIPTION_CHARS;
}

/**
 * Original copy = written by HappenMCR (custom_intro) or by the organiser who
 * submitted it. Scraped and ticketing-feed descriptions are copied text shared
 * across many sites, so they don't qualify on their own.
 */
export function hasOriginalEventCopy(event: Event): boolean {
  if (event.custom_intro?.trim()) return true;
  return (
    event.source === "community" && !isThinEventDescription(event.description)
  );
}

/**
 * Whether search engines should index this event detail page.
 * Only pages with original copy, still current (see retention window), are indexed.
 * Everything else stays reachable through date/category pages but is noindex.
 */
export function shouldIndexEventPage(event: Event, now = new Date()): boolean {
  if (isEventExpiredForIndex(event, now)) return false;
  return hasOriginalEventCopy(event);
}

/** Minimum events before a `/events/date/YYYY-MM-DD` page is indexed / sitemap'd. */
export const MIN_DATE_EVENTS_FOR_INDEX = 3;

/**
 * Date hubs: only index today/future days with enough listings.
 * Past calendar days stay reachable but noindex (soft-404 / bloat risk).
 */
export function shouldIndexDatePage(
  ymd: string,
  eventCount: number,
  todayYmd: string = londonYmd(),
): boolean {
  if (ymd < todayYmd) return false;
  return eventCount >= MIN_DATE_EVENTS_FOR_INDEX;
}

/** Fallback body when the feed left no useful description. */
export function buildEventFallbackCopy(event: Event, whenLabel: string): string {
  const where = event.venue_name?.trim() || "Manchester";
  const statusNote =
    event.status === "postponed"
      ? " This listing is marked postponed — check the organiser page for a new date."
      : event.status === "cancelled"
        ? " This listing is marked cancelled."
        : "";
  return `${event.title} at ${where} — ${whenLabel}. Listed on HappenMCR, Manchester’s local what’s-on guide.${statusNote}`;
}
