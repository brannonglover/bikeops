type LineItem = {
  quantity?: number | null;
  unitPrice: unknown;
};

type DerivedPaymentStatus = "UNPAID" | "PENDING" | "PAID" | "REFUNDED";

function toCents(amount: number): number {
  return Math.round(amount * 100);
}

function parseMoney(value: unknown): number {
  const parsed =
    typeof value === "string" ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function roundCurrency(amount: number): number {
  return Math.round(amount * 100) / 100;
}

export function computeLineItemsTotal(items: LineItem[] | null | undefined): number {
  const total = (items ?? []).reduce((sum, item) => {
    return sum + parseMoney(item.unitPrice) * (item.quantity || 1);
  }, 0);
  return roundCurrency(total);
}

/**
 * A job's tax and discount settings as the API sends them. Missing fields
 * (an older server) count as "no tax, no discount".
 */
export type JobPricing = {
  taxRatePercent?: unknown;
  taxServices?: boolean | null;
  taxProducts?: boolean | null;
  taxExempt?: boolean | null;
  discountType?: "AMOUNT" | "PERCENT" | string | null;
  discountValue?: unknown;
};

export type JobTotals = {
  servicesTotal: number;
  productsTotal: number;
  /** Sum of every line, before discount and tax. */
  itemsTotal: number;
  discount: number;
  /** Discounted amount the tax is charged on. */
  taxableAmount: number;
  taxRatePercent: number;
  tax: number;
  /** What the customer owes in all: items − discount + tax. */
  total: number;
};

/**
 * Mirror of computeJobTotals in apps/web/src/lib/job-payments.ts — keep the two
 * in step. The discount comes off first and is spread over taxed and untaxed
 * lines in proportion.
 */
export function computeJobTotals(
  input: JobPricing & {
    jobServices?: LineItem[] | null;
    jobProducts?: LineItem[] | null;
  }
): JobTotals {
  const servicesTotal = computeLineItemsTotal(input.jobServices);
  const productsTotal = computeLineItemsTotal(input.jobProducts);
  const itemsTotal = roundCurrency(servicesTotal + productsTotal);

  const discountValue = Math.max(0, parseMoney(input.discountValue));
  let discount = 0;
  if (input.discountType === "AMOUNT") discount = discountValue;
  else if (input.discountType === "PERCENT")
    discount = (itemsTotal * Math.min(discountValue, 100)) / 100;
  discount = roundCurrency(Math.min(Math.max(0, discount), itemsTotal));

  const rate = input.taxExempt ? 0 : Math.max(0, parseMoney(input.taxRatePercent));
  const taxedLines =
    (input.taxServices ? servicesTotal : 0) + (input.taxProducts ? productsTotal : 0);
  const taxableAmount =
    itemsTotal > 0 && rate > 0
      ? roundCurrency(taxedLines - discount * (taxedLines / itemsTotal))
      : 0;
  const tax = roundCurrency(Math.max(0, (taxableAmount * rate) / 100));

  return {
    servicesTotal,
    productsTotal,
    itemsTotal,
    discount,
    taxableAmount,
    taxRatePercent: rate,
    tax,
    total: roundCurrency(itemsTotal - discount + tax),
  };
}

export function getJobPaymentSummary(input: {
  currentStatus?: string | null;
  subtotal: number;
  totalPaid: number;
}): {
  isPaidInFull: boolean;
  paymentStatus: DerivedPaymentStatus;
  remaining: number;
  subtotal: number;
  totalPaid: number;
} {
  const subtotal = roundCurrency(input.subtotal);
  const totalPaid = roundCurrency(input.totalPaid);
  // Same 1¢ allowance as the server, for card-surcharge rounding.
  const rawRemainingCents = Math.max(0, toCents(subtotal) - toCents(totalPaid));
  const remainingCents =
    rawRemainingCents <= 1 && toCents(totalPaid) > 0 ? 0 : rawRemainingCents;
  const remaining = remainingCents / 100;
  const isPaidInFull = remainingCents === 0 && toCents(subtotal) > 0;

  let paymentStatus: DerivedPaymentStatus;
  if (isPaidInFull) {
    paymentStatus = "PAID";
  } else if (toCents(totalPaid) > 0) {
    paymentStatus = "PENDING";
  } else if (String(input.currentStatus ?? "").toUpperCase() === "REFUNDED") {
    paymentStatus = "REFUNDED";
  } else {
    paymentStatus = "UNPAID";
  }

  return {
    isPaidInFull,
    paymentStatus,
    remaining,
    subtotal,
    totalPaid,
  };
}
