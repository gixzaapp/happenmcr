import { Router, type Router as ExpressRouter, type Request } from "express";
import {
  approveSubmission,
  rejectSubmission,
  SubmissionReviewError,
} from "../services/submit-event/review.js";
import {
  openSlackView,
  postSlackChannelMessage,
  verifySlackSignature,
} from "../services/slack/client.js";
import { buildSubmissionBlocks } from "../services/slack/submission-notify.js";
import {
  applySlackEventEdit,
  assertDescriptionFitsSlack,
  formatLondonWall,
  isSlackEventEditor,
  loadEventForSlackEdit,
  parseEventIdFromSlackText,
  SlackEventEditError,
  type SlackEventEdit,
} from "../services/events/slack-edit.js";

const router: ExpressRouter = Router();

const EVENT_EDIT_CALLBACK = "event_edit";

type SlackActionPayload = {
  type?: string;
  user?: { id?: string; username?: string; name?: string };
  response_url?: string;
  actions?: Array<{ action_id?: string; value?: string }>;
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<
        string,
        Record<string, { value?: string; selected_option?: { value?: string } }>
      >;
    };
  };
};

function reviewerLabel(payload: SlackActionPayload): string {
  return (
    payload.user?.username ||
    payload.user?.name ||
    payload.user?.id ||
    "slack"
  );
}

function ephemeral(text: string) {
  return { response_type: "ephemeral", text };
}

function fieldValue(
  values: NonNullable<NonNullable<SlackActionPayload["view"]>["state"]>["values"],
  blockId: string,
): string {
  const block = values?.[blockId];
  if (!block) return "";
  const action = block[blockId] ?? Object.values(block)[0];
  return action?.selected_option?.value ?? action?.value ?? "";
}

function readEventEdit(
  values: NonNullable<NonNullable<SlackActionPayload["view"]>["state"]>["values"],
): SlackEventEdit {
  return {
    title: fieldValue(values, "title"),
    venueName: fieldValue(values, "venue"),
    venueAddress: fieldValue(values, "address"),
    description: fieldValue(values, "description"),
    start: fieldValue(values, "start"),
    end: fieldValue(values, "end"),
    status: fieldValue(values, "status"),
    imageUrl: fieldValue(values, "image"),
  };
}

function plainInput(
  blockId: string,
  label: string,
  value: string,
  options?: { multiline?: boolean; optional?: boolean; hint?: string },
) {
  return {
    type: "input",
    block_id: blockId,
    optional: Boolean(options?.optional),
    label: { type: "plain_text", text: label },
    ...(options?.hint
      ? { hint: { type: "plain_text", text: options.hint } }
      : {}),
    element: {
      type: "plain_text_input",
      action_id: blockId,
      multiline: Boolean(options?.multiline),
      initial_value: value,
    },
  };
}

function eventEditView(event: {
  id: string;
  title: string;
  description: string | null;
  startTime: Date;
  endTime: Date | null;
  venueName: string | null;
  venueAddress: string | null;
  status: string;
  imageUrl: string | null;
}) {
  const status = ["scheduled", "postponed", "cancelled"].includes(event.status)
    ? event.status
    : "scheduled";

  return {
    type: "modal",
    callback_id: EVENT_EDIT_CALLBACK,
    private_metadata: event.id,
    title: { type: "plain_text", text: "Edit event" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `Event \`${event.id}\`. Times are UK local (\`YYYY-MM-DDTHH:mm\`). Leave end blank for a single sitting.`,
          },
        ],
      },
      plainInput("title", "Title", event.title),
      plainInput("venue", "Venue", event.venueName ?? ""),
      plainInput("address", "Address", event.venueAddress ?? "", {
        optional: true,
      }),
      plainInput("start", "Start", formatLondonWall(event.startTime), {
        hint: "Example: 2026-12-21T18:30",
      }),
      plainInput(
        "end",
        "End",
        event.endTime ? formatLondonWall(event.endTime) : "",
        { optional: true, hint: "Needed for multi-day listings" },
      ),
      {
        type: "input",
        block_id: "status",
        label: { type: "plain_text", text: "Status" },
        element: {
          type: "static_select",
          action_id: "status",
          initial_option: {
            text: { type: "plain_text", text: status },
            value: status,
          },
          options: ["scheduled", "postponed", "cancelled"].map((value) => ({
            text: { type: "plain_text", text: value },
            value,
          })),
        },
      },
      plainInput("description", "Description", event.description ?? "", {
        multiline: true,
        optional: true,
      }),
      plainInput("image", "Image URL", event.imageUrl ?? "", {
        optional: true,
        hint: "Leave unchanged, or paste an https:// image URL",
      }),
    ],
  };
}

