import "server-only";

import type { AiAssistantState, MessageSender, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { publishChatEvent } from "@/lib/realtime/publish-chat-event";
import { deliverStaffMessage } from "@/lib/chat/send-staff-message";
import { sendPushToAllStaff } from "@/lib/push";
import { ASSISTANT_MODEL, getAnthropicClient } from "@/lib/ai/client";
import {
  COLLECTED_CONTEXT_VERSION,
  EMPTY_COLLECTED_CONTEXT,
  mergeCollectedContext,
  parseCollectedContext,
  type CollectedBike,
  type CollectedIdentity,
} from "@/lib/conversation-context/ai-collected";
import {
  ASSISTANT_OUTPUT_SCHEMA,
  buildSystemPrompt,
  type AssistantTrigger,
  type AssistantTurn,
  type AssistantTurnStatus,
} from "@/lib/ai/prompt";

/**
 * Runs one turn of the AI assistant in a customer conversation.
 *
 * Every entry point lands in `runAssistantTurn`, which is the only place that
 * decides whether the assistant is allowed to speak. Callers are webhooks, so
 * it never throws: a failed turn leaves the thread exactly as a shop with the
 * feature switched off would have left it, waiting for a person.
 */

/** Thread history handed to the model. Long enough to hold a full intake chat. */
const HISTORY_LIMIT = 30;
/** Hard ceiling on what goes out over SMS, whatever the model returns. */
const MAX_REPLY_CHARS = 320;

export type { AssistantTrigger };

type TurnOutcome =
  | { ok: true; state: AiAssistantState }
  | { ok: false; reason: string };

/** Reads what a customer says as text; attachments are noted, not described. */
function describeMessage(message: {
  sender: MessageSender;
  body: string | null;
  attachments: { mimeType: string }[];
}): string {
  const text = message.body?.trim();
  if (text) return text;
  if (message.attachments.length > 0) return "[sent a photo or video]";
  return "";
}

function clampReply(reply: string): string {
  const trimmed = reply.trim().replace(/\s+/g, " ");
  if (trimmed.length <= MAX_REPLY_CHARS) return trimmed;
  // Cut at a sentence end where one is close to the limit, so a truncated
  // text doesn't read as though the shop lost signal mid-word.
  const head = trimmed.slice(0, MAX_REPLY_CHARS);
  const lastStop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (lastStop > MAX_REPLY_CHARS * 0.6) return head.slice(0, lastStop + 1);
  return `${head.slice(0, MAX_REPLY_CHARS - 1).trimEnd()}…`;
}

function stateForStatus(status: AssistantTurnStatus): AiAssistantState {
  switch (status) {
    case "gathering":
      return "ACTIVE";
    case "ready":
    case "out_of_scope":
      return "DONE";
    case "needs_human":
      return "PAUSED";
  }
}

/**
 * Parses and sanity-checks the model's structured output.
 *
 * Everything it collected goes through the same reader that guards the stored
 * JSON, so a model that returns a sentence where a name belongs is caught
 * once, in the place that defines what the shape allows.
 */
function parseTurn(raw: string): AssistantTurn | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const value = parsed as Record<string, unknown>;
  const reply = typeof value.reply === "string" ? value.reply.trim() : "";
  if (!reply) return null;

  const status =
    value.status === "ready" ||
    value.status === "out_of_scope" ||
    value.status === "needs_human"
      ? value.status
      : "gathering";

  const collected =
    parseCollectedContext({
      version: COLLECTED_CONTEXT_VERSION,
      identity: {
        firstName: value.firstName,
        lastName: value.lastName,
        email: value.email,
      },
      bikes: value.bikes,
      service: {
        symptoms: value.symptoms,
        customerSuspicions: value.customerSuspicions,
        requestedServices: value.requestedServices,
      },
      scheduling: { availability: value.availability },
    }) ?? EMPTY_COLLECTED_CONTEXT;

  return {
    reply,
    status,
    summary: typeof value.summary === "string" ? value.summary.trim() : "",
    collected,
  };
}

/**
 * Whether the assistant may speak in this thread right now.
 *
 * PAUSED and DONE mean a person owns the conversation — only staff move it out
 * of those, so nothing here does. An OFF thread can be picked up, but only when
 * no one from the shop has already replied: the assistant must never talk over
 * a conversation a person has started.
 */
