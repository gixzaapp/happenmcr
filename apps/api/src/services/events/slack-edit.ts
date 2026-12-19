import { prisma } from "../../db.js";
import { parseLondonDateTime } from "../../lib/dates.js";

const MAX_EVENT_SPAN_DAYS = 31;
const STATUSES = new Set(["scheduled", "postponed", "cancelled"]);
const SLACK_TEXT_MAX = 3000;

export type SlackEventEdit = {
  title: string;
  venueName: string;
  venueAddress: string;
  description: string;
  start: string;
  end: string;
  status: string;
  imageUrl: string;
};

export class SlackEventEditError extends Error {
  constructor(
    message: string,
    readonly field?: keyof SlackEventEdit,
  ) {
    super(message);
  }
}

export function slackEventEditorIds(): Set<string> {
  const raw = process.env.SLACK_EVENT_EDITOR_IDS?.trim() || "";
  return new Set(
    raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

export function isSlackEventEditor(userId: string | undefined): boolean {
  if (!userId) return false;
  const allowed = slackEventEditorIds();
  return allowed.size > 0 && allowed.has(userId);
}

/** Event id from a bare id or a HappenMCR event URL. */
export function parseEventIdFromSlackText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const fromUrl = /\/events\/[^/\s]*-([a-z0-9]{20,})\b/i.exec(trimmed);
  if (fromUrl?.[1]) return fromUrl[1];

  const bare = trimmed.replace(/^<|>$/g, "");
  if (/^[a-z0-9]{20,}$/i.test(bare)) return bare;
  return null;
}

export function formatLondonWall(date: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export async function loadEventForSlackEdit(eventId: string) {
  return prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      description: true,
      startTime: true,
      endTime: true,
      venueName: true,
      venueAddress: true,
      status: true,
      imageUrl: true,
      source: true,
    },
  });
}

export function assertDescriptionFitsSlack(description: string | null): void {
  if ((description ?? "").length > SLACK_TEXT_MAX) {
    throw new SlackEventEditError(
      `This description is longer than ${SLACK_TEXT_MAX} characters, so Slack cannot edit it.`,
    );
  }
}

function requireText(
  value: string,
  field: keyof SlackEventEdit,
  label: string,
  max: number,
): string {
  const trimmed = value.trim();
  if (!trimmed) throw new SlackEventEditError(`${label} is required.`, field);
  if (trimmed.length > max) {
    throw new SlackEventEditError(`${label} is too long.`, field);
  }
  return trimmed;
}

export async function applySlackEventEdit(
  eventId: string,
  edit: SlackEventEdit,
) {
  const title = requireText(edit.title, "title", "Title", 200);
  const venueName = requireText(edit.venueName, "venueName", "Venue", 200);
  const venueAddress = edit.venueAddress.trim();
  if (venueAddress.length > 300) {
    throw new SlackEventEditError("Address is too long.", "venueAddress");
  }

  const description = edit.description.trim();
  if (description.length > SLACK_TEXT_MAX) {
    throw new SlackEventEditError(
      `Description must be ${SLACK_TEXT_MAX} characters or fewer.`,
      "description",
    );
  }

  const status = edit.status.trim().toLowerCase();
  if (!STATUSES.has(status)) {
    throw new SlackEventEditError(
      "Status must be scheduled, postponed, or cancelled.",
      "status",
    );
  }

  const startTime = parseLondonDateTime(edit.start);
  if (!startTime) {
    throw new SlackEventEditError(
      "Start must be YYYY-MM-DDTHH:mm in UK time.",
      "start",
    );
  }

  let endTime: Date | null = null;
  if (edit.end.trim()) {
    endTime = parseLondonDateTime(edit.end);
    if (!endTime) {
      throw new SlackEventEditError(
        "End must be YYYY-MM-DDTHH:mm in UK time, or blank.",
        "end",
      );
    }
    if (endTime.getTime() <= startTime.getTime()) {
      throw new SlackEventEditError("End must be after the start.", "end");
    }
    const spanDays =
      (endTime.getTime() - startTime.getTime()) / (24 * 60 * 60 * 1000);
    if (spanDays > MAX_EVENT_SPAN_DAYS) {
      throw new SlackEventEditError(
        `Events can run for up to ${MAX_EVENT_SPAN_DAYS} days.`,
        "end",
      );
    }
  }

  const imageUrl = edit.imageUrl.trim();
  if (imageUrl && !/^https:\/\//i.test(imageUrl)) {
    throw new SlackEventEditError("Image URL must start with https://.", "imageUrl");
  }

  const existing = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true },
  });
  if (!existing) {
    throw new SlackEventEditError("Event not found.");
  }

  return prisma.event.update({
    where: { id: eventId },
    data: {
      title,
      venueName,
      venueAddress: venueAddress || null,
      description: description || null,
      startTime,
      endTime,
      status,
      manualEditAt: new Date(),
      ...(imageUrl ? { imageUrl } : {}),
    },
    select: {
      id: true,
      title: true,
      venueName: true,
      venueAddress: true,
      startTime: true,
      endTime: true,
      status: true,
    },
  });
}
