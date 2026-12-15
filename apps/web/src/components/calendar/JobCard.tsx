"use client";

import { useEffect, useState, type CSSProperties } from "react";
import Link from "next/link";
import { Bike as BikeIcon } from "lucide-react";
import {
  useDraggable,
  type DraggableAttributes,
  type DraggableSyntheticListeners,
} from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { DeliveryType, Job, Stage } from "@/lib/types";
import { applyOptimisticDeliveryType } from "@/lib/optimistic-job-patch";
import {
  getJobCardBikeTitle,
  getDisplayPartsForJobBikeRow,
  getJobServiceSummary,
  getPrimaryJobBikeDisplayParts,
} from "@/lib/job-display";
import { useUnreadChatCustomerIds } from "@/contexts/StaffChatAttentionContext";
import { useAppFeatures } from "@/contexts/AppFeaturesContext";
import {
  formatCollectionWindowRangeOrMissing,
  NO_TIME_SLOT_SELECTED,
} from "@/lib/format-collection-window";

const STAGE_LABELS: Record<Stage, string> = {
  PENDING_APPROVAL: "Pending approval",
  BOOKED_IN: "Booked in",
  RECEIVED: "Received",
  WORKING_ON: "Working on",
  WAITING_ON_CUSTOMER: "Waiting on customer",
  WAITING_ON_PARTS: "Waiting on parts",
  BIKE_READY: "Bike ready",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
};

/** Stages the PATCH API accepts (excludes CANCELLED — needs reason via reject flow). */
const PATCHABLE_STAGES: Stage[] = [
  "BOOKED_IN",
  "RECEIVED",
  "WORKING_ON",
  "WAITING_ON_CUSTOMER",
  "WAITING_ON_PARTS",
  "BIKE_READY",
  "COMPLETED",
];

function stageOptionsForJob(job: Job): Stage[] {
  if (job.stage === "PENDING_APPROVAL") {
    return ["PENDING_APPROVAL", ...PATCHABLE_STAGES];
  }
  return PATCHABLE_STAGES;
}

function formatDate(d: Date | string | null) {
  if (!d) return null;
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
}

function customerInitials(job: Job): string {
  if (!job.customer) return "?";
  const first = job.customer.firstName?.trim()?.[0] ?? "";
  const last = job.customer.lastName?.trim()?.[0] ?? "";
  const initials = `${first}${last}`.toUpperCase();
  return initials || "?";
}

function jobCardRef(job: Job): string {
  return `#${job.id.slice(-4).toUpperCase()}`;
}

/** Clicks on nested controls (links, buttons, inputs) must not open the job detail. */
function isNestedInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !!target.closest("a, button, input, select, textarea, label")
  );
}

/**
 * The customer's bike on the card: their own photo when one was added, else the
 * stock image from the catalog match. Renders nothing when neither exists.
 */
function JobCardBikeImage({ url }: { url: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  if (!url || failed) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt=""
      loading="lazy"
      draggable={false}
      onError={() => setFailed(true)}
      className="h-12 w-12 flex-shrink-0 rounded-lg border border-slate-100 bg-white object-contain dark:border-slate-700"
    />
  );
}

