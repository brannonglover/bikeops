"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Price } from "@/components/ui/Price";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import type { PeriodSummary } from "@/lib/tax-set-aside";
import type { TaxSetAsideResponse } from "@/lib/tax-set-aside-server";

function formatDate(ymd: string, withYear = true): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
    timeZone: "UTC",
  });
}

function todayLocal(): string {
  return new Date().toLocaleDateString("en-CA");
}

function money(amount: number): string {
  return amount.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

type LoadResult = TaxSetAsideResponse | null;

async function fetchTaxSetAside(): Promise<LoadResult> {
  const res = await fetch("/api/tax-set-aside", { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to load (${res.status})`);
  return (await res.json()) as TaxSetAsideResponse;
}

let prefetched: Promise<LoadResult> | null = null;

/**
 * Starts loading the card's data before the card mounts. The stats page
 * shows a skeleton until its own data arrives, so without this the card's
 * request would only start then and the card would pop in late.
 */
export function prefetchTaxSetAside() {
  prefetched = fetchTaxSetAside();
  prefetched.catch(() => {});
}

function PeriodBreakdown({ period, ratePercent }: { period: PeriodSummary; ratePercent: number }) {
  const rows: { label: string; amount: number; sign?: string }[] = [
    { label: "Card payments", amount: period.revenue },
    { label: "Sales tax (owed to the state)", amount: period.salesTax, sign: "−" },
    { label: "Parts cost", amount: period.partsCost, sign: "−" },
  ];
  return (
    <dl className="text-sm tabular-nums">
      {rows.map((r) => (
        <div key={r.label} className="flex justify-between gap-4 py-0.5 text-slate-600">
          <dt>
            {r.sign ? `${r.sign} ` : ""}
            {r.label}
          </dt>
          <dd>{money(r.amount)}</dd>
        </div>
      ))}
      <div className="flex justify-between gap-4 border-t border-slate-100 mt-1 pt-1 text-slate-800">
        <dt>Estimated profit</dt>
        <dd>{money(period.profit)}</dd>
      </div>
      <div className="flex justify-between gap-4 py-0.5 font-semibold text-slate-900">
        <dt>Set aside ({ratePercent}%)</dt>
        <dd>{money(period.setAside)}</dd>
      </div>
    </dl>
  );
}

/**
 * How much to put aside for quarterly estimated taxes. Renders nothing unless
 * the shop has the set-aside switched on (the API answers 404).
 */
export function TaxSetAsideCard() {
  const [data, setData] = useState<TaxSetAsideResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rateDraft, setRateDraft] = useState("");
  const [editingRate, setEditingRate] = useState(false);
  const [amount, setAmount] = useState("");
  const [depositedOn, setDepositedOn] = useState(todayLocal);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { confirm, confirmDialog } = useConfirm();

  const load = useCallback(async () => {
    const pending = prefetched ?? fetchTaxSetAside();
    prefetched = null;
    setData(await pending);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  const send = async (url: string, init: RequestInit) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url, {
        ...init,
        headers: { "Content-Type": "application/json" },
      });
      const body = (await res.json().catch(() => ({}))) as TaxSetAsideResponse & { error?: string };
      if (!res.ok) {
        setError(body.error ?? `Request failed (${res.status})`);
        return false;
      }
      setData(body);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return error ? <p className="text-sm text-red-600 mb-6">Tax set-aside: {error}</p> : null;
  }

  const current = data.periods.find((p) => p.isCurrent) ?? data.periods[0];
  const earlier = data.periods.filter((p) => p !== current);

  const saveRate = async (e: FormEvent) => {
    e.preventDefault();
    const ratePercent = Number(rateDraft);
    if (!Number.isFinite(ratePercent)) return setError("Enter a number for the rate.");
    if (await send("/api/tax-set-aside", { method: "PUT", body: JSON.stringify({ ratePercent }) })) {
      setEditingRate(false);
    }
  };

  const recordDeposit = async (e: FormEvent) => {
    e.preventDefault();
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return setError("Enter the amount you moved.");
    const ok = await send("/api/tax-set-aside/deposits", {
      method: "POST",
      body: JSON.stringify({ amount: value, depositedOn, note: note.trim() || null }),
    });
    if (ok) {
      setAmount("");
      setNote("");
    }
  };

  const removeDeposit = async (id: string, label: string) => {
    const ok = await confirm({
      title: "Remove this transfer?",
      message: `${label} will no longer count as moved to tax savings.`,
      confirmLabel: "Remove",
    });
    if (ok) await send(`/api/tax-set-aside/deposits/${id}`, { method: "DELETE" });
  };

  return (
    <section className="mb-8">
      {confirmDialog}
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
        <h2 className="text-lg font-semibold text-slate-900">Quarterly tax set-aside</h2>
        {editingRate ? (
          <form onSubmit={saveRate} className="flex items-center gap-2 text-sm">
            <label htmlFor="tax-rate" className="text-slate-600">
              Rate
            </label>
            <input
              id="tax-rate"
              type="number"
              inputMode="decimal"
              min={0}
              max={60}
              step="0.5"
              value={rateDraft}
              onChange={(e) => setRateDraft(e.target.value)}
              className="w-20 rounded-lg border border-slate-300 px-2 py-1 tabular-nums"
              autoFocus
            />
            <span className="text-slate-600">%</span>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-slate-900 text-white px-3 py-1 font-medium hover:bg-slate-800 disabled:opacity-50"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setEditingRate(false)}
              className="rounded-lg px-2 py-1 text-slate-600 hover:text-slate-900"
            >
              Cancel
            </button>
          </form>
        ) : (
          <p className="text-sm text-slate-500">
            {data.ratePercent}% of estimated profit since {formatDate(data.startDate)} ·{" "}
            <button
              type="button"
              onClick={() => {
                setRateDraft(String(data.ratePercent));
                setEditingRate(true);
              }}
              className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900"
            >
              Change rate
            </button>
          </p>
        )}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="grid gap-5 sm:grid-cols-3">
          <div>
            <p className="text-sm font-medium text-slate-500 uppercase tracking-wide mb-1">
              Move to tax savings
            </p>
            <Price amount={data.toMoveNow} variant="total" className="text-2xl" />
            <p className="text-sm text-slate-600">
              {data.toMoveNow > 0 ? "not moved yet" : "you're caught up"}
            </p>
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500 uppercase tracking-wide mb-1">
              Should be saved
            </p>
            <p className="text-xl font-bold text-slate-900 tabular-nums">{money(data.totalSetAside)}</p>
            <p className="text-sm text-slate-600">since {formatDate(data.startDate, false)}</p>
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500 uppercase tracking-wide mb-1">
              Moved so far
            </p>
            <p className="text-xl font-bold text-slate-900 tabular-nums">{money(data.totalDeposited)}</p>
            <p className="text-sm text-slate-600">
              {data.deposits.length} transfer{data.deposits.length === 1 ? "" : "s"} recorded
            </p>
          </div>
        </div>

        {current && (
          <div className="mt-5 border-t border-slate-100 pt-4 grid gap-5 md:grid-cols-2">
            <div>
              <p className="text-sm font-medium text-slate-800">
                {current.label} · {formatDate(current.startDate, false)} – {formatDate(current.endDate, false)}
              </p>
              <p className="text-sm text-slate-500 mb-2">
                Estimated payment due {formatDate(current.dueDate)}
                {current.startDate < data.startDate
                  ? ` · counting from ${formatDate(data.startDate, false)}`
                  : ""}
              </p>
              <PeriodBreakdown period={current} ratePercent={data.ratePercent} />
            </div>

            <div>
              <p className="text-sm font-medium text-slate-800 mb-2">Record money moved to tax savings</p>
              <form onSubmit={recordDeposit} className="flex flex-wrap items-end gap-2">
                <div>
                  <label htmlFor="tax-deposit-amount" className="block text-xs text-slate-500 mb-1">
                    Amount
                  </label>
                  <input
                    id="tax-deposit-amount"
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="0.01"
                    placeholder={data.toMoveNow > 0 ? data.toMoveNow.toFixed(2) : "0.00"}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="tax-deposit-date" className="block text-xs text-slate-500 mb-1">
                    Date
                  </label>
                  <input
                    id="tax-deposit-date"
                    type="date"
                    value={depositedOn}
                    onChange={(e) => setDepositedOn(e.target.value)}
                    className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="flex-1 min-w-[8rem]">
                  <label htmlFor="tax-deposit-note" className="block text-xs text-slate-500 mb-1">
                    Note (optional)
                  </label>
                  <input
                    id="tax-deposit-note"
                    type="text"
                    maxLength={200}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || !amount}
                  className="rounded-lg bg-slate-900 text-white px-4 py-1.5 text-sm font-medium hover:bg-slate-800 disabled:opacity-50"
                >
                  Record
                </button>
              </form>
              {data.deposits.length > 0 && (
                <ul className="mt-3 divide-y divide-slate-100 text-sm">
                  {data.deposits.slice(0, 8).map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-3 py-1.5">
                      <span className="text-slate-600">
                        {formatDate(d.depositedOn)}
                        {d.note ? ` · ${d.note}` : ""}
                      </span>
                      <span className="flex items-center gap-3">
                        <span className="tabular-nums text-slate-900">{money(d.amount)}</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => removeDeposit(d.id, `${money(d.amount)} on ${formatDate(d.depositedOn)}`)}
                          className="text-xs text-slate-400 hover:text-red-600"
                        >
                          Remove
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {earlier.length > 0 && (
          <div className="mt-5 border-t border-slate-100 pt-4 overflow-x-auto scrollbar-autohide">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-slate-500">
                  <th className="py-1 pr-4 text-left font-medium">Earlier periods</th>
                  <th className="py-1 px-4 text-left font-medium">Due</th>
                  <th className="py-1 px-4 text-right font-medium">Profit</th>
                  <th className="py-1 pl-4 text-right font-medium">Set aside</th>
                </tr>
              </thead>
              <tbody className="tabular-nums text-slate-800">
                {earlier.map((p) => (
                  <tr key={p.key}>
                    <td className="py-1 pr-4">{p.label}</td>
                    <td className="py-1 px-4">{formatDate(p.dueDate)}</td>
                    <td className="py-1 px-4 text-right">{money(p.profit)}</td>
                    <td className="py-1 pl-4 text-right font-medium">{money(p.setAside)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

        <p className="mt-4 text-xs text-slate-500 leading-relaxed">
          An estimate to save toward federal and state estimated taxes, not tax advice. It counts
          card payments (cash is left out) when they were received, minus card refunds, sales tax
          and the current cost of parts used.
          Rent, tools and other expenses aren&apos;t included, so it leans high. Check the rate with
          your accountant.
        </p>
      </div>
    </section>
  );
}