router.post("/commands", async (req, res) => {
  try {
    if (!verifySlackSignature(req)) {
      res.status(401).send("invalid signature");
      return;
    }

    const userId = typeof req.body?.user_id === "string" ? req.body.user_id : "";
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const triggerId =
      typeof req.body?.trigger_id === "string" ? req.body.trigger_id : "";

    if (!isSlackEventEditor(userId)) {
      res.status(200).json(ephemeral("You cannot edit events from Slack."));
      return;
    }

    const eventId = parseEventIdFromSlackText(text);
    if (!eventId || !triggerId) {
      res
        .status(200)
        .json(
          ephemeral(
            "Usage: `/happen-event` followed by the event id or HappenMCR event URL.",
          ),
        );
      return;
    }

    const event = await loadEventForSlackEdit(eventId);
    if (!event) {
      res.status(200).json(ephemeral(`No event found for \`${eventId}\`.`));
      return;
    }

    try {
      assertDescriptionFitsSlack(event.description);
    } catch (error) {
      const message =
        error instanceof SlackEventEditError
          ? error.message
          : "Could not open the editor.";
      res.status(200).json(ephemeral(message));
      return;
    }

    await openSlackView({
      triggerId,
      view: eventEditView(event),
    });
    res.status(200).send();
  } catch (error) {
    console.error("[slack] command failed", error);
    if (!res.headersSent) {
      res.status(200).json(ephemeral("Could not open the event editor."));
    }
  }
});

async function handleEventEditSubmission(
  payload: SlackActionPayload,
  res: import("express").Response,
) {
  const userId = payload.user?.id;
  if (!isSlackEventEditor(userId)) {
    res.status(200).json({
      response_action: "errors",
      errors: { title: "You cannot edit events from Slack." },
    });
    return;
  }

  const eventId = payload.view?.private_metadata?.trim() || "";
  const edit = readEventEdit(payload.view?.state?.values);

  try {
    const updated = await applySlackEventEdit(eventId, edit);
    res.status(200).json({});

    const channel = process.env.SLACK_SUBMISSIONS_CHANNEL_ID?.trim();
    if (channel) {
      const when = formatLondonWall(updated.startTime);
      const until = updated.endTime
        ? ` to ${formatLondonWall(updated.endTime)}`
        : "";
      void postSlackChannelMessage({
        channel,
        text: `Event updated by ${reviewerLabel(payload)}: *${updated.title}* at ${updated.venueName ?? "venue TBC"} (${when}${until}, ${updated.status}). https://happenmcr.com/events/${updated.id}`,
      }).catch((error) => {
        console.error("[slack] event edit notice failed", error);
      });
    }

    console.info(`[slack] event edited id=${eventId} by=${userId}`);
  } catch (error) {
    if (error instanceof SlackEventEditError) {
      const block =
        error.field === "venueName"
          ? "venue"
          : error.field === "venueAddress"
            ? "address"
            : error.field === "imageUrl"
              ? "image"
              : error.field;
      res.status(200).json({
        response_action: "errors",
        errors: { [block || "title"]: error.message },
      });
      return;
    }
    console.error("[slack] event edit failed", error);
    res.status(200).json({
      response_action: "errors",
      errors: { title: "Could not save the event." },
    });
  }
}

router.post("/interactions", async (req, res) => {
  try {
    console.info("[slack] interaction received");

    if (!verifySlackSignature(req)) {
      res.status(401).send("invalid signature");
      return;
    }

    const rawPayload =
      typeof req.body?.payload === "string" ? req.body.payload : "";
    if (!rawPayload) {
      console.error("[slack] missing payload field");
      res.status(400).send("missing payload");
      return;
    }

    const payload = JSON.parse(rawPayload) as SlackActionPayload;
    if (
      payload.type === "view_submission" &&
      payload.view?.callback_id === EVENT_EDIT_CALLBACK
    ) {
      await handleEventEditSubmission(payload, res);
      return;
    }

    if (payload.type !== "block_actions") {
      res.status(200).json({});
      return;
    }

    const action = payload.actions?.[0];
    const submissionId = action?.value?.trim();
    const actionId = action?.action_id;
    if (!submissionId || !actionId) {
      res.status(200).json({});
      return;
    }

    const reviewedBy = `slack:${reviewerLabel(payload)}`;

    try {
      let state: "approved" | "rejected";
      let result;

      if (actionId === "submission_approve") {
        result = await approveSubmission(submissionId, reviewedBy);
        state = "approved";
      } else if (actionId === "submission_reject") {
        result = await rejectSubmission(submissionId, reviewedBy);
        state = "rejected";
      } else {
        res.status(200).json({});
        return;
      }

      const { text, blocks } = buildSubmissionBlocks(
        result.submission,
        state,
        reviewedBy,
      );

      // Return the updated message in the ack (Slack replaces the original).
      res.status(200).json({
        replace_original: true,
        text,
        blocks,
      });

      console.info(
        `[slack] submission ${state} id=${submissionId} by=${reviewedBy}`,
      );
    } catch (error) {
      const message =
        error instanceof SubmissionReviewError
          ? error.message
          : "Could not update submission.";
      console.error("[slack] interaction failed", error);
      res.status(200).json({
        replace_original: false,
        text: `Could not process submission: ${message}`,
        response_type: "ephemeral",
      });
    }
  } catch (error) {
    console.error("[slack] interactions error", error);
    if (!res.headersSent) {
      res.status(500).send("error");
    }
  }
});

export default router;

export type SlackRawBodyRequest = Request & { rawBody?: Buffer };