async function assistantMaySpeak(
  conversation: {
    id: string;
    shopId: string;
    customerId: string;
    aiAssistantState: AiAssistantState;
  },
  trigger: AssistantTrigger
): Promise<boolean> {
  if (conversation.aiAssistantState === "ACTIVE") return true;
  if (conversation.aiAssistantState !== "OFF") return false;

  // A text opens a conversation only from someone who has never phoned the
  // shop. A caller is handled through the call itself: answered by a person,
  // or picked up by the missed-call outreach, which leaves the thread ACTIVE
  // so their follow-up texts are answered above.
  if (trigger === "inbound_sms") {
    const priorCall = await prisma.call.findFirst({
      where: {
        shopId: conversation.shopId,
        customerId: conversation.customerId,
        direction: "INBOUND",
      },
      select: { id: true },
    });
    if (priorCall) return false;
  }

  const humanReply = await prisma.message.findFirst({
    where: {
      conversationId: conversation.id,
      sender: "STAFF",
      aiGenerated: false,
    },
    select: { id: true },
  });
  return !humanReply;
}

/**
 * Whether this customer already has a booking with the shop: an open job (any
 * stage short of completed or cancelled) or a booking request waiting on
 * capacity. The assistant exists to turn an enquiry into a booking, so once
 * one exists there is nothing for it to do — the shop handles the thread.
 */
async function customerHasBooking(shopId: string, customerId: string): Promise<boolean> {
  const [openJob, waitlisted] = await Promise.all([
    prisma.job.findFirst({
      where: {
        shopId,
        customerId,
        archivedAt: null,
        stage: { notIn: ["COMPLETED", "CANCELLED"] },
      },
      select: { id: true },
    }),
    prisma.waitlistEntry.findFirst({
      where: { shopId, customerId, status: "WAITING", archivedAt: null },
      select: { id: true },
    }),
  ]);
  return Boolean(openJob || waitlisted);
}

async function notifyStaffOfHandoff({
  shopId,
  conversationId,
  customerName,
  turn,
}: {
  shopId: string;
  conversationId: string;
  customerName: string;
  turn: AssistantTurn;
}): Promise<void> {
  const title =
    turn.status === "out_of_scope"
      ? `Not a bike job — ${customerName}`
      : turn.status === "needs_human"
        ? `Assistant needs you — ${customerName}`
        : `Ready for you — ${customerName}`;

  await sendPushToAllStaff(shopId, {
    title,
    body: turn.summary || "The assistant has handed this conversation over.",
    data: { type: "new_message", conversationId },
  }).catch((error) =>
    console.error("[ai] staff handoff push failed:", error)
  );
}

/**
 * Writes back what the customer told the assistant.
 *
 * Only ever fills blanks. A name or email already on the record was put there
 * by a person or by the customer themselves, and is not overwritten by
 * something read out of a text message.
 *
 * The row is where the rest of the app looks — the inbox header, every job,
 * every email — so these three columns are still written. It is not where the
 * collection is *kept*: that is `Conversation.aiCollectedContext`, which
 * remembers that this name came out of this conversation, and holds everything
 * the row has no column for.
 */
export async function applyCollectedContact({
  shopId,
  customer,
  identity,
}: {
  shopId: string;
  customer: {
    id: string;
    firstName: string;
    lastName: string | null;
    email: string | null;
    provisional: boolean;
  };
  identity: CollectedIdentity;
}): Promise<void> {
  const data: { firstName?: string; lastName?: string; email?: string } = {};

  // A provisional contact's firstName is the formatted phone number standing in
  // for a real one, so a name from the conversation is an improvement, not an
  // overwrite. A named contact is left alone.
  //
  // The contact stays provisional either way. What the assistant read out of a
  // text message is a suggestion, and clearing the flag would retire the
  // "Create contact" step where staff confirm it.
  if (identity.firstName && customer.provisional) {
    data.firstName = identity.firstName;
  }
  if (identity.lastName && !customer.lastName) data.lastName = identity.lastName;
  if (identity.email && !customer.email) data.email = identity.email;

  if (Object.keys(data).length === 0) return;

  await prisma.customer
    .updateMany({ where: { id: customer.id, shopId }, data })
    .catch((error) => console.error("[ai] contact update failed:", error));
}

