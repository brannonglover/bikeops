import type { QueryClient } from "@tanstack/react-query";
import { mergeBoardJob } from "@/lib/board-stage-merge";
import type { Job } from "@/lib/types";

const JOB_LIST_QUERY_KEYS = [["jobs"], ["jobs", "archived"]] as const;

/** Update a job in all known list caches (board, archive, etc.). */
export function updateJobInListCaches(queryClient: QueryClient, job: Job): void {
  for (const queryKey of JOB_LIST_QUERY_KEYS) {
    const prevJobs = queryClient.getQueryData<Job[]>(queryKey);
    if (prevJobs && Array.isArray(prevJobs)) {
      queryClient.setQueryData(
        queryKey,
        prevJobs.map((j) => (j.id === job.id ? mergeBoardJob(j, job) : j))
      );
    }
  }
}

/**
 * A push said this job changed on the server (e.g. the customer approved an
 * estimate, which adds lines to the invoice): reload it wherever it is on screen
 * and mark it out of date everywhere else.
 */
export function refreshJobFromNotification(
  queryClient: QueryClient,
  data: { type?: string; jobId?: string } | null | undefined
): void {
  if (data?.type !== "job_update" || !data.jobId) return;
  void queryClient.invalidateQueries({ queryKey: ["job", data.jobId] });
  void queryClient.invalidateQueries({ queryKey: ["job-estimates", data.jobId] });
  void queryClient.invalidateQueries({ queryKey: ["jobs"], exact: true });
}

/** Merge incoming job data into job + jobs list caches without regressing board stage. */
export function syncJobToCaches(
  queryClient: QueryClient,
  jobId: string,
  incoming: Job
): Job {
  const liveJob = queryClient.getQueryData<Job>(["job", jobId]);
  const merged = liveJob ? mergeBoardJob(liveJob, incoming) : incoming;

  queryClient.setQueryData(["job", jobId], merged);
  updateJobInListCaches(queryClient, merged);

  return merged;
}