function JobDeliveryTypeControl({
  job,
  onJobUpdated,
}: {
  job: Job;
  onJobUpdated?: (job: Job) => void;
}) {
  const features = useAppFeatures();
  const [deliveryType, setDeliveryType] = useState<DeliveryType>(job.deliveryType);
  const [error, setError] = useState<string | null>(null);

  const showCollectionOption =
    features.collectionServiceEnabled || job.deliveryType === "COLLECTION_SERVICE";

  useEffect(() => {
    setDeliveryType(job.deliveryType);
    setError(null);
  }, [job.id, job.deliveryType]);

  const badgeClass =
    deliveryType === "COLLECTION_SERVICE"
      ? "bg-amber-100 text-amber-800"
      : "bg-slate-100 text-slate-700";

  if (!onJobUpdated) {
    return (
      <span className={`text-xs font-semibold px-2.5 py-1 rounded-lg ${badgeClass}`}>
        {deliveryType === "COLLECTION_SERVICE" ? "Collection" : "Drop-off"}
      </span>
    );
  }

  const persistDeliveryType = (next: DeliveryType) => {
    if (next === job.deliveryType) return;
    setError(null);
    const addr =
      next === "COLLECTION_SERVICE"
        ? (job.collectionAddress ?? job.customer?.address ?? "").trim() || null
        : null;
    const snapshot = job;
    onJobUpdated(applyOptimisticDeliveryType(job, next, addr));
    const body: {
      deliveryType: DeliveryType;
      collectionAddress?: string | null;
    } = { deliveryType: next };
    if (next === "COLLECTION_SERVICE") {
      body.collectionAddress = addr;
    }
    void (async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => ({}))) as Job & { error?: string };
        if (!res.ok) {
          setDeliveryType(snapshot.deliveryType);
          setError(data.error ?? "Failed to update booking type");
          onJobUpdated(snapshot);
          return;
        }
        onJobUpdated(data);
      } catch {
        setDeliveryType(snapshot.deliveryType);
        setError("Failed to update booking type");
        onJobUpdated(snapshot);
      }
    })();
  };

  return (
    <div
      className="min-w-0"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <select
        value={deliveryType}
        onChange={(e) => {
          const next = e.target.value as DeliveryType;
          setDeliveryType(next);
          persistDeliveryType(next);
        }}
        aria-label="Booking type"
        title={error ?? undefined}
        className={`text-xs font-semibold px-2 py-1 rounded-lg border-0 cursor-pointer focus:ring-2 focus:ring-indigo-200 focus:outline-none touch-manipulation max-w-full ${badgeClass}`}
      >
        <option value="DROP_OFF_AT_SHOP">Drop-off</option>
        {showCollectionOption && (
          <option value="COLLECTION_SERVICE">Collection</option>
        )}
      </select>
      {error && (
        <p className="text-[0.625rem] text-red-600 mt-0.5 max-w-[140px] leading-tight">{error}</p>
      )}
    </div>
  );
}

