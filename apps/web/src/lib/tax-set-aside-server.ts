import "server-only";

import { prisma } from "@/lib/db";
import { getShopTimezone } from "@/lib/shop-timezone";
import {
  isCardPayment,
  summarizeTaxSetAside,
  type TaxSetAsideSummary,
} from "@/lib/tax-set-aside";

export type TaxSetAsideDepositRow = {
  id: string;
  amount: number;
  /** YYYY-MM-DD */
  depositedOn: string;
  note: string | null;
};

export type TaxSetAsideResponse = TaxSetAsideSummary & {
  deposits: TaxSetAsideDepositRow[];
};

/** The shop's set-aside settings, or null when the feature is off for it. */
export async function getTaxSetAsideSettings(
  shopId: string
): Promise<{ ratePercent: number; startsAt: Date } | null> {
  const row = await prisma.appSettings.findUnique({
    where: { shopId },
    select: { incomeTaxSetAsidePercent: true, incomeTaxSetAsideStartsAt: true },
  });
  if (row?.incomeTaxSetAsidePercent == null || !row.incomeTaxSetAsideStartsAt) return null;
  return {
    ratePercent: Number(row.incomeTaxSetAsidePercent),
    startsAt: row.incomeTaxSetAsideStartsAt,
  };
}

/** The set-aside card's data, or null when the feature is off for the shop. */
export async function loadTaxSetAside(
  shopId: string,
  now = new Date()
): Promise<TaxSetAsideResponse | null> {
  const settings = await getTaxSetAsideSettings(shopId);
  if (!settings) return null;

  const [timeZone, payments, deposits] = await Promise.all([
    getShopTimezone(shopId),
    prisma.payment.findMany({
      where: { shopId, createdAt: { gte: settings.startsAt, lte: now } },
      select: {
        amount: true,
        status: true,
        paymentMethod: true,
        stripePaymentIntentId: true,
        createdAt: true,
        job: {
          select: {
            taxRatePercent: true,
            taxServices: true,
            taxProducts: true,
            taxExempt: true,
            discountType: true,
            discountValue: true,
            jobServices: { select: { quantity: true, unitPrice: true } },
            jobProducts: {
              select: { quantity: true, unitPrice: true, product: { select: { cost: true } } },
            },
            payments: {
              where: { status: "succeeded", stripePaymentIntentId: { not: null } },
              select: { amount: true, stripePaymentIntentId: true, paymentMethod: true },
            },
          },
        },
      },
    }),
    prisma.taxSetAsideDeposit.findMany({
      where: { shopId },
      orderBy: [{ depositedOn: "desc" }, { createdAt: "desc" }],
      select: { id: true, amount: true, depositedOn: true, note: true },
    }),
  ]);

  const summary = summarizeTaxSetAside({
    ratePercent: settings.ratePercent,
    startsAt: settings.startsAt,
    now,
    timeZone,
    payments: payments.map((p) => ({
      ...p,
      job: {
        ...p.job,
        // Today's product cost: lines don't keep the cost they were sold at.
        partsCost: p.job.jobProducts.reduce(
          (sum, line) =>
            line.product.cost == null ? sum : sum + Number(line.product.cost) * (line.quantity || 1),
          0
        ),
        cardCharged: p.job.payments
          .filter(isCardPayment)
          .reduce((sum, card) => sum + Number(card.amount), 0),
      },
    })),
    deposits,
  });

  return {
    ...summary,
    deposits: deposits.map((d) => ({
      id: d.id,
      amount: Number(d.amount),
      depositedOn: d.depositedOn.toISOString().slice(0, 10),
      note: d.note,
    })),
  };
}

/** Changes the rate. Returns false when the feature is off for the shop. */
export async function updateTaxSetAsideRate(shopId: string, ratePercent: number): Promise<boolean> {
  const updated = await prisma.appSettings.updateMany({
    where: { shopId, incomeTaxSetAsidePercent: { not: null } },
    data: { incomeTaxSetAsidePercent: Math.round(ratePercent * 100) / 100 },
  });
  return updated.count > 0;
}
