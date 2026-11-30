/** Safe for client and server — no image processing imports. */
export type EventImageVariant = "og" | "hero" | "card";

/** Public path for an already-resized event image. */
export function eventMediaPath(
  eventId: string,
  variant: EventImageVariant = "hero",
): string {
  return `/media/event/${encodeURIComponent(eventId)}?v=${variant}`;
}
