/**
 * Estimate types and helpers for the staff Estimate tab. Mirrors
 * apps/web/src/lib/job-estimates.ts (SerializedEstimate) and
 * apps/web/src/lib/estimate-bike-groups.ts, so an estimate is broken out
 * per bike the same way on web, mobile and the customer's approval page.
 */

export type EstimateStatus = "SENT" | "RESPONDED" | "CANCELLED";
export type EstimateDecision = "PENDING" | "APPROVED" | "DECLINED";

export type EstimateItem = {
  id: string;
  kind: string;
  name: string;
  description: string | null;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  jobBikeId: string | null;
  decision: EstimateDecision;
};

export type Estimate = {
  id: string;
  jobId: string;
  status: EstimateStatus;
  message: string | null;
  sentAt: string;
  sentBySms: boolean;
  sentByEmail: boolean;
  sentByPush: boolean;
  respondedAt: string | null;
  respondedByStaff: boolean;
  customerComment: string | null;
  total: number;
  approvedTotal: number;
  items: EstimateItem[];
};

export type EstimateDelivery = {
  sms: boolean;
  email: boolean;
  push: boolean;
  notSentReason: string | null;
};

export type EstimateBikeRef = { id: string; name: string };

export type EstimateBikeGroup<T> = {
  /** null for lines not tied to one bike. */
  jobBikeId: string | null;
  /** Bike name, or null for an estimate that isn't broken out. */
  name: string | null;
  items: T[];
  subtotal: number;
};

/** Heading for the lines that aren't tied to one bike. */
export const WHOLE_JOB_LABEL = "Whole job";

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Groups items by bike, in the order the bikes are given, with lines not tied
 * to a bike (or tied to a bike no longer on the job) last. Returns a single
 * unnamed group when there's nothing to break out.
 */
export function groupEstimateItemsByBike<T extends { jobBikeId: string | null }>(
  items: T[],
  bikes: EstimateBikeRef[],
  lineTotal: (item: T) => number
): EstimateBikeGroup<T>[] {
  const subtotal = (list: T[]) => round(list.reduce((sum, i) => sum + lineTotal(i), 0));
  const known = new Set(bikes.map((b) => b.id));
  const anyAssigned = items.some((i) => i.jobBikeId && known.has(i.jobBikeId));

  if (bikes.length < 2 || !anyAssigned) {
    return [{ jobBikeId: null, name: null, items, subtotal: subtotal(items) }];
  }

  const groups: EstimateBikeGroup<T>[] = bikes.map((b) => {
    const list = items.filter((i) => i.jobBikeId === b.id);
    return { jobBikeId: b.id, name: b.name, items: list, subtotal: subtotal(list) };
  });
  const rest = items.filter((i) => !i.jobBikeId || !known.has(i.jobBikeId));
  groups.push({ jobBikeId: null, name: WHOLE_JOB_LABEL, items: rest, subtotal: subtotal(rest) });

  return groups.filter((g) => g.items.length > 0);
}

/** "Nickname", else "Make Model". */
export function estimateBikeName(b: {
  make: string;
  model?: string | null;
  nickname?: string | null;
}): string {
  return b.nickname?.trim() || [b.make, b.model].filter(Boolean).join(" ").trim() || "Bike";
}

/** "by app, text, email", or "" when nothing was delivered. */
export function estimateDeliveryLabel(e: Estimate): string {
  const channels = [e.sentByPush && "app", e.sentBySms && "text", e.sentByEmail && "email"].filter(
    Boolean
  ) as string[];
  return channels.length ? `by ${channels.join(", ")}` : "";
}

export function formatEstimateWhen(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