/** "2021 Trek Fuel EX 8", or whatever of that the customer actually said. */
function describeBike(bike: CollectedBike | undefined): string | null {
  if (!bike) return null;
  const named = [bike.year, bike.make, bike.model].filter(Boolean).join(" ");
  return named || bike.describedAs;
}

/**
 * Builds the staff-facing summary line stored on the conversation.
 *
 * A line, not a record — the full collection is stored beside it, so this can
 * stay short enough to read at a glance in the inbox. What the customer
 * suspects is deliberately left out: staff are being told what is waiting for
 * them, not what is wrong with the bike.
 */
function buildSummary(turn: AssistantTurn): string {
  const { identity, bikes, service } = turn.collected;
  const parts: string[] = [];
  const name = [identity.firstName, identity.lastName].filter(Boolean).join(" ");
  if (name) parts.push(name);
  if (identity.email) parts.push(identity.email);
  const bike = describeBike(bikes[0]);
  if (bike) parts.push(bike);
  if (service.requestedServices.length) {
    parts.push(`wants: ${service.requestedServices.join(", ")}`);
  } else if (service.symptoms.length) {
    parts.push(`reports: ${service.symptoms.join(", ")}`);
  }
  const collected = parts.join(" · ");
  if (turn.summary && collected) return `${turn.summary} (${collected})`;
  return turn.summary || collected || "Handed over to staff.";
}

