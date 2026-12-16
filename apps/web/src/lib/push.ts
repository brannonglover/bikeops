import { prisma } from "@/lib/db";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/**
 * The staff app's ring, named on both sides of the push.
 *
 * iOS takes the sound by filename; Android takes it from the channel, and
 * drops outright any notification naming a channel the device has not created
 * yet. Both must match lib/notifications.ts in the staff app — and because the
 * ringtone is bundled into the binary and an Android channel's settings freeze
 * the first time it is created, an app build carrying them has to reach staff
 * devices before this server starts asking for them.
 */
export const INCOMING_CALL_SOUND = "incoming_call.wav";
export const INCOMING_CALL_CHANNEL_ID = "incoming_call_v1";

interface ExpoPushMessage {
  to: string;
  /** "default" for the stock notification tone, or a filename bundled in the app. */
  sound?: string | null;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  badge?: number;
  /** Android only — which notification channel rings, vibrates and shows this. */
  channelId?: string;
  /** "high" wakes a dozing Android device instead of batching for later. */
  priority?: "default" | "normal" | "high";
  /** iOS only — "time-sensitive" lets it through Focus modes. */
  interruptionLevel?: "active" | "critical" | "passive" | "time-sensitive";
  /**
   * Replaces an earlier notification instead of stacking beneath it.
   *
   * iOS maps this to `apns-collapse-id`, which both coalesces pushes in
   * transit and swaps out the alert already on screen. Android maps it to
   * FCM's `collapse_key`, which only dedupes in transit — a device that was
   * offline gets the newest and drops the rest — so `tag` is needed as well
   * to replace what is already in the shade.
   */
  collapseId?: string;
  /** Android only — replaces the displayed notification carrying the same tag. */
  tag?: string;
}

interface ExpoPushTicket {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

function isExpoPushToken(token: string): boolean {
  return /^ExponentPushToken\[.+\]$/.test(token) || /^ExpoPushToken\[.+\]$/.test(token);
}

async function sendPushToTokens(
  tokens: string[],
  message: Omit<ExpoPushMessage, "to">
): Promise<void> {
  const valid = tokens.filter(isExpoPushToken);
  if (valid.length === 0) return;

  const messages: ExpoPushMessage[] = valid.map((to) => ({ to, ...message }));

  try {
    const res = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Accept-Encoding": "gzip, deflate",
      },
      body: JSON.stringify(messages),
    });

    if (!res.ok) {
      console.error("Expo push error:", res.status, await res.text());
      return;
    }

    const result = (await res.json()) as { data: ExpoPushTicket[] };
    const tickets = result.data ?? [];

    // Expo answers 200 even when it refuses individual messages, so the
    // per-ticket status is the only place a failed push shows up. Leaving it
    // unlogged made a push that never arrived look exactly like one that did,
    // which is worth a line even though nothing here can retry it.
    const failures = tickets.filter((t) => t.status === "error");
    if (failures.length > 0) {
      console.error(
        `[push] Expo rejected ${failures.length}/${tickets.length} message(s):`,
        failures.map((t) => t.details?.error ?? t.message ?? "unknown").join(", ")
      );
    }

    // Clean up stale tokens that are no longer registered
    const staleTokens: string[] = [];
    tickets.forEach((ticket, i) => {
      if (ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
        staleTokens.push(valid[i]);
      }
    });
    if (staleTokens.length > 0) {
      await prisma.pushToken
        .deleteMany({ where: { token: { in: staleTokens } } })
        .catch(() => {});
    }
  } catch (err) {
    console.error("Push send error:", err);
  }
}

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /**
   * How loudly this one should arrive. Left out, a notification gets the
   * stock tone on the default channel, which is right for everything that can
   * wait; an inbound call cannot, so it sets all of these.
   */
  sound?: string;
  channelId?: string;
  priority?: "default" | "normal" | "high";
  interruptionLevel?: "active" | "critical" | "passive" | "time-sensitive";
  /**
   * Identifies the one notification this is, for anything sent more than once.
   *
   * A repeated alert is how an inbound call rings, and without this each
   * repeat is a separate row in the shade: a single call leaves a stack of
   * identical "Incoming call" alerts behind it. Set to the same value on
   * every repeat and the device shows one notification that keeps refreshing.
   */
  collapseKey?: string;
  /**
   * The number on the app icon once this arrives. iOS only changes the icon
   * badge from a push that carries one, so leaving it out keeps whatever
   * number the app last set — stale until someone opens the app.
   */
  badge?: number;
}

