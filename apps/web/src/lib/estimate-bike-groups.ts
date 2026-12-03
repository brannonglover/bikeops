/**
 * Splits estimate lines into one section per bike, for jobs with more than one
 * bike. Pure, so the staff tab, the customer approval card and the emails all
 * break an estimate out the same way.
 */

export type EstimateBikeRef = { id: string; name: string };

export type EstimateBikeGroup<T> = {
  /** null for lines not tied to one bike. */
  jobBikeId: string | null;
  /** Bike name, or null for the lines not tied to one bike. */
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
 * unnamed group when there's nothing to break out: fewer than two bikes, or no
 * line is tied to a bike. Empty bikes are left out unless `keepEmpty` is set.
 */
export function groupEstimateItemsByBike<T extends { jobBikeId: string | null }>(
  items: T[],
  bikes: EstimateBikeRef[],
  lineTotal: (item: T) => number,
  options: { keepEmpty?: boolean } = {}
): EstimateBikeGroup<T>[] {
  const subtotal = (list: T[]) => round(list.reduce((sum, i) => sum + lineTotal(i), 0));
  const known = new Set(bikes.map((b) => b.id));
  const anyAssigned = items.some((i) => i.jobBikeId && known.has(i.jobBikeId));

  if (bikes.length < 2 || (!anyAssigned && !options.keepEmpty)) {
    return [{ jobBikeId: null, name: null, items, subtotal: subtotal(items) }];
  }

  const groups: EstimateBikeGroup<T>[] = bikes.map((b) => {
    const list = items.filter((i) => i.jobBikeId === b.id);
    return { jobBikeId: b.id, name: b.name, items: list, subtotal: subtotal(list) };
  });
  const rest = items.filter((i) => !i.jobBikeId || !known.has(i.jobBikeId));
  groups.push({ jobBikeId: null, name: WHOLE_JOB_LABEL, items: rest, subtotal: subtotal(rest) });

  return options.keepEmpty ? groups : groups.filter((g) => g.items.length > 0);
}

/** "Nickname", else "Make Model". */
export function estimateBikeName(b: { make: string; model?: string | null; nickname?: string | null }): string {
  return b.nickname?.trim() || [b.make, b.model].filter(Boolean).join(" ").trim() || "Bike";
}
