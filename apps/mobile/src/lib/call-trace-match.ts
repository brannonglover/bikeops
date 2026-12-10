/**
 * Which call trace an event's identifiers belong to.
 *
 * Leg identifiers (CallKit UUID, CallSid) name one attempt at a call. Our
 * call id names the Call row, which every attempt shares (a retried answer,
 * a callback). So leg identifiers decide first: an event from an earlier
 * attempt finds that attempt's trace, even after it finished, and never a
 * newer one. The call id alone matches an open trace whose own leg ids don't
 * contradict the event's, preferring one that hasn't ended: an ended attempt
 * stays open a few seconds for its teardown, and a newer attempt at the same
 * Call must not lose its events to it.
 *
 * Pure, with no React Native imports, so it can be exercised directly.
 */
export type CallIds = {
  callId?: string | null;
  callSid?: string | null;
  callkitUuid?: string | null;
};

export type MatchableTrace = {
  callId: string | null;
  callSid: string | null;
  callkitUuid: string | null;
  /** When the attempt ended; a trace stays open briefly after for teardown. */
  endedAt?: number | null;
};

export function legMatches(trace: MatchableTrace, ids: CallIds): boolean {
  return Boolean(
    (ids.callkitUuid && trace.callkitUuid === ids.callkitUuid) ||
      (ids.callSid && trace.callSid === ids.callSid)
  );
}

/** No leg identifier on the event contradicts one the trace already has. */
export function legCompatible(trace: MatchableTrace, ids: CallIds): boolean {
  return !(
    (ids.callkitUuid && trace.callkitUuid && trace.callkitUuid !== ids.callkitUuid) ||
    (ids.callSid && trace.callSid && trace.callSid !== ids.callSid)
  );
}

/**
 * The trace for `ids`: an open trace by leg ids, else a recently finished
 * one by leg ids, else an open trace by call id that no leg id contradicts,
 * one not yet ended first.
 */
export function pickTrace<T extends MatchableTrace>(
  open: Iterable<T>,
  recentlyFinished: Iterable<T>,
  ids: CallIds
): T | null {
  if (!ids.callId && !ids.callSid && !ids.callkitUuid) return null;
  const openList = [...open];
  for (const trace of openList) if (legMatches(trace, ids)) return trace;
  for (const trace of recentlyFinished) if (legMatches(trace, ids)) return trace;
  if (ids.callId) {
    const byCallId = openList.filter(
      (trace) => trace.callId === ids.callId && legCompatible(trace, ids)
    );
    return byCallId.find((trace) => trace.endedAt == null) ?? byCallId[0] ?? null;
  }
  return null;
}
