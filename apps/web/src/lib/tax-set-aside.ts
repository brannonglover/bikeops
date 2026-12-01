import {
  computeJobTotals,
  paymentAmountTowardJob,
  roundCurrency,
  type JobTotalsInput,
} from "@/lib/job-payments";
import { toCalendarDateInTimezone } from "@/lib/timezone";

/**
 * How much of what the shop takes in to put aside for quarterly estimated
 * income taxes. Pure (no database) so it can be tested on its own; the
 * loading lives in tax-set-aside-server.ts.
 *
 * Only card payments (anything taken through Stripe) count; cash does not.
 * Each one counts what it put toward the bill (card surcharge left out), less
 * its share of the job's sales tax, which is owed to
 * the state rather than earned, and its share of the parts' cost. What's left
 * is a rough profit, and the set-aside is the shop's rate of that. Other
 * expenses (rent, tools) aren't known here, so the figure leans high, which
 * is the safe side to be wrong on.
 *
 * A refund is one row with no record of whether card or cash went back, so it
 * is split the way the refund route splits it: card first, up to what the job
 * was paid by card, and only that card part comes off.
 */

export type EstimatedTaxPeriod = {
  /** e.g. "2026-Q4" */
  key: string;
  /** e.g. "Q4 2026" */
  label: string;
  /** First and last day the period covers, YYYY-MM-DD in the shop's timezone. */
  startDate: string;
  endDate: string;
  /** When the estimated payment for the period is due, YYYY-MM-DD. */
  dueDate: string;
};

/**
 * The IRS estimated-tax periods are not calendar quarters: Jan–Mar is due
 * Apr 15, Apr–May Jun 15, Jun–Aug Sep 15, and Sep–Dec Jan 15 the next year.
 * Most states, Georgia included, use the same dates.
 */
const PERIODS: { startMonth: number; endMonth: number; endDay: number; dueMonth: number }[] = [
  { startMonth: 1, endMonth: 3, endDay: 31, dueMonth: 4 },
  { startMonth: 4, endMonth: 5, endDay: 31, dueMonth: 6 },
  { startMonth: 6, endMonth: 8, endDay: 31, dueMonth: 9 },
  { startMonth: 9, endMonth: 12, endDay: 31, dueMonth: 1 },
];