/** The fields Expo sends, with the defaults every ordinary notification uses. */
function toExpoMessage(payload: PushPayload): Omit<ExpoPushMessage, "to"> {
  return {
    title: payload.title,
    body: payload.body,
    data: payload.data,
    sound: payload.sound ?? "default",
    ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
    ...(payload.channelId ? { channelId: payload.channelId } : {}),
    ...(payload.priority ? { priority: payload.priority } : {}),
    ...(payload.interruptionLevel
      ? { interruptionLevel: payload.interruptionLevel }
      : {}),
    // One key on the way in, both platforms' spellings on the way out —
    // neither field alone replaces a notification on both.
    ...(payload.collapseKey
      ? { collapseId: payload.collapseKey, tag: payload.collapseKey }
      : {}),
  };
}

/** True when the customer has registered the mobile app for this shop (push token present). */
export async function customerHasPushTokens(
  shopId: string,
  customerId: string
): Promise<boolean> {
  const count = await prisma.pushToken.count({ where: { shopId, customerId } });
  return count > 0;
}

export async function sendPushToCustomer(
  shopId: string,
  customerId: string,
  payload: PushPayload
): Promise<void> {
  const records = await prisma.pushToken.findMany({ where: { shopId, customerId } });
  console.log(
    `[push] sending "${payload.title}" to ${records.length} staff device(s) in shop ${shopId}`
  );
  await sendPushToTokens(
    records.map((r) => r.token),
    toExpoMessage(payload)
  );
}

/**
 * The staff app's icon badge: inbox threads whose newest message is an unread
 * one from the customer, plus jobs waiting on approval. Must count the same
 * things as getStaffBadgeCount in the staff app (src/hooks/useNotifications.ts),
 * which replaces this number the moment the app is opened.
 */
export async function getStaffBadgeCount(shopId: string): Promise<number> {
  const [conversations, pendingApprovals] = await Promise.all([
    prisma.conversation.findMany({
      where: { shopId, archived: false, jobId: null },
      orderBy: { updatedAt: "desc" },
      take: 200,
      select: {
        staffLastReadAt: true,
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { sender: true, createdAt: true },
        },
      },
    }),
    prisma.job.count({
      where: { shopId, archivedAt: null, stage: "PENDING_APPROVAL" },
    }),
  ]);

  const unread = conversations.filter((c) => {
    const last = c.messages[0];
    if (!last || last.sender !== "CUSTOMER") return false;
    return !c.staffLastReadAt || last.createdAt > c.staffLastReadAt;
  }).length;

  return unread + pendingApprovals;
}

export async function sendPushToAllStaff(shopId: string, payload: PushPayload): Promise<void> {
  const records = await prisma.pushToken.findMany({
    where: { shopId, userId: { not: null } },
  });
  if (records.length === 0) {
    console.warn(
      `[push] No staff push tokens for shop ${shopId} — open the staff app on a device and allow notifications`
    );
    return;
  }
  console.log(
    `[push] sending "${payload.title}" to ${records.length} staff device(s) in shop ${shopId}`
  );
  // A call's ring repeats every few seconds and changes nothing the badge
  // counts, so it keeps the number already on the icon.
  const isCall = payload.data?.type === "incoming_call";
  const badge =
    payload.badge ??
    (isCall ? undefined : await getStaffBadgeCount(shopId).catch(() => undefined));
  await sendPushToTokens(
    records.map((r) => r.token),
    toExpoMessage({ ...payload, badge })
  );
}
