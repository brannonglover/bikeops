/**
 * Which call a session-wide native event belongs to.
 *
 * Audio session activation, deactivation, route changes and interruptions
 * describe the phone's one shared audio session, not a call, and often land
 * after the call that caused them has ended (deactivation follows the
 * disconnect). Attaching them to "the most recently active call" put
 * teardown events in the wrong trace or the device bucket (Phase 0C).
 *
 * The native layer now tags each one with the audio generation and the
 * CallKit UUID of the call whose answer or start asked for that session
 * (`audioCallUuid`). That explicit identity decides when present. Time is a
 * fallback only for events without it (an older build, or a session CallKit
 * activated with no request pending), and only when exactly one call could
 * own the event. Anything else goes to the device trace: an unattributed
 * event is better than one filed under the wrong call.
 *
 * Pure, with no React Native imports, so it can be exercised directly.
 */

/** A call trace an event could belong to. */
export type AttributionCandidate = {
  traceId: string;
  callkitUuid: string | null;
  startedAt: number;
  /** When the call ended; null while it is still going. */
  endedAt: number | null;
};

export type Attribution = { traceId: string; by: "callkit_uuid" | "time" };

/**
 * How long after a call ends an event with no identity may still be
 * attributed to it by time: the teardown (deactivation, the route returning
 * to the speaker) follows the disconnect within a second or two.
 */
export const TEARDOWN_WINDOW_MS = 10_000;

/** The explicit call identity a native session event carries, if any. */
export function audioCallUuidOf(data: Record<string, unknown> | undefined): string | null {
  const value = data?.audioCallUuid;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The trace a session-wide event at `t` belongs to, or null for the device
 * trace. `candidates` are the call traces still open or recently finished.
 *
 * - With an explicit CallKit UUID: the trace with that UUID, or none. Never
 *   time: the UUID says it belongs to a call, and if that call isn't here a
 *   guess could only pick the wrong one.
 * - Without: the one call that had started by `t` and either was still going
 *   or ended at most TEARDOWN_WINDOW_MS before it. Two such calls (a new call
 *   ringing during the last one's teardown) is ambiguous, so none.
 *
 * A call that started after the event can never receive it, so a previous
 * call's late events are never attached to a newer call.
 */
export function attributeSessionEvent(
  event: { t: number; audioCallUuid: string | null },
  candidates: readonly AttributionCandidate[]
): Attribution | null {
  if (event.audioCallUuid) {
    const owner = candidates.find((c) => c.callkitUuid === event.audioCallUuid);
    return owner ? { traceId: owner.traceId, by: "callkit_uuid" } : null;
  }
  const possible = candidates.filter(
    (c) =>
      c.startedAt <= event.t && (c.endedAt === null || event.t <= c.endedAt + TEARDOWN_WINDOW_MS)
  );
  return possible.length === 1 ? { traceId: possible[0].traceId, by: "time" } : null;
}