function ymd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** A due date on a weekend moves to the Monday after. (Holidays are not checked.) */
function rollOffWeekend(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  const dow = d.getUTCDay();
  if (dow === 6) d.setUTCDate(d.getUTCDate() + 2);
  else if (dow === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function periodAt(year: number, index: number): EstimatedTaxPeriod {
  const p = PERIODS[index];
  const dueYear = p.dueMonth === 1 ? year + 1 : year;
  return {
    key: `${year}-Q${index + 1}`,
    label: `Q${index + 1} ${year}`,
    startDate: ymd(year, p.startMonth, 1),
    endDate: ymd(year, p.endMonth, p.endDay),
    dueDate: rollOffWeekend(dueYear, p.dueMonth, 15),
  };
}

/** The estimated-tax period a calendar date (YYYY-MM-DD) falls in. */
export function estimatedTaxPeriodFor(calendarDate: string): EstimatedTaxPeriod {
  const year = Number(calendarDate.slice(0, 4));
  const month = Number(calendarDate.slice(5, 7));
  const index = PERIODS.findIndex((p) => month >= p.startMonth && month <= p.endMonth);
  return periodAt(year, index);
}

/** Every period from the one holding `fromDate` to the one holding `toDate`, oldest first. */
function periodsBetween(fromDate: string, toDate: string): EstimatedTaxPeriod[] {
  const last = estimatedTaxPeriodFor(toDate).key;
  let year = Number(fromDate.slice(0, 4));
  const fromMonth = Number(fromDate.slice(5, 7));
  let index = PERIODS.findIndex((p) => fromMonth >= p.startMonth && fromMonth <= p.endMonth);
  const out: EstimatedTaxPeriod[] = [];
  // Bounded so a bad date can never spin forever.
  for (let i = 0; i < 400; i++) {
    const period = periodAt(year, index);
    out.push(period);
    if (period.key === last) break;
    index += 1;
    if (index === PERIODS.length) {
      index = 0;
      year += 1;
    }
  }
  return out;
}

export type SetAsideJob = JobTotalsInput & {
  /** What the job's parts cost the shop: quantity × product cost, where the cost is known. */
  partsCost: number;
  /**
   * Everything charged to a card on the job (Stripe amounts as charged, at any
   * date), so a refund knows how much of it went back to a card.
   */
  cardCharged: number;
};

export type SetAsidePayment = {
  amount: unknown;
  status: unknown;
  paymentMethod?: string | null;
  stripePaymentIntentId?: string | null;
  createdAt: Date;
  job: SetAsideJob;
};

export type ProfitBreakdown = {
  /** Card money toward the bill (card refunds negative). */
  revenue: number;
  /** This payment's share of the job's sales tax. */
  salesTax: number;
  /** This payment's share of what the job's parts cost the shop. */
  partsCost: number;
  /** revenue − salesTax − partsCost */
  profit: number;
};

/** A Stripe payment: online card, tap to pay or the card reader. */
export function isCardPayment(payment: {
  stripePaymentIntentId?: string | null;
  paymentMethod?: string | null;
}): boolean {
  return (
    Boolean(payment.stripePaymentIntentId) &&
    String(payment.paymentMethod ?? "").toLowerCase() !== "cash"
  );
}

/**
 * What a payment counts toward the set-aside: a card payment's amount toward
 * the bill, the card part of a refund (negative), and 0 for cash.
 */
export function cardRevenue(payment: SetAsidePayment): number {
  const amount = paymentAmountTowardJob(payment);
  if (amount === 0) return 0;
  if (String(payment.paymentMethod ?? "").toLowerCase() === "refund") {
    return -Math.min(Math.abs(amount), Math.max(0, payment.job.cardCharged));
  }
  return isCardPayment(payment) ? amount : 0;
}

/** Splits one payment's card revenue into sales tax, parts cost and profit. Not rounded. */
export function paymentProfit(payment: SetAsidePayment): ProfitBreakdown {
  const revenue = cardRevenue(payment);
  const totals = computeJobTotals(payment.job);
  if (revenue === 0 || totals.total <= 0) {
    return { revenue, salesTax: 0, partsCost: 0, profit: revenue };
  }
  // The share of the bill this payment covers. A payment can overshoot the
  // bill (a tip, a later edit); the excess counts as plain revenue.
  const share = Math.max(-1, Math.min(1, revenue / totals.total));
  const salesTax = totals.tax * share;
  const partsCost = Math.max(0, payment.job.partsCost) * share;
  return { revenue, salesTax, partsCost, profit: revenue - salesTax - partsCost };
}

export type PeriodSummary = EstimatedTaxPeriod & {
  revenue: number;
  salesTax: number;
  partsCost: number;
  profit: number;
  /** What to put aside for this period: rate × profit, never below 0. */
  setAside: number;
  paymentCount: number;
  isCurrent: boolean;
};

export type TaxSetAsideSummary = {
  ratePercent: number;
  /** First day counted, YYYY-MM-DD in the shop's timezone. */
  startDate: string;
  /** Newest first. */
  periods: PeriodSummary[];
  totalSetAside: number;
  totalDeposited: number;
  /** What should be in tax savings but hasn't been recorded as moved yet. */
  toMoveNow: number;
};

export function summarizeTaxSetAside(input: {
  ratePercent: number;
  startsAt: Date;
  now: Date;
  timeZone: string;
  payments: SetAsidePayment[];
  deposits: { amount: unknown }[];
}): TaxSetAsideSummary {
  const { ratePercent, startsAt, now, timeZone } = input;
  const startDate = toCalendarDateInTimezone(startsAt, timeZone);
  const today = toCalendarDateInTimezone(now, timeZone);
  const currentKey = estimatedTaxPeriodFor(today).key;

  const byKey = new Map<string, PeriodSummary>();
  for (const period of periodsBetween(startDate, today < startDate ? startDate : today)) {
    byKey.set(period.key, {
      ...period,
      revenue: 0,
      salesTax: 0,
      partsCost: 0,
      profit: 0,
      setAside: 0,
      paymentCount: 0,
      isCurrent: period.key === currentKey,
    });
  }

  const add = (when: Date, line: ProfitBreakdown) => {
    if (when.getTime() < startsAt.getTime() || when.getTime() > now.getTime()) return;
    const bucket = byKey.get(estimatedTaxPeriodFor(toCalendarDateInTimezone(when, timeZone)).key);
    if (!bucket) return;
    bucket.revenue += line.revenue;
    bucket.salesTax += line.salesTax;
    bucket.partsCost += line.partsCost;
    bucket.profit += line.profit;
    bucket.paymentCount += 1;
  };

  for (const payment of input.payments) {
    const line = paymentProfit(payment);
    if (line.revenue === 0) continue;
    add(payment.createdAt, line);
  }

  const rate = Math.max(0, ratePercent) / 100;
  const periods = [...byKey.values()].reverse().map((p) => ({
    ...p,
    revenue: roundCurrency(p.revenue),
    salesTax: roundCurrency(p.salesTax),
    partsCost: roundCurrency(p.partsCost),
    profit: roundCurrency(p.profit),
    setAside: roundCurrency(Math.max(0, p.profit) * rate),
  }));

  const totalSetAside = roundCurrency(periods.reduce((sum, p) => sum + p.setAside, 0));
  const totalDeposited = roundCurrency(
    input.deposits.reduce((sum, d) => {
      const n = Number.parseFloat(String(d.amount));
      return Number.isFinite(n) ? sum + n : sum;
    }, 0)
  );

  return {
    ratePercent,
    startDate,
    periods,
    totalSetAside,
    totalDeposited,
    toMoveNow: roundCurrency(Math.max(0, totalSetAside - totalDeposited)),
  };
}
