import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  estimatedTaxPeriodFor,
  paymentProfit,
  summarizeTaxSetAside,
  type SetAsideJob,
  type SetAsidePayment,
} from "./tax-set-aside";

const TZ = "America/New_York";
// Midnight Dec 1, 2026 in New York.
const STARTS_AT = new Date("2026-12-01T05:00:00Z");

/** $100 labor + $40 parts that cost the shop $15, 8% tax on parts: tax $3.20, total $143.20. */
const job: SetAsideJob = {
  taxRatePercent: 8,
  taxServices: false,
  taxProducts: true,
  taxExempt: false,
  discountType: null,
  discountValue: 0,
  jobServices: [{ quantity: 1, unitPrice: "100.00" }],
  jobProducts: [{ quantity: 2, unitPrice: "20.00" }],
  partsCost: 15,
  cardCharged: 143.2,
};

/** Taken on the card reader, so no surcharge: the whole amount goes toward the bill. */
function card(amount: number, createdAt: string, overrides: Partial<SetAsidePayment> = {}): SetAsidePayment {
  return {
    amount: amount.toFixed(2),
    status: "succeeded",
    paymentMethod: "terminal",
    stripePaymentIntentId: "pi_test",
    createdAt: new Date(createdAt),
    job,
    ...overrides,
  };
}

function cash(amount: number, createdAt: string, overrides: Partial<SetAsidePayment> = {}): SetAsidePayment {
  return card(amount, createdAt, { paymentMethod: "cash", stripePaymentIntentId: null, ...overrides });
}

function refund(amount: number, createdAt: string, overrides: Partial<SetAsidePayment> = {}): SetAsidePayment {
  return card(-amount, createdAt, { paymentMethod: "refund", stripePaymentIntentId: null, ...overrides });
}

describe("estimatedTaxPeriodFor", () => {
  it("uses the IRS periods, not calendar quarters", () => {
    assert.deepEqual(estimatedTaxPeriodFor("2026-12-01"), {
      key: "2026-Q4",
      label: "Q4 2026",
      startDate: "2026-09-01",
      endDate: "2026-12-31",
      dueDate: "2027-01-15",
    });
    assert.equal(estimatedTaxPeriodFor("2027-03-31").dueDate, "2027-04-15");
    assert.equal(estimatedTaxPeriodFor("2027-04-01").key, "2027-Q2");
    assert.equal(estimatedTaxPeriodFor("2027-05-31").dueDate, "2027-06-15");
    assert.equal(estimatedTaxPeriodFor("2027-06-01").key, "2027-Q3");
    assert.equal(estimatedTaxPeriodFor("2027-08-31").dueDate, "2027-09-15");
  });

  it("moves a due date off a weekend", () => {
    // Jan 15, 2028 is a Saturday.
    assert.equal(estimatedTaxPeriodFor("2027-10-10").dueDate, "2028-01-17");
  });
});

describe("paymentProfit", () => {
  it("takes out the sales tax and the parts cost", () => {
    const p = paymentProfit(card(143.2, "2026-12-02T15:00:00Z"));
    assert.equal(p.revenue, 143.2);
    assert.ok(Math.abs(p.salesTax - 3.2) < 1e-9);
    assert.ok(Math.abs(p.partsCost - 15) < 1e-9);
    assert.ok(Math.abs(p.profit - 125) < 1e-9);
  });

  it("a part payment takes its share of each", () => {
    const p = paymentProfit(card(71.6, "2026-12-02T15:00:00Z"));
    assert.ok(Math.abs(p.salesTax - 1.6) < 1e-9);
    assert.ok(Math.abs(p.partsCost - 7.5) < 1e-9);
    assert.ok(Math.abs(p.profit - 62.5) < 1e-9);
  });

  it("a refund takes profit back out", () => {
    const p = paymentProfit(refund(143.2, "2026-12-03T15:00:00Z"));
    assert.ok(Math.abs(p.profit + 125) < 1e-9);
  });

  it("cash counts for nothing", () => {
    assert.deepEqual(paymentProfit(cash(143.2, "2026-12-02T15:00:00Z")), {
      revenue: 0,
      salesTax: 0,
      partsCost: 0,
      profit: 0,
    });
  });

  it("a refund on a job paid partly in cash takes back only the card part", () => {
    // $100 by card, $43.20 in cash, then all $143.20 refunded: the refund
    // route sends $100 back to the card and $43.20 back in cash.
    const p = paymentProfit(refund(143.2, "2026-12-03T15:00:00Z", { job: { ...job, cardCharged: 100 } }));
    assert.equal(p.revenue, -100);
  });

  it("a failed payment counts for nothing", () => {
    assert.equal(paymentProfit(card(143.2, "2026-12-02T15:00:00Z", { status: "failed" })).revenue, 0);
  });
});

describe("summarizeTaxSetAside", () => {
  it("counts from the start date in the shop's timezone and buckets by period", () => {
    const summary = summarizeTaxSetAside({
      ratePercent: 25,
      startsAt: STARTS_AT,
      now: new Date("2027-01-02T17:00:00Z"),
      timeZone: TZ,
      payments: [
        // 10pm Nov 30 in New York: before the start.
        card(143.2, "2026-12-01T03:00:00Z"),
        card(143.2, "2026-12-02T15:00:00Z"),
        // Cash: left out.
        cash(143.2, "2026-12-03T15:00:00Z"),
        // 10pm Dec 31 in New York: still Q4.
        card(143.2, "2027-01-01T03:00:00Z"),
        // Jan 2: Q1 2027.
        card(143.2, "2027-01-02T15:00:00Z"),
      ],
      deposits: [{ amount: "50.00" }],
    });

    assert.equal(summary.startDate, "2026-12-01");
    assert.deepEqual(
      summary.periods.map((p) => [p.key, p.paymentCount, p.profit, p.setAside, p.isCurrent]),
      [
        ["2027-Q1", 1, 125, 31.25, true],
        ["2026-Q4", 2, 250, 62.5, false],
      ]
    );
    assert.equal(summary.totalSetAside, 93.75);
    assert.equal(summary.totalDeposited, 50);
    assert.equal(summary.toMoveNow, 43.75);
  });

  it("shows the current period even with no payments yet, and never asks for a negative amount", () => {
    const summary = summarizeTaxSetAside({
      ratePercent: 25,
      startsAt: STARTS_AT,
      now: new Date("2026-12-01T14:00:00Z"),
      timeZone: TZ,
      payments: [refund(50, "2026-12-01T13:00:00Z")],
      deposits: [],
    });
    assert.equal(summary.periods.length, 1);
    assert.equal(summary.periods[0].key, "2026-Q4");
    assert.equal(summary.periods[0].setAside, 0);
    assert.equal(summary.toMoveNow, 0);
  });

  it("moving more than owed leaves nothing to move", () => {
    const summary = summarizeTaxSetAside({
      ratePercent: 25,
      startsAt: STARTS_AT,
      now: new Date("2026-12-05T14:00:00Z"),
      timeZone: TZ,
      payments: [card(143.2, "2026-12-02T15:00:00Z")],
      deposits: [{ amount: "100" }],
    });
    assert.equal(summary.totalSetAside, 31.25);
    assert.equal(summary.toMoveNow, 0);
  });
});