export function JobCardContent({
  job,
  onAccept,
  onReject,
  showMobileStageSelect,
  onStageChange,
  variant = "card",
  notifyCustomer = true,
  onNotifyCustomerChange,
  onJobUpdated,
}: {
  job: Job;
  onAccept?: (jobId: string) => void;
  onReject?: (job: Job) => void;
  /** On narrow viewports, show a status control instead of relying on drag between columns. */
  showMobileStageSelect?: boolean;
  onStageChange?: (stage: Stage) => void;
  /** "card" renders a bordered card container; "plain" renders without border/background. */
  variant?: "card" | "plain";
  /** When false, board actions skip customer email/SMS for this job. */
  notifyCustomer?: boolean;
  onNotifyCustomerChange?: (notify: boolean) => void;
  /** When set, booking type can be changed on the card (Collection ↔ Drop-off). */
  onJobUpdated?: (job: Job) => void;
}) {
  const features = useAppFeatures();
  const unreadChatCustomerIds = useUnreadChatCustomerIds();
  const hasPendingChat = !!job.customerId && unreadChatCustomerIds.has(job.customerId);
  const effectiveNotifyCustomer = features.notifyCustomerEnabled ? notifyCustomer : false;
  const address =
    job.deliveryType === "COLLECTION_SERVICE"
      ? job.collectionAddress || job.customer?.address
      : job.customer?.address;
  const mapsUrl = address
    ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`
    : null;

  const showNotifyToggle =
    features.notifyCustomerEnabled &&
    !!onNotifyCustomerChange &&
    !!job.customer &&
    !!(job.customer.email || job.customer.phone) &&
    job.stage !== "CANCELLED" &&
    job.stage !== "COMPLETED";

  const isCollection = job.deliveryType === "COLLECTION_SERVICE";
  const pickupWindowLabel = isCollection
    ? formatCollectionWindowRangeOrMissing(
        job.collectionWindowStart,
        job.collectionWindowEnd,
        { shopTimeZone: features.timezone, referenceDate: job.dropOffDate }
      )
    : null;
  const returnWindowLabel = isCollection
    ? formatCollectionWindowRangeOrMissing(
        job.collectionReturnWindowStart,
        job.collectionReturnWindowEnd,
        { shopTimeZone: features.timezone, referenceDate: job.pickupDate }
      )
    : null;

  const containerClass =
    variant === "plain"
      ? "min-w-0 w-full"
      : "group relative min-w-0 w-full overflow-hidden rounded-2xl border border-black/[0.04] bg-[#ffffff] p-4 shadow-job-card transition-shadow hover:shadow-job-card-lg dark:border-slate-700/60 dark:bg-slate-800/95 dark:shadow-none dark:hover:shadow-soft";

  const bikeTitle = getJobCardBikeTitle(job);
  const bikeImageUrl = getPrimaryJobBikeDisplayParts(job).imageUrl;
  const serviceSummary = getJobServiceSummary(job);

  return (
    <div className={containerClass}>
      <div className="relative min-w-0">
          <div className="mb-2 flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="text-[0.625rem] font-semibold tabular-nums text-slate-400 dark:text-slate-500">
                {jobCardRef(job)}
              </span>
              <JobDeliveryTypeControl job={job} onJobUpdated={onJobUpdated} />
            </div>
            {job.customer && (
              <span
                className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full bg-slate-100 text-[0.625rem] font-bold text-slate-600 dark:bg-slate-700 dark:text-slate-200"
                aria-hidden
              >
                {customerInitials(job)}
              </span>
            )}
          </div>

          <div className="flex min-w-0 items-start gap-3">
            <JobCardBikeImage url={bikeImageUrl} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="min-w-0 flex-1 truncate text-[0.9375rem] font-semibold leading-snug text-slate-900 dark:text-white">
                  {bikeTitle}
                </h3>
                {job.paymentStatus === "PAID" ? (
                  <span className="flex-shrink-0 whitespace-nowrap rounded-lg bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                    Paid
                  </span>
                ) : job.paymentStatus === "PENDING" ? (
                  <span className="flex-shrink-0 whitespace-nowrap rounded-lg bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                    Partially paid
                  </span>
                ) : null}
              </div>
              {serviceSummary && (
                <p className="mt-0.5 line-clamp-1 text-xs text-slate-500 dark:text-slate-400">
                  {serviceSummary}
                </p>
              )}
              {job.mechanic?.fullName && (
                <p className="mt-0.5 line-clamp-1 text-xs text-slate-500 dark:text-slate-400">
                  Mechanic: {job.mechanic.fullName}
                </p>
              )}
            </div>
          </div>
      {(() => {
        if (job.stage === "COMPLETED" || job.stage === "CANCELLED") {
          return null;
        }
        const hasWaitingBike = (job.jobBikes ?? []).some(
          (b) =>
            b.waitingOnPartsAt &&
            !b.completedAt &&
            b.id !== job.workingOnJobBikeId
        );
        if (job.stage !== "WAITING_ON_PARTS" && !hasWaitingBike) return null;
        return (
          <p className="flex items-center gap-1 text-[0.6875rem] font-semibold text-red-700 mt-0.5">
            <svg className="w-3 h-3 flex-shrink-0" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
              <path
                fillRule="evenodd"
                d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z"
                clipRule="evenodd"
              />
            </svg>
            Waiting on parts
          </p>
        );
      })()}
      {job.workingOnJobBikeId && (() => {
        const activeBike = (job.jobBikes ?? []).find((b) => b.id === job.workingOnJobBikeId);
        if (!activeBike) return null;
        const dp = getDisplayPartsForJobBikeRow(job, activeBike);
        const bikeName = dp.nickname?.trim() || [dp.make, dp.model].filter(Boolean).join(" ");
        return (
          <p className="flex items-center gap-1 text-[0.6875rem] font-semibold text-amber-700 mt-0.5">
            <span className="relative flex h-2 w-2 flex-shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-500 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500" />
            </span>
            Working on {bikeName}
          </p>
        );
      })()}
      {hasPendingChat && job.customerId && (
        <Link
          href={`/chat?customer=${encodeURIComponent(job.customerId)}`}
          onClick={(e) => {
            e.stopPropagation();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          aria-label="Open chat — customer waiting for reply"
          className="relative z-10 flex items-center gap-1 text-[0.6875rem] font-semibold text-emerald-700 mt-0.5 hover:text-emerald-800 hover:underline touch-manipulation pointer-events-auto w-fit"
        >
          <span className="relative flex h-2 w-2 flex-shrink-0" aria-hidden>
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
          </span>
          Chat waiting
        </Link>
      )}
      {job.customer && (
        <p className="mt-1.5 text-sm font-medium text-slate-700 dark:text-slate-300" title={`${job.customer.firstName}${job.customer.lastName ? ` ${job.customer.lastName}` : ""}`}>
          {job.customer.lastName
            ? `${job.customer.firstName} ${job.customer.lastName}`
            : job.customer.firstName}
        </p>
      )}
      {(job.dropOffDate || job.pickupDate || isCollection || job.stage === "PENDING_APPROVAL") && (
        <div className="mt-2.5 space-y-1 text-xs text-slate-500 dark:text-slate-400">
          <p>
            {isCollection ? "Collection" : "Drop-off"}:{" "}
            {job.dropOffDate ? (
              formatDate(job.dropOffDate)
            ) : (
              <span className="italic text-slate-400">{NO_TIME_SLOT_SELECTED}</span>
            )}
            {isCollection && job.dropOffDate && (
              <>
                {" · "}
                {pickupWindowLabel === NO_TIME_SLOT_SELECTED ? (
                  <span className="italic text-slate-400">{pickupWindowLabel}</span>
                ) : (
                  pickupWindowLabel
                )}
              </>
            )}
          </p>
          {(job.pickupDate || isCollection) && (
            <p>
              {isCollection ? "Return" : "Pickup"}:{" "}
              {job.pickupDate ? (
                formatDate(job.pickupDate)
              ) : (
                <span className="italic text-slate-400">{NO_TIME_SLOT_SELECTED}</span>
              )}
              {isCollection && job.pickupDate && (
                <>
                  {" · "}
                  {returnWindowLabel === NO_TIME_SLOT_SELECTED ? (
                    <span className="italic text-slate-400">{returnWindowLabel}</span>
                  ) : (
                    returnWindowLabel
                  )}
                </>
              )}
            </p>
          )}
        </div>
      )}
      {job.customerNotes && (
        <p className="mt-2 text-xs text-slate-600 italic line-clamp-2" title={job.customerNotes}>
          {job.customerNotes}
        </p>
      )}
      {address && (
        <div className="mt-3 border-t border-slate-100 pt-3 dark:border-slate-700/60">
          <p className="mb-1 truncate text-xs text-slate-600 dark:text-slate-400" title={address}>
            {address}
          </p>
          {mapsUrl && (
            <a
              href={mapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:text-indigo-700 font-semibold pointer-events-auto"
            >
              <span>Directions</span>
              <svg
                className="w-3 h-3"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                />
              </svg>
            </a>
          )}
        </div>
      )}
      {onAccept && onReject && job.stage === "PENDING_APPROVAL" && (
        <div className="mt-3 flex gap-2 border-t border-slate-100 pt-3 dark:border-slate-700/60">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onAccept(job.id);
            }}
            className="flex-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 transition-colors"
          >
            Accept
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onReject(job);
            }}
            className="flex-1 rounded-lg bg-red-100 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-200 transition-colors"
          >
            Reject
          </button>
        </div>
      )}
      {showMobileStageSelect && onStageChange && (
        <div
          className="mt-3 border-t border-slate-100 pt-3 md:hidden dark:border-slate-700/60"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <label
            htmlFor={`job-stage-${job.id}`}
            className="block text-[0.6875rem] font-semibold uppercase tracking-wide text-slate-500 mb-1.5"
          >
            Status
          </label>
          <select
            id={`job-stage-${job.id}`}
            value={job.stage}
            onChange={(e) => onStageChange(e.target.value as Stage)}
            aria-label="Change job status"
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 shadow-sm focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-200 touch-manipulation min-h-[44px]"
          >
            {stageOptionsForJob(job).map((s) => (
              <option key={s} value={s}>
                {STAGE_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
      )}
      {showNotifyToggle && (
        <div
          className="mt-3 border-t border-slate-100 pt-3 dark:border-slate-700/60"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <label className="flex items-start gap-2.5 cursor-pointer select-none touch-manipulation">
            <input
              type="checkbox"
              checked={effectiveNotifyCustomer}
              onChange={(e) => onNotifyCustomerChange(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
              aria-describedby={`job-notify-hint-${job.id}`}
            />
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-slate-800">
                Notify customer
              </span>
              <span
                id={`job-notify-hint-${job.id}`}
                className="block text-[0.6875rem] text-slate-500 mt-0.5 leading-snug"
              >
                Uncheck to skip email and SMS when you move or accept this job from the board.
              </span>
            </span>
          </label>
        </div>
      )}
      </div>
    </div>
  );
}

/**
 * Compact card for the phone Job Board list, laid out like the native app's
 * job card: bike + payment, customer, alerts, services, dates. A small status
 * chip stands in for the full-width status select; tap the card for details.
 */
export function CompactJobCard({
  job,
  onJobClick,
  onAccept,
  onReject,
  onStageChange,
}: {
  job: Job;
  onJobClick?: (job: Job) => void;
  onAccept?: (jobId: string) => void;
  onReject?: (job: Job) => void;
  onStageChange?: (stage: Stage) => void;
}) {
  const unreadChatCustomerIds = useUnreadChatCustomerIds();
  const hasPendingChat = !!job.customerId && unreadChatCustomerIds.has(job.customerId);
  const isCollection = job.deliveryType === "COLLECTION_SERVICE";
  const serviceSummary = getJobServiceSummary(job);
  const bikeCount = job.jobBikes?.length ?? 0;
  const isOpen = job.stage !== "COMPLETED" && job.stage !== "CANCELLED";
  const isWaitingOnParts =
    isOpen &&
    (job.stage === "WAITING_ON_PARTS" ||
      (job.jobBikes ?? []).some(
        (b) => b.waitingOnPartsAt && !b.completedAt && b.id !== job.workingOnJobBikeId,
      ));
  const activeBike = job.workingOnJobBikeId
    ? (job.jobBikes ?? []).find((b) => b.id === job.workingOnJobBikeId)
    : undefined;
  const activeBikeName = activeBike
    ? (() => {
        const dp = getDisplayPartsForJobBikeRow(job, activeBike);
        return dp.nickname?.trim() || [dp.make, dp.model].filter(Boolean).join(" ");
      })()
    : null;
  const customerName = job.customer
    ? job.customer.lastName
      ? `${job.customer.firstName} ${job.customer.lastName}`
      : job.customer.firstName
    : null;
  const isPending = job.stage === "PENDING_APPROVAL";
  const stopCardTap = {
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
    onKeyDown: (e: React.KeyboardEvent) => e.stopPropagation(),
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onJobClick?.(job)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onJobClick?.(job);
        }
      }}
      className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-surface-border bg-surface p-3 text-left shadow-job-card active:bg-subtle-bg touch-manipulation dark:shadow-none"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <BikeIcon className="h-4 w-4 flex-shrink-0 text-text-muted" />
        <h3 className="min-w-0 flex-1 truncate text-base font-semibold text-text-heading">
          {getJobCardBikeTitle(job)}
        </h3>
        {job.paymentStatus === "PAID" ? (
          <span className="flex-shrink-0 rounded-md bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
            Paid
          </span>
        ) : job.paymentStatus === "PENDING" ? (
          <span className="flex-shrink-0 rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
            Part paid
          </span>
        ) : null}
      </div>

      {customerName && (
        <p className="truncate text-sm text-text-tertiary">{customerName}</p>
      )}

      {(isWaitingOnParts || activeBikeName || hasPendingChat) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-semibold">
          {isWaitingOnParts && <span className="text-red-700 dark:text-red-400">Waiting on parts</span>}
          {activeBikeName && (
            <span className="truncate text-amber-700 dark:text-amber-400">Working on {activeBikeName}</span>
          )}
          {hasPendingChat && job.customerId && (
            <Link
              href={`/chat?customer=${encodeURIComponent(job.customerId)}`}
              {...stopCardTap}
              className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
              Chat waiting
            </Link>
          )}
        </div>
      )}

      {(bikeCount > 1 || serviceSummary) && (
        <p className="truncate text-sm text-text-secondary">
          {bikeCount > 1 ? `${bikeCount} bikes` : null}
          {bikeCount > 1 && serviceSummary ? " · " : null}
          {serviceSummary}
        </p>
      )}

      <div className="flex min-w-0 items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-xs text-text-muted">
          {job.dropOffDate && (
            <>
              {isCollection ? "Collection" : "Drop-off"}: {formatDate(job.dropOffDate)}
            </>
          )}
          {job.dropOffDate && job.pickupDate ? " · " : null}
          {job.pickupDate && (
            <>
              {isCollection ? "Return" : "Pickup"}: {formatDate(job.pickupDate)}
            </>
          )}
        </p>
        {!isPending && onStageChange && (
          <label className="relative flex-shrink-0" {...stopCardTap}>
            <span className="sr-only">Change job status</span>
            <select
              value={job.stage}
              onChange={(e) => onStageChange(e.target.value as Stage)}
              className="appearance-none rounded-full bg-subtle-bg py-1 pl-2.5 pr-6 text-xs font-semibold text-text-secondary touch-manipulation focus:outline-none focus:ring-2 focus:ring-amber-400"
            >
              {stageOptionsForJob(job).map((s) => (
                <option key={s} value={s}>
                  {STAGE_LABELS[s]}
                </option>
              ))}
            </select>
            <svg
              className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-text-muted"
              viewBox="0 0 20 20"
              fill="currentColor"
              aria-hidden
            >
              <path
                fillRule="evenodd"
                d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                clipRule="evenodd"
              />
            </svg>
          </label>
        )}
      </div>

      {isPending && onAccept && onReject && (
        <div className="mt-1 flex gap-2 border-t border-surface-border-subtle pt-2">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onAccept(job.id);
            }}
            className="flex-1 rounded-lg bg-emerald-50 py-2 text-sm font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300 touch-manipulation"
          >
            Accept
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onReject(job);
            }}
            className="flex-1 rounded-lg bg-red-50 py-2 text-sm font-semibold text-red-700 dark:bg-red-900/30 dark:text-red-300 touch-manipulation"
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

interface JobCardProps {
  job: Job;
  onJobClick?: (job: Job) => void;
  onAccept?: (jobId: string) => void;
  onReject?: (job: Job) => void;
  /** When true, card is not draggable (e.g. mobile — use in-card status instead). */
  dragDisabled?: boolean;
  /** Drag out allowed, but not within-column reorder (e.g. Received FCFS queue). */
  disableWithinColumnSort?: boolean;
  showMobileStageSelect?: boolean;
  onStageChange?: (stage: Stage) => void;
  notifyCustomer?: boolean;
  onNotifyCustomerChange?: (notify: boolean) => void;
  onJobUpdated?: (job: Job) => void;
}

/**
 * Use one dnd-kit hook per card id. Calling both useSortable and useDraggable
 * with the same id breaks DragOverlay tracking (card vanishes, empty placeholder).
 */
export function JobCard(props: JobCardProps) {
  const dragOutOnly = Boolean(props.disableWithinColumnSort) && !props.dragDisabled;
  return dragOutOnly ? <DraggableJobCard {...props} /> : <SortableJobCard {...props} />;
}

function SortableJobCard({
  job,
  onJobClick,
  onAccept,
  onReject,
  dragDisabled,
  showMobileStageSelect,
  onStageChange,
  notifyCustomer,
  onNotifyCustomerChange,
  onJobUpdated,
}: JobCardProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: job.id,
    disabled: dragDisabled,
  });

  return (
    <JobCardDragShell
      setNodeRef={setNodeRef}
      style={
        isDragging
          ? undefined
          : {
              transform: CSS.Transform.toString(transform),
              transition,
            }
      }
      attributes={attributes}
      listeners={dragDisabled ? undefined : listeners}
      isDragging={isDragging}
      dragDisabled={dragDisabled}
      job={job}
      onJobClick={onJobClick}
      onAccept={onAccept}
      onReject={onReject}
      showMobileStageSelect={showMobileStageSelect}
      onStageChange={onStageChange}
      notifyCustomer={notifyCustomer}
      onNotifyCustomerChange={onNotifyCustomerChange}
      onJobUpdated={onJobUpdated}
    />
  );
}

function DraggableJobCard({
  job,
  onJobClick,
  onAccept,
  onReject,
  showMobileStageSelect,
  onStageChange,
  notifyCustomer,
  onNotifyCustomerChange,
  onJobUpdated,
}: JobCardProps) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: job.id,
  });

  return (
    <JobCardDragShell
      setNodeRef={setNodeRef}
      style={
        isDragging
          ? undefined
          : {
              transform: CSS.Transform.toString(transform),
            }
      }
      attributes={attributes}
      listeners={listeners}
      isDragging={isDragging}
      job={job}
      onJobClick={onJobClick}
      onAccept={onAccept}
      onReject={onReject}
      showMobileStageSelect={showMobileStageSelect}
      onStageChange={onStageChange}
      notifyCustomer={notifyCustomer}
      onNotifyCustomerChange={onNotifyCustomerChange}
      onJobUpdated={onJobUpdated}
    />
  );
}

type JobCardDragShellProps = Omit<JobCardProps, "disableWithinColumnSort"> & {
  setNodeRef: (node: HTMLElement | null) => void;
  style: CSSProperties | undefined;
  attributes: DraggableAttributes;
  listeners: DraggableSyntheticListeners;
  isDragging: boolean;
};

function JobCardDragShell({
  setNodeRef,
  style,
  attributes,
  listeners,
  isDragging,
  dragDisabled,
  job,
  onJobClick,
  onAccept,
  onReject,
  showMobileStageSelect,
  onStageChange,
  notifyCustomer,
  onNotifyCustomerChange,
  onJobUpdated,
}: JobCardDragShellProps) {
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      // Override dnd-kit a11y attrs — the card nests links and form controls.
      role={undefined}
      tabIndex={undefined}
      {...(listeners ?? {})}
      onClick={(e) => {
        // Card hosts nested links/controls; do not open job detail for those clicks.
        if (isNestedInteractiveTarget(e.target)) return;
        onJobClick?.(job);
      }}
      className={`
        min-w-0 w-full
        ${
          dragDisabled
            ? onJobClick
              ? "cursor-pointer"
              : "cursor-default"
            : "cursor-grab active:cursor-grabbing"
        }
        ${isDragging ? "opacity-40" : ""}
      `}
    >
      {isDragging ? (
        <div className="min-h-[120px] rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50 p-4 dark:border-slate-600 dark:bg-slate-800/50" />
      ) : (
        <JobCardContent
          job={job}
          onAccept={onAccept}
          onReject={onReject}
          showMobileStageSelect={showMobileStageSelect}
          onStageChange={onStageChange}
          notifyCustomer={notifyCustomer}
          onNotifyCustomerChange={onNotifyCustomerChange}
          onJobUpdated={onJobUpdated}
        />
      )}
    </div>
  );
}
