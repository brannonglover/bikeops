"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { JobDetailModal } from "@/components/jobs/JobDetailModal";
import { ArchiveJobCard } from "@/components/archive/ArchiveJobCard";
import { ArchivePagination } from "@/components/archive/ArchivePagination";
import type { Job } from "@/lib/types";
import { ListSkeleton } from "@/components/ui/Skeleton";

const ARCHIVE_PAGE_SIZE = 30;

function formatArchivedDate(d: Date | string | null) {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

type ArchiveTab = "completed" | "cancelled";

/** Active board jobs use updatedAt ordering from the archive API — show when archivedAt is absent. */
function formatActivityDate(d: Date | string | null | undefined) {
  if (!d) return "—";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function cancelledFooterPrimary(job: Job) {
  if (job.archivedAt) {
    return `Archived ${formatArchivedDate(job.archivedAt)}`;
  }
  return `Updated ${formatActivityDate(job.updatedAt)}`;
}

export default function ArchivePage() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<ArchiveTab>("completed");
  const [currentPage, setCurrentPage] = useState(1);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const dismissDateToastJobIdRef = useRef<string | null>(null);

  const fetchJobs = useCallback(() => {
    setLoading(true);
    fetch("/api/jobs?archived=true&view=board", { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => setJobs(Array.isArray(data) ? data : []))
      .catch(() => setJobs([]))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    fetchJobs();
  }, [fetchJobs]);

  const showSavedToast = useCallback((message: string) => {
    setSavedToast(message);
    window.setTimeout(() => setSavedToast(null), 3000);
  }, []);

  useEffect(() => {
    if (selectedJob) dismissDateToastJobIdRef.current = null;
  }, [selectedJob]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return jobs;
    return jobs.filter((job) => {
      const bike = `${job.bikeMake ?? ""} ${job.bikeModel ?? ""}`.toLowerCase();
      const customer = `${job.customer?.firstName ?? ""} ${job.customer?.lastName ?? ""}`.toLowerCase();
      const notes = `${job.customerNotes ?? ""} ${job.notes ?? ""}`.toLowerCase();
      return (
        job.id.toLowerCase().includes(q) ||
        bike.includes(q) ||
        customer.includes(q) ||
        notes.includes(q)
      );
    });
  }, [jobs, query]);

  const archivedCompletedJobs = useMemo(() => {
    const list = filtered.filter((j) => j.stage !== "CANCELLED");
    return [...list].sort((a, b) => {
      const ta = new Date(a.archivedAt ?? 0).getTime();
      const tb = new Date(b.archivedAt ?? 0).getTime();
      return tb - ta;
    });
  }, [filtered]);

  const archivedCancelledJobs = useMemo(() => {
    const list = filtered.filter((j) => j.stage === "CANCELLED");
    return [...list].sort((a, b) => {
      const ta = new Date(a.updatedAt ?? a.createdAt ?? 0).getTime();
      const tb = new Date(b.updatedAt ?? b.createdAt ?? 0).getTime();
      return tb - ta;
    });
  }, [filtered]);

  const activeJobs =
    activeTab === "completed" ? archivedCompletedJobs : archivedCancelledJobs;

  const totalPages = Math.max(1, Math.ceil(activeJobs.length / ARCHIVE_PAGE_SIZE));

  const paginatedJobs = useMemo(() => {
    const start = (currentPage - 1) * ARCHIVE_PAGE_SIZE;
    return activeJobs.slice(start, start + ARCHIVE_PAGE_SIZE);
  }, [activeJobs, currentPage]);

  useEffect(() => {
    setCurrentPage(1);
  }, [activeTab, query]);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex shrink-0 flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground mb-1">Archive</h1>
          <p className="text-text-secondary">
            Completed jobs you have archived and cancelled jobs for reference — they no longer appear on the Job Board.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
          <div className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400">
              <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
                <path
                  fillRule="evenodd"
                  d="M8.5 3.5a5 5 0 103.916 8.104l3.24 3.24a.75.75 0 101.06-1.06l-3.24-3.24A5 5 0 008.5 3.5zm-3.5 5a3.5 3.5 0 117 0 3.5 3.5 0 01-7 0z"
                  clipRule="evenodd"
                />
              </svg>
            </span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search jobs…"
              className="w-full sm:w-80 rounded-xl border border-slate-200 bg-white pl-9 pr-3 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 shadow-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>
          <button
            type="button"
            onClick={fetchJobs}
            disabled={loading}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {!loading && jobs.length > 0 && (
        <div
          role="tablist"
          aria-label="Archive categories"
          className="flex shrink-0 border-b border-slate-200"
        >
          <button
            type="button"
            id="archive-tab-completed"
            role="tab"
            aria-selected={activeTab === "completed"}
            onClick={() => setActiveTab("completed")}
            className={`px-4 py-3 text-sm font-medium transition-colors touch-manipulation ${
              activeTab === "completed"
                ? "text-blue-600 border-b-2 border-blue-600 -mb-px"
                : "text-slate-500 hover:text-slate-700"
            }`}
          >
            Completed
            <span className="ml-1.5 tabular-nums text-slate-400 font-normal">
              ({archivedCompletedJobs.length})
            </span>
          </button>
          <button
            type="button"
            id="archive-tab-cancelled"
            role="tab"
            aria-selected={activeTab === "cancelled"}
            onClick={() => setActiveTab("cancelled")}
            className={`px-4 py-3 text-sm font-medium transition-colors touch-manipulation ${
              activeTab === "cancelled"
                ? "text-blue-600 border-b-2 border-blue-600 -mb-px"
                : "text-slate-500 hover:text-slate-700"
            }`}
          >
            Cancelled
            <span className="ml-1.5 tabular-nums text-slate-400 font-normal">
              ({archivedCancelledJobs.length})
            </span>
          </button>
        </div>
      )}

      <div className="flex shrink-0 items-center justify-between gap-4">
        <p className="text-sm text-slate-500">
          {loading
            ? "Loading…"
            : activeJobs.length === 0
              ? activeTab === "completed"
                ? `No completed jobs${query.trim() ? " match your search" : ""}`
                : `No cancelled jobs${query.trim() ? " match your search" : ""}`
              : `${activeJobs.length} ${activeTab === "completed" ? "completed" : "cancelled"} job${
                  activeJobs.length === 1 ? "" : "s"
                }${query.trim() ? ` (of ${jobs.length} total)` : ""}`}
        </p>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {loading ? (
          <ListSkeleton rows={8} label="Loading archive" />
        ) : jobs.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-12 text-center shadow-sm">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-500">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 8v13H3V8" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M3 8l9-6 9 6" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 21V12h6v9" />
              </svg>
            </div>
            <h2 className="mt-4 text-lg font-semibold text-slate-900">No archived jobs yet</h2>
            <p className="mt-1 text-sm text-slate-600">
              Completed jobs appear here once archived from job details or the Job Board. Cancelled jobs appear here automatically.
            </p>
          </div>
        ) : activeJobs.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center shadow-sm">
            <p className="text-slate-700 font-semibold">
              {query.trim() ? "No matches" : activeTab === "completed" ? "No completed jobs" : "No cancelled jobs"}
            </p>
            <p className="mt-1 text-sm text-slate-500">
              {query.trim()
                ? "Try a different search."
                : activeTab === "completed"
                  ? "Archived completed jobs will appear here."
                  : "Cancelled jobs are added here automatically."}
            </p>
          </div>
        ) : (
          <div
            role="tabpanel"
            aria-labelledby={
              activeTab === "completed" ? "archive-tab-completed" : "archive-tab-cancelled"
            }
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="min-h-0 flex-1 overflow-y-auto scrollbar-autohide pb-4">
              <div className="grid min-h-full auto-rows-[minmax(min-content,1fr)] grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {paginatedJobs.map((job) => (
                  <ArchiveJobCard
                    key={job.id}
                    job={job}
                    variant={activeTab}
                    footerPrimary={
                      activeTab === "completed"
                        ? `Archived ${job.archivedAt ? formatArchivedDate(job.archivedAt) : "—"}`
                        : cancelledFooterPrimary(job)
                    }
                    onClick={() => setSelectedJob(job)}
                  />
                ))}
              </div>
            </div>
            <div className="shrink-0 border-t border-slate-200 pt-3">
              <ArchivePagination
                currentPage={currentPage}
                totalPages={totalPages}
                totalItems={activeJobs.length}
                pageSize={ARCHIVE_PAGE_SIZE}
                onPageChange={setCurrentPage}
              />
            </div>
          </div>
        )}
      </div>

      <JobDetailModal
        job={selectedJob}
        isOpen={!!selectedJob}
        onClose={() => setSelectedJob(null)}
        onDismissIntent={() => {
          dismissDateToastJobIdRef.current = selectedJob?.id ?? null;
        }}
        onJobUpdated={(updated) => {
          const staysInArchive =
            Boolean(updated.archivedAt) || updated.stage === "CANCELLED";
          if (!staysInArchive) {
            setSelectedJob(null);
            setJobs((prev) => prev.filter((j) => j.id !== updated.id));
            return;
          }
          setSelectedJob((prev) => (prev?.id === updated.id ? updated : prev));
          setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
        }}
        onJobDateSaved={(field, jobId) => {
          if (dismissDateToastJobIdRef.current !== jobId) return;
          dismissDateToastJobIdRef.current = null;
          const label =
            field === "pickupDate"
              ? "Pickup date"
              : field === "dropOffDate"
                ? "Drop-off date"
                : field === "collectionReturnWindow"
                  ? "Return window"
                  : "Pickup window";
          showSavedToast(`${label} updated`);
        }}
        onJobDeleted={(jobId) => {
          setSelectedJob(null);
          setJobs((prev) => prev.filter((j) => j.id !== jobId));
        }}
      />
      {savedToast && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[70] rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-800 shadow-soft"
          role="status"
        >
          {savedToast}
        </div>
      )}
    </div>
  );
}
