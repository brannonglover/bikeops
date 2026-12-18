"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatCustomerName } from "@/lib/customer";
import { formatPhoneDisplay } from "@/lib/phone";
import { useConfirm } from "@/components/ui/ConfirmDialog";

interface MergeableCustomer {
  id: string;
  firstName: string;
  lastName: string | null;
  email: string | null;
  phone: string | null;
}

interface MergeCustomerDialogProps<T extends MergeableCustomer> {
  /** The customer being merged away: its records move, then it is deleted. */
  source: T;
  isOpen: boolean;
  onClose: () => void;
  /** After the merge, with the customer that now holds everything. */
  onMerged: (merged: T) => void;
}

/**
 * Pick another customer to fold this one into. The chosen customer keeps its
 * own details (blanks filled from this one) and takes over this one's jobs,
 * bikes and conversations; this one is then deleted.
 */
export function MergeCustomerDialog<T extends MergeableCustomer>({
  source,
  isOpen,
  onClose,
  onMerged,
}: MergeCustomerDialogProps<T>) {
  const { confirm, confirmDialog } = useConfirm();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<T[]>([]);
  const [searching, setSearching] = useState(false);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const busyRef = useRef(false);
  busyRef.current = merging;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    setResults([]);
    setError(null);
    inputRef.current?.focus();
    // Capture so Escape closes only this dialog, not the customer modal behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (!busyRef.current) closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isOpen]);

  useEffect(() => {
    const q = query.trim();
    if (!isOpen || !q) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/customers?q=${encodeURIComponent(q)}`, {
        signal: controller.signal,
      })
        .then((res) => res.json())
        .then((data: T[]) => {
          setResults(
            Array.isArray(data) ? data.filter((c) => c.id !== source.id) : []
          );
          setSearching(false);
        })
        .catch((e) => {
          if (e?.name !== "AbortError") setSearching(false);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, isOpen, source.id]);

  const handlePick = async (target: T) => {
    const sourceName = formatCustomerName(source);
    const targetName = formatCustomerName(target);
    const ok = await confirm({
      title: "Merge customers?",
      message: (
        <>
          All jobs, bikes and conversations for{" "}
          <span className="font-medium text-slate-900">{sourceName}</span> will
          move to{" "}
          <span className="font-medium text-slate-900">{targetName}</span>, and{" "}
          <span className="font-medium text-slate-900">{sourceName}</span> will
          be deleted. This cannot be undone.
        </>
      ),
      confirmLabel: "Merge",
    });
    if (!ok) return;

    setMerging(true);
    setError(null);
    try {
      const res = await fetch(`/api/customers/${target.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceCustomerId: source.id }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setError(err.error || "Failed to merge customers");
        return;
      }
      // The target may have filled blanks from the source; show it as it is now.
      const fresh = await fetch(`/api/customers/${target.id}`);
      onMerged(fresh.ok ? ((await fresh.json()) as T) : target);
    } catch {
      setError("Failed to merge customers");
    } finally {
      setMerging(false);
    }
  };

  if (!isOpen || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget && !merging) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Merge into another customer"
    >
      {confirmDialog}
      <div
        className="bg-white rounded-t-lg sm:rounded-lg shadow-xl max-w-md w-full max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b border-slate-200 px-4 sm:px-6 py-4 flex justify-between items-start">
          <div className="min-w-0 pr-2">
            <h2 className="text-lg font-bold text-slate-900">
              Merge into another customer
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Pick the customer to keep.{" "}
              <span className="font-medium text-slate-700">
                {formatCustomerName(source)}
              </span>{" "}
              will be merged into them and removed.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={merging}
            className="p-2 -mr-2 text-slate-400 hover:text-slate-600 text-2xl leading-none min-w-[44px] min-h-[44px] flex items-center justify-center touch-manipulation disabled:opacity-50"
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div className="px-4 sm:px-6 pt-4">
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, phone or email"
            className="w-full px-4 py-2 border border-slate-300 rounded-lg text-slate-900"
            disabled={merging}
          />
          {error && (
            <p className="mt-2 text-sm text-red-600" role="alert">
              {error}
            </p>
          )}
        </div>

        <ul className="flex-1 overflow-y-auto scrollbar-autohide px-2 sm:px-4 py-3 min-h-[8rem]">
          {!query.trim() ? (
            <li className="px-2 py-6 text-center text-sm text-slate-500">
              Search for the customer to merge into.
            </li>
          ) : searching && results.length === 0 ? (
            <li className="px-2 py-6 text-center text-sm text-slate-500">
              Searching…
            </li>
          ) : results.length === 0 ? (
            <li className="px-2 py-6 text-center text-sm text-slate-500">
              No other customers match “{query.trim()}”.
            </li>
          ) : (
            results.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  disabled={merging}
                  onClick={() => handlePick(c)}
                  className="w-full flex items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-blue-100 text-sm font-semibold text-blue-700">
                    {(c.firstName.trim()[0] ?? "?").toUpperCase()}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-slate-900">
                      {formatCustomerName(c)}
                    </span>
                    {(c.phone || c.email) && (
                      <span className="block truncate text-xs text-slate-500">
                        {[c.phone && formatPhoneDisplay(c.phone), c.email]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>

        {merging && (
          <div className="border-t border-slate-200 px-6 py-3 text-sm text-slate-600">
            Merging…
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