export async function runAssistantTurn({
  shopId,
  conversationId,
  trigger,
  /** Voicemail transcript, when this turn is opening the conversation. */
  voicemailTranscript,
}: {
  shopId: string;
  conversationId: string;
  trigger: AssistantTrigger;
  voicemailTranscript?: string | null;
}): Promise<TurnOutcome> {
  try {
    const settings = await prisma.appSettings.findUnique({
      where: { shopId },
      select: {
        aiAssistantEnabled: true,
        aiAssistantKnowledge: true,
        chatEnabled: true,
      },
    });
    if (!settings?.aiAssistantEnabled) return { ok: false, reason: "disabled" };
    if (!settings.chatEnabled) return { ok: false, reason: "chat-disabled" };

    const client = getAnthropicClient();
    if (!client) {
      console.warn("[ai] ANTHROPIC_API_KEY is not set — assistant turn skipped");
      return { ok: false, reason: "no-api-key" };
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, shopId },
      select: {
        id: true,
        aiAssistantState: true,
        aiCollectedContext: true,
        archived: true,
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            smsConsent: true,
            smsConsentUpdatedAt: true,
            provisional: true,
          },
        },
      },
    });
    if (!conversation) return { ok: false, reason: "no-conversation" };
    if (conversation.archived) return { ok: false, reason: "archived" };
    const maySpeak = await assistantMaySpeak(
      { ...conversation, shopId, customerId: conversation.customer.id },
      trigger
    );
    if (!maySpeak) {
      return { ok: false, reason: `state:${conversation.aiAssistantState}` };
    }
    if (await customerHasBooking(shopId, conversation.customer.id)) {
      return { ok: false, reason: "customer-has-booking" };
    }

    const shop = await prisma.shop.findUnique({
      where: { id: shopId },
      select: { id: true, name: true, subdomain: true },
    });
    if (!shop) return { ok: false, reason: "no-shop" };

    const history = await prisma.message.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: "desc" },
      take: HISTORY_LIMIT,
      select: {
        sender: true,
        body: true,
        createdAt: true,
        attachments: { select: { mimeType: true } },
      },
    });

    const turns = history
      .slice()
      .reverse()
      .map((message) => ({
        // SYSTEM notices are shop-authored status updates, so they read as the
        // shop's own side of the thread rather than as something to reply to.
        role: message.sender === "CUSTOMER" ? ("user" as const) : ("assistant" as const),
        content: describeMessage(message),
      }))
      .filter((turn) => turn.content);

    // The model needs an opening user turn. On a missed call there is no
    // customer message at all, so the call itself is stated as the prompt.
    const opener =
      trigger === "voicemail"
        ? voicemailTranscript?.trim()
          ? `[The customer just called and left this voicemail: "${voicemailTranscript.trim()}"]`
          : "[The customer just called and left a voicemail, but there is no transcript of it.]"
        : trigger === "missed_call"
          ? "[The customer just called the shop and hung up before leaving a voicemail.]"
          : null;

    const messages: { role: "user" | "assistant"; content: string }[] = [];
    if (opener) messages.push({ role: "user", content: opener });
    messages.push(...turns);

    // A thread whose last word is the shop's has nothing to answer. This is
    // what stops the assistant talking to itself if a webhook fires twice.
    if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
      return { ok: false, reason: "nothing-to-answer" };
    }

    const knownName =
      conversation.customer.provisional
        ? null
        : [conversation.customer.firstName, conversation.customer.lastName]
            .filter(Boolean)
            .join(" ") || null;

    const response = await client.messages.create({
      model: ASSISTANT_MODEL,
      // Room for the model's own reasoning plus the JSON payload; the reply
      // itself is two sentences, but a tight ceiling here truncates the JSON
      // and costs the whole turn.
      max_tokens: 4096,
      system: buildSystemPrompt({
        shopName: shop.name,
        knowledge: settings.aiAssistantKnowledge,
        knownName,
        knownEmail: conversation.customer.email,
        trigger,
        opening: !turns.some((turn) => turn.role === "assistant"),
      }),
      messages,
      output_config: {
        // A text message back to a waiting customer is not a reasoning task,
        // and the whole turn has to finish inside Twilio's webhook window.
        effort: "low",
        format: { type: "json_schema", schema: ASSISTANT_OUTPUT_SCHEMA },
      },
    });

    if (response.stop_reason === "refusal") {
      console.warn("[ai] assistant turn refused:", response.stop_details);
      return { ok: false, reason: "refusal" };
    }

    const text = response.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");

    const turn = parseTurn(text);
    if (!turn) {
      console.error("[ai] assistant returned unusable output:", text.slice(0, 500));
      return { ok: false, reason: "unparseable" };
    }

    const nextState = stateForStatus(turn.status);
    const reply = clampReply(turn.reply);
    // What this turn understood, folded into what the conversation already
    // held. The model re-reads the whole thread each turn, so this is its
    // latest reading rather than an addition to an older one — but a turn
    // spent answering a question says nothing about the bike, and silence
    // must not erase what an earlier turn learned.
    const collected = mergeCollectedContext(
      parseCollectedContext(conversation.aiCollectedContext),
      turn.collected
    );

    const message = await prisma.message.create({
      data: {
        shopId,
        conversationId: conversation.id,
        // Sent as STAFF so the customer hears one voice from the shop and the
        // existing delivery path applies unchanged; aiGenerated is what tells
        // staff — and the auto-pause check — that a person did not write it.
        sender: "STAFF",
        body: reply,
        aiGenerated: true,
      },
      select: { id: true, conversationId: true, body: true },
    });

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        updatedAt: new Date(),
        aiAssistantState: nextState,
        aiAssistantSummary:
          nextState === "ACTIVE" ? null : buildSummary(turn),
        aiCollectedContext: collected as unknown as Prisma.InputJsonObject,
      },
    });

    await publishChatEvent("chat:message", {
      shopId,
      conversationId: conversation.id,
      messageId: message.id,
    });

    // The merged collection, not just this turn's: a name given three messages
    // ago still belongs on the record even if this turn was about something
    // else.
    await applyCollectedContact({
      shopId,
      customer: conversation.customer,
      identity: collected.identity,
    });

    await deliverStaffMessage({
      shop,
      customer: conversation.customer,
      message: { ...message, attachments: [] },
      // A caller who reached voicemail has no open thread for the usual chat
      // access check to find — the call they just placed is the thread. Their
      // consent is still checked inside deliverStaffMessage.
      bypassChatAccessGate: trigger !== "inbound_sms",
    });

    if (nextState !== "ACTIVE") {
      const customerName =
        [conversation.customer.firstName, conversation.customer.lastName]
          .filter(Boolean)
          .join(" ") || "a customer";
      await notifyStaffOfHandoff({
        shopId,
        conversationId: conversation.id,
        customerName,
        turn,
      });
    }

    return { ok: true, state: nextState };
  } catch (error) {
    // Webhooks call this; a thrown error here would fail a Twilio callback and
    // cost the shop the call log, which is worse than a missing reply.
    console.error("[ai] assistant turn failed:", {
      shopId,
      conversationId,
      trigger,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: "error" };
  }
}
