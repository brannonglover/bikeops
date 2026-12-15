"use client";

import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CompactJobCard, JobCard } from "./JobCard";
import type { Job, Stage } from "@/lib/types";

type JobStageChangeHandler = (jobId: string, stage: Stage) => void;

const COLLAPSED_STORAGE_KEY = "bikeops_board_collapsed_stages";

function readCollapsedStages(): Stage[] {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Stage[]) : [];
  } catch {
    return [];
  }
}

/** Whether a stage section is minimised in the phone list; remembered on this device. */
function useCollapsedStage(stage: Stage): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    setCollapsed(readCollapsedStages().includes(stage));
  }, [stage]);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      const others = readCollapsedStages().filter((s) => s !== stage);
      window.localStorage.setItem(
        COLLAPSED_STORAGE_KEY,
        JSON.stringify(next ? [...others, stage] : others),
      );
    } catch {
      // Storage unavailable (private mode): the choice lasts for this visit only.
    }
  };

  return [collapsed, toggle];
}

const STAGE_DOT_COLORS: Record<Stage, string> = {
  PENDING_APPROVAL: "bg-amber-500",
  BOOKED_IN: "bg-slate-400 dark:bg-slate-500",
  RECEIVED: "bg-slate-500 dark:bg-slate-400",
  WORKING_ON: "bg-amber-500",
  WAITING_ON_CUSTOMER: "bg-violet-500",
  WAITING_ON_PARTS: "bg-orange-400",
  BIKE_READY: "bg-emerald-500",
  COMPLETED: "bg-indigo-500",
  CANCELLED: "bg-red-500",
};

const STAGE_LABELS: Record<Stage, string> = {
  PENDING_APPROVAL: "Pending approval",
  BOOKED_IN: "Booked In",
  RECEIVED: "Received",
  WORKING_ON: "Working On",
  WAITING_ON_CUSTOMER: "Waiting on Customer",
  WAITING_ON_PARTS: "Waiting on Parts",
  BIKE_READY: "Bike Ready",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
};

interface StageColumnProps {
  stage: Stage;
  jobs: Job[];
  onJobClick?: (job: Job) => void;
  onAccept?: (jobId: string) => void;
  onReject?: (job: Job) => void;
  dragDisabled?: boolean;
  showMobileStageSelect?: boolean;
  onStageChange?: JobStageChangeHandler;
  jobNotifyCustomer?: (jobId: string) => boolean;
  onJobNotifyCustomerChange?: (jobId: string, notify: boolean) => void;
  onJobUpdated?: (job: Job) => void;
  /**
   * `column`: a board column with its own scroll area (tablet / desktop).
   * `list`: one section of a vertical list that the page scrolls, with a
   * sticky stage heading, like the native app's Jobs screen (phones).
   */
  layout?: "column" | "list";
}

export function StageColumn({
  stage,
  jobs,
  onJobClick,
  onAccept,
  onReject,
  dragDisabled,
  showMobileStageSelect,
  onStageChange,
  jobNotifyCustomer,
  onJobNotifyCustomerChange,
  onJobUpdated,
  layout = "column",
}: StageColumnProps) {
  const { setNodeRef, isOver } = useDroppable({
    id: stage,
  });
  const [collapsed, toggleCollapsed] = useCollapsedStage(stage);

  // Received is FCFS by arrival — cards can drag out, but not reorder within the column.
  const disableWithinColumnSort = stage === "RECEIVED";

  const cards = jobs.length > 0 ? (
    jobs.map((job) => (
      <JobCard
        key={job.id}
        job={job}
        onJobClick={onJobClick}
        onAccept={onAccept}
        onReject={onReject}
        dragDisabled={dragDisabled}
        disableWithinColumnSort={disableWithinColumnSort}
        showMobileStageSelect={showMobileStageSelect}
        onStageChange={
          onStageChange ? (s) => onStageChange(job.id, s) : undefined
        }
        notifyCustomer={
          jobNotifyCustomer ? jobNotifyCustomer(job.id) : undefined
        }
        onNotifyCustomerChange={
          onJobNotifyCustomerChange
            ? (notify) => onJobNotifyCustomerChange(job.id, notify)
            : undefined
        }
        onJobUpdated={onJobUpdated}
      />
    ))
  ) : (
    <p className="py-10 text-center text-sm font-medium text-text-muted">No jobs</p>
  );

  const heading = (
    <>
      <span
        className={`h-2 w-2 flex-shrink-0 rounded-full ${STAGE_DOT_COLORS[stage]}`}
        aria-hidden
      />
      <h2 className="min-w-0 truncate text-[0.8125rem] font-semibold uppercase tracking-wide text-text-secondary">
        {STAGE_LABELS[stage]}
      </h2>
      <span className="ml-auto flex h-[22px] min-w-[22px] flex-shrink-0 items-center justify-center rounded-full bg-subtle-bg px-1.5 text-[0.6875rem] font-bold tabular-nums text-text-tertiary">
        {jobs.length}
      </span>
    </>
  );

  if (layout === "list") {
    return (
      <section ref={setNodeRef} aria-label={STAGE_LABELS[stage]} className="flex flex-col">
        {/* Sticks under the fixed mobile header (3.5rem + safe area). */}
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-controls={`stage-list-${stage}`}
          className={`sticky top-[calc(3.5rem+env(safe-area-inset-top,0px))] z-10 -mx-4 flex items-center gap-2 border-b border-surface-border bg-job-board px-5 py-2.5 text-left touch-manipulation sm:-mx-6 sm:px-7 dark:!bg-background ${
            collapsed ? "" : "mb-3"
          }`}
        >
          {heading}
          <ChevronDown
            className={`h-4 w-4 flex-shrink-0 text-text-tertiary transition-transform duration-200 ${
              collapsed ? "-rotate-90" : ""
            }`}
            aria-hidden
          />
        </button>
        <div id={`stage-list-${stage}`} className={collapsed ? "hidden" : "flex flex-col gap-2.5"}>
          {jobs.map((job) => (
            <CompactJobCard
              key={job.id}
              job={job}
              onJobClick={onJobClick}
              onAccept={onAccept}
              onReject={onReject}
              onStageChange={onStageChange ? (s) => onStageChange(job.id, s) : undefined}
            />
          ))}
        </div>
      </section>
    );
  }

  return (
    <div
      ref={setNodeRef}
      className={`flex h-full min-h-[320px] min-w-[200px] flex-1 flex-shrink-0 flex-col sm:min-w-[168px] transition-colors duration-200 ${
        isOver ? "rounded-xl bg-primary-500/5 ring-1 ring-primary-500/20" : ""
      }`}
    >
      <div className="mb-3 flex flex-shrink-0 items-center gap-2 rounded-full px-3 py-1.5">
        {heading}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto scrollbar-autohide px-0.5">
        {disableWithinColumnSort ? (
          cards
        ) : (
          <SortableContext items={jobs.map((j) => j.id)} strategy={verticalListSortingStrategy}>
            {cards}
          </SortableContext>
        )}
      </div>
    </div>
  );
}
