import { useCallback, useEffect, useRef, useState } from "react";
import { AudioDevice, Call, CallInvite } from "@twilio/voice-react-native-sdk";
import {
  answerQueuedCall,
  type IncomingInvite,
  listAudioDevices,
  onAudioDevicesUpdated,
  placeOutboundCall,
  releaseAudioSession,
  releaseStrayCalls,
  selectAudioDevice,
  ConnectTimeoutError,
  withConnectTimeout,
} from "@/lib/voice";
import { declineCall } from "@/lib/api";
import {
  attachCallIds,
  audioHealthFor,
  beginCallTrace,
  type CallIds,
  drainNativeDiagnostics,
  finishCallTrace,
  recordCallEvent,
  recordMediaSample,
  recordStatsUnavailable,
  refreshAudioHealth,
  sdkUuidOf,
} from "@/lib/call-diagnostics";
import { sampleFromStatsReport } from "@/lib/call-health";

export type CallStatus =
  | "idle"
  | "connecting"
  | "ringing"
  | "incoming"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed"
  /** Rang out: the caller has been handed to voicemail and is no longer ours. */
  | "voicemail";

export type CallState = {
  status: CallStatus;
  /** The other party — dialed number for outbound, caller for inbound. */
  number: string | null;
  displayName: string | null;
  direction: "inbound" | "outbound" | null;
  error: string | null;
  isMuted: boolean;
  /** Where call audio is routed right now — drives the speaker toggle. */
  audioRoute: AudioDevice.Type | null;
  /** When the media legs joined, for the in-call duration timer. */
  connectedAt: number | null;
  /** Server-side Call id of a ringing inbound call, from its notification. */
  pendingCallId: string | null;
  /**
   * When an inbound caller's hold runs out and the server sends them to
   * voicemail, as epoch milliseconds. Past this moment there is nobody left in
   * the queue to answer, which is what retires the Answer button.
   */
  ringEndsAt: number | null;
  /**
   * Which connection attempt this state belongs to (0 when none). Async work
   * only writes state while the attempt it started for is still the one on
   * screen.
   */
  attemptId: number;
};

/** One dial or answer, from the tap (or CallKit action) to connected or given up. */
type Attempt = {
  id: number;
  direction: "inbound" | "outbound";
  /** The invite being answered, on the direct-ring path. */
  invite: CallInvite | null;
  /** The CallKit/SDK uuid of the attempt's call, once known. */
  uuid: string | null;
  ids: CallIds;
};

/** States a new incoming call may replace. */
function isFree(status: CallStatus): boolean {
  return (
    status === "idle" || status === "disconnected" || status === "failed" || status === "voicemail"
  );
}

const DISMISS_DELAY_MS = 3_000;

/**
 * Longer than a plain failure, because this one has something to read: what
 * happened to the caller and why ringing them straight back won't work.
 */
const VOICEMAIL_DISMISS_DELAY_MS = 12_000;

/**
 * Fallback ring window when a notification predates the server sending its own
 * deadline, matching RING_SECONDS in the server's voice-twiml. Only ever a
 * fallback: the server's value accounts for how long the caller has already
 * been holding, which a device woken by the fourth repeat of the ring cannot
 * work out for itself.
 */
export const RING_WINDOW_MS = 25_000;

/**
 * What to call the pre-connect phase. Direction is the whole story: dialing
 * out is "Calling", picking up is "Answering". Reporting the SDK's internal
 * progression instead made a single answer read as "Calling" then "Ringing"
 * before any audio, which looked like two things happening rather than one.
 */
export function callProgressLabel(state: CallState): string {
  switch (state.status) {
    case "connecting":
    case "ringing":
      return state.direction === "inbound" ? "Answering…" : "Calling…";
    case "incoming":
      return "Incoming call";
    case "voicemail":
      return "Sent to voicemail";
    case "reconnecting":
      return "Reconnecting…";
    case "disconnected":
      return "Call ended";
    case "failed":
      return "Call failed";
    default:
      return "";
  }
}

/**
 * How long to wait for the SDK to hand back a Call before giving up. The
 * native connect() can hang forever when CallKit refuses the call, so this is
 * the only thing standing between a refused call and a permanently stuck UI.
 */
const CONNECT_TIMEOUT_MS = 12_000;

/**
 * How long a call may sit in "connecting" without a word from the SDK.
 *
 * connect() resolving is not the same as a call existing: when the native
 * layer can't start one — CallKit refusing it, most often — a Call object
 * comes back and then never fires a single event, so CONNECT_TIMEOUT_MS above
 * never sees a failure to report. This is the backstop for that, and the
 * reason answering can no longer leave the screen reading "Answering…" until
 * the app is force-quit.
 */
const CONNECT_SILENCE_TIMEOUT_MS = 20_000;

/** What each bounded wait reports when it gives up, in the call's own words. */
const TIMEOUT_MESSAGES = {
  outbound: "The call couldn't be connected. Please try again.",
  inbound: "The call was answered but couldn't connect. The caller may need to call back.",
} as const;

/** Media statistics cadence: frequent while a call settles, then relaxed. */
const STATS_FAST_INTERVAL_MS = 2_000;
const STATS_FAST_PERIOD_MS = 20_000;
const STATS_SLOW_INTERVAL_MS = 10_000;

/** The identifiers diagnostics correlate a call by, read off an SDK Call. */
function idsOfCall(call: Call, callId?: string | null): CallIds {
  return { callkitUuid: sdkUuidOf(call), callSid: call.getSid() ?? null, callId: callId ?? null };
}

/** The same for a ringing invite. */
function idsOfInvite(invite: CallInvite, callId?: string | null): CallIds {
  return { callkitUuid: sdkUuidOf(invite), callSid: invite.getCallSid(), callId: callId ?? null };
}

const IDLE_STATE: CallState = {
  status: "idle",
  number: null,
  displayName: null,
  direction: null,
  error: null,
  isMuted: false,
  audioRoute: null,
  connectedAt: null,
  pendingCallId: null,
  ringEndsAt: null,
  attemptId: 0,
};

/**
 * Owns the single active call for the app — outbound dials and inbound calls
 * alike.
 *
 * Inbound calls arrive one of two ways, depending on the shop's server:
 *  - As Twilio Client invites (<Dial><Client>), which the OS rings natively;
 *    presentInvite() mirrors them here and answering accepts the invite.
 *  - As ordinary push notifications, with the caller holding in a server-side
 *    queue; presentIncomingCall() puts the ringing UI up and answering dials
 *    into that queue.
 * The app handles both so it can ship before the server switches over.
 */
export function useCallManager() {
  const [state, setState] = useState<CallState>(IDLE_STATE);
  /**
   * The SDK Call this screen is showing. Every call event handler checks it
   * is still this call before touching state: a late event from a call that
   * already ended (or was given up on) must never end, or resurrect, the one
   * on screen now.
   */
  const callRef = useRef<Call | null>(null);
  /**
   * The Twilio invite behind a ringing inbound call, when staff are rung with
   * real Client invites. Null on the legacy path, where a notification
   * announces a caller holding in the queue and there is no invite to accept —
   * which is exactly what the two branches in acceptIncoming/rejectIncoming
   * below are choosing between.
   */
  const inviteRef = useRef<CallInvite | null>(null);
  /**
   * The one connection attempt in flight: a dial, an in-app or lock-screen
   * answer, or a queue answer. Its id is what scopes the connect timeout and
   * every async continuation to this attempt; its uuid (once the SDK has a
   * Call) is what the timeout may disconnect, and nothing else.
   */
  const attemptRef = useRef<Attempt | null>(null);
  const attemptSeqRef = useRef(0);
  /**
   * SDK uuids whose events are already wired, for the life of the hook. The
   * SDK can hand back more than one Call object for the same call — the
   * invite's Accepted event and the accept() promise each build their own,
   * and a foreground sweep finds it again — and every object receives every
   * native event, so wiring a second one would handle each event twice.
   */
  const wiredUuidsRef = useRef<Set<string>>(new Set());
  /** Identifiers of the call on screen, for diagnostics from effects. */
  const callIdsRef = useRef<CallIds>({});

  const beginAttempt = useCallback(
    (direction: "inbound" | "outbound", invite: CallInvite | null, ids: CallIds): number => {
      attemptSeqRef.current += 1;
      const id = attemptSeqRef.current;
      attemptRef.current = { id, direction, invite, uuid: invite ? sdkUuidOf(invite) : null, ids };
      callIdsRef.current = ids;
      return id;
    },
    []
  );

  const isCurrentAttempt = (id: number) => attemptRef.current?.id === id;

  /** Spares whatever call is current when the sweep actually runs. */
  const keepCurrentCall = useCallback((call: Call) => {
    const current = callRef.current;
    if (!current) return false;
    if (current === call) return true;
    const uuid = sdkUuidOf(call);
    return uuid !== null && uuid === sdkUuidOf(current);
  }, []);

  /** Wires the shared lifecycle events every connected call needs. */
  const attachCallListeners = useCallback((call: Call, callId?: string | null) => {
    const uuid = sdkUuidOf(call);
    if (uuid !== null) {
      if (wiredUuidsRef.current.has(uuid)) {
        recordCallEvent("duplicate_call_handle_ignored", idsOfCall(call, callId));
        return;
      }
      wiredUuidsRef.current.add(uuid);
    } else if (callRef.current === call) {
      return;
    }
    callRef.current = call;
    const attempt = attemptRef.current;
    if (attempt && attempt.uuid === null) attempt.uuid = uuid;
    const ids = () => idsOfCall(call, callId ?? callIdsRef.current.callId);
    callIdsRef.current = ids();
    recordCallEvent("listeners_attached", ids());

    const isCurrent = () => callRef.current === call;
    /** Late events from a call no longer on screen are recorded, never acted on. */
    const stale = (event: string) => {
      if (isCurrent()) return false;
      recordCallEvent("stale_call_event_ignored", ids(), { data: { event } });
      return true;
    };
    const retire = () => {
      call.removeAllListeners();
      if (uuid !== null) {
        // Forget it a little later: duplicate handles for the same call can
        // still surface (a late accept() result) and must not be re-wired.
        setTimeout(() => wiredUuidsRef.current.delete(uuid), 60_000);
      }
    };

    call.on(Call.Event.Ringing, () => {
      recordCallEvent("sdk_ringing", ids());
      if (stale("ringing")) return;
      setState((prev) => ({ ...prev, status: "ringing" }));
    });
    call.on(Call.Event.Connected, () => {
      callIdsRef.current = ids();
      recordCallEvent("sdk_connected", ids());
      if (stale("connected")) return;
      if (attemptRef.current?.uuid === uuid) attemptRef.current = null;
      setState((prev) => ({
        ...prev,
        status: "connected",
        // Reconnects re-fire Connected; keep the original start so the timer
        // shows the length of the call, not of the latest media session.
        connectedAt: prev.connectedAt ?? Date.now(),
      }));
    });
    call.on(Call.Event.Disconnected, (error) => {
      recordCallEvent("sdk_disconnected", ids(), {
        data: { code: error?.code ?? null, message: error?.message ?? null },
      });
      finishCallTrace(ids(), error ? "disconnected_with_error" : "disconnected");
      retire();
      // Ended by hangUp or the connect timeout (both drop callRef first), or a
      // call superseded by a newer one: the screen already says what to say.
      if (stale("disconnected")) return;
      callRef.current = null;
      const wasAttempt = attemptRef.current?.uuid === uuid;
      const viaInvite = wasAttempt && attemptRef.current?.invite != null;
      if (wasAttempt) attemptRef.current = null;
      setState((prev) => {
        if (error) {
          return { ...prev, status: "disconnected", error: error.message ?? null };
        }
        // A leg that never connected did not "end" — it never got through.
        // Twilio reports a busy or unanswered number by simply ending the
        // call, so without this a dial to a customer who is mid-voicemail
        // read as nothing happening at all: "Calling…" for a few seconds and
        // then the screen quietly vanishing.
        if (prev.direction === "outbound" && prev.connectedAt === null) {
          return {
            ...prev,
            status: "disconnected",
            error: "They didn't pick up — the line was busy or rang out.",
          };
        }
        if (prev.direction === "inbound" && prev.connectedAt === null) {
          // Direct ring: the caller hung up mid-answer, or another phone's
          // answer won the claim and this leg was released.
          if (viaInvite) {
            return {
              ...prev,
              status: "disconnected",
              error:
                "The call ended before it connected — the caller hung up or another phone answered.",
            };
          }
          // Queue path: the answer leg found nobody in the queue, so the
          // caller had already been handed on.
          return { ...prev, status: "voicemail", error: null };
        }
        // A call that ran its course needs no announcement — the screen going
        // away is the message.
        return IDLE_STATE;
      });
    });
    call.on(Call.Event.Reconnecting, (error) => {
      recordCallEvent("sdk_reconnecting", ids(), { data: { code: error?.code ?? null } });
      if (stale("reconnecting")) return;
      setState((prev) => ({ ...prev, status: "reconnecting" }));
    });
    call.on(Call.Event.Reconnected, () => {
      recordCallEvent("sdk_reconnected", ids());
      if (stale("reconnected")) return;
      setState((prev) => ({ ...prev, status: "connected" }));
    });
    call.on(Call.Event.ConnectFailure, (error) => {
      recordCallEvent("sdk_connect_failure", ids(), {
        data: { code: error?.code ?? null, message: error?.message ?? null },
      });
      finishCallTrace(ids(), "connect_failure");
      retire();
      if (stale("connect_failure")) return;
      callRef.current = null;
      if (attemptRef.current?.uuid === uuid) attemptRef.current = null;
      setState((prev) => ({ ...prev, status: "failed", error: error?.message ?? null }));
    });
  }, []);

  const startCall = useCallback(
    async (toNumber: string, displayName?: string) => {
      const traceId = beginCallTrace("outbound");
      const attemptId = beginAttempt("outbound", null, {});
      callRef.current = null;
      setState({
        ...IDLE_STATE,
        status: "connecting",
        number: toNumber,
        displayName: displayName ?? null,
        direction: "outbound",
        attemptId,
      });
      recordCallEvent("dial_requested", {}, { direction: "outbound" });

      let dialing: Promise<Call> | null = null;
      try {
        // Clear anything a previous failed attempt left holding CallKit's
        // single call slot, or this dial is refused before it starts.
        await releaseStrayCalls(keepCurrentCall);
        dialing = placeOutboundCall(toNumber, displayName);
        const call = await withConnectTimeout(dialing, CONNECT_TIMEOUT_MS);
        if (!isCurrentAttempt(attemptId)) {
          // Given up on (hung up, or timed out) while the SDK was still
          // dialing: a call nobody is waiting for any more.
          recordCallEvent("dial_resolved_after_attempt_ended", idsOfCall(call));
          void call.disconnect().catch(() => {});
          return;
        }
        attachCallIds(traceId, idsOfCall(call));
        recordCallEvent("dial_started", idsOfCall(call));
        attachCallListeners(call);
      } catch (error) {
        const timedOut = error instanceof ConnectTimeoutError;
        recordCallEvent(timedOut ? "dial_timeout" : "dial_failed", {}, {
          data: { message: error instanceof Error ? error.message : String(error) },
        });
        // A dial that outlived the timeout can still hand back a call later.
        // Nobody is waiting for it any more, so end it the moment it appears
        // rather than let it ring the customer behind a failed screen.
        if (timedOut && dialing) {
          void dialing.then((late) => late.disconnect()).catch(() => {});
        }
        if (!isCurrentAttempt(attemptId)) return;
        attemptRef.current = null;
        finishCallTrace({}, timedOut ? "dial_timeout" : "dial_failed");
        await releaseStrayCalls(keepCurrentCall);
        setState((prev) =>
          prev.attemptId === attemptId
            ? {
                ...prev,
                status: "failed",
                error: error instanceof Error ? error.message : "Unable to place call",
              }
            : prev
        );
      }
    },
    [attachCallListeners, beginAttempt, keepCurrentCall]
  );

  /**
   * Puts the ringing UI up for an inbound call announced by a notification.
   * Safe to call more than once for the same call: the notification fires on
   * arrival when the app is foregrounded, and again when it is tapped.
   */
  const presentIncomingCall = useCallback(
    (incoming: {
      callId: string;
      number: string;
      displayName?: string | null;
      ringEndsAt?: number | null;
    }) => {
      const ringEndsAt = incoming.ringEndsAt ?? Date.now() + RING_WINDOW_MS;
      recordCallEvent(
        "ring_notification_presented",
        { callId: incoming.callId },
        { direction: "inbound", data: { path: "queue", expired: ringEndsAt <= Date.now() } }
      );
      setState((prev) => {
        // A second caller must not hijack the screen mid-call, and a repeat
        // notification for the call already showing must not reset it. The
        // terminal states are fair game: they linger for a few seconds after
        // a call ends, and a new call arriving in that window should ring.
        if (!isFree(prev.status)) return prev;
        return {
          ...IDLE_STATE,
          // A notification tapped after the window closed announces a caller
          // who has already been handed to voicemail. Offering Answer there is
          // what sent staff into a call that rang and then failed, so say what
          // happened instead of ringing for someone who is no longer holding.
          status: ringEndsAt <= Date.now() ? "voicemail" : "incoming",
          number: incoming.number,
          displayName: incoming.displayName ?? null,
          direction: "inbound",
          pendingCallId: incoming.callId,
          ringEndsAt,
        };
      });
    },
    []
  );

  /**
   * Mirrors an inbound Twilio invite into app state.
   *
   * Fed by CallProvider from two places: the SDK's live CallInvite event, and
   * the invites already pending when JS starts. Invites only arrive once the
   * shop's server rings staff with <Dial><Client> (voiceNativeRingEnabled);
   * until then the notification path in presentIncomingCall does the ringing
   * and this never runs.
   *
   * The phone is already ringing when this runs — the SDK reports the call to
   * CallKit (or Android's incoming-call notification) natively, before JS is
   * necessarily awake — so this does not start anything. It exists so the app's
   * own screen agrees with the one the OS is showing, and so answering from
   * either place ends up in the same state.
   */
  const presentInvite = useCallback(
    (incoming: IncomingInvite) => {
      const { invite } = incoming;
      // The launch sweep and the live event can both hand over the same
      // invite, as two different CallInvite objects. Wiring it twice would
      // attach every call listener twice once it is answered — and an invite
      // already being answered must not be presented again at all.
      const sid = invite.getCallSid();
      const current = inviteRef.current;
      if (current && current.getCallSid() === sid) return;
      const answering = attemptRef.current?.invite;
      if (answering && answering.getCallSid() === sid) return;

      const ids = idsOfInvite(invite, incoming.callId);
      recordCallEvent("invite_presented", ids, { direction: "inbound", data: { path: "direct" } });

      // Hand the audio session back while the phone is still ringing, so it is
      // free for CallKit to activate the moment the call is answered — from
      // this app or from the system screen, which never passes through
      // acceptIncoming. The decision is native and serialized with CallKit's
      // callbacks (see releaseAudioSession): it never touches a session a
      // call has claimed, whatever JS believes.
      void releaseAudioSession().then((outcome) =>
        recordCallEvent("audio_session_release", ids, { data: { outcome, at: "ring" } })
      );

      /** Whether this invite is the one being answered right now. */
      const isAnswering = () => attemptRef.current?.invite === invite;

      // Cancelled is the device-side half of the server's leg sweep: the caller
      // hung up, their hold ran out, or a colleague picked up. Whichever it
      // was, there is nothing left to answer — including an answer already
      // under way, which ends now rather than when the connect timeout fires.
      invite.on(CallInvite.Event.Cancelled, () => {
        recordCallEvent("invite_cancelled_event", ids);
        // Accepted not fired yet (no Call wired): the answer is still starting.
        if (isAnswering() && callRef.current === null) {
          attemptRef.current = null;
          inviteRef.current = null;
          finishCallTrace(ids, "cancelled_during_answer");
          setState((prev) =>
            prev.status === "connecting"
              ? {
                  ...prev,
                  status: "disconnected",
                  error: "The caller hung up before the call connected.",
                }
              : prev
          );
          return;
        }
        if (inviteRef.current !== invite) return;
        inviteRef.current = null;
        finishCallTrace(ids, "cancelled");
        setState((prev) => (prev.status === "incoming" ? IDLE_STATE : prev));
      });

      // Accepted and Rejected fire for the native UI too, so answering from the
      // CallKit screen lands here rather than only in acceptIncoming. This is
      // the one place an answered invite's Call is wired: the event fires as
      // the answer begins, while accept() only settles once the call has
      // connected — too late to catch its first events.
      invite.on(CallInvite.Event.Accepted, (call) => {
        recordCallEvent("invite_accepted_event", { ...ids, ...idsOfCall(call, incoming.callId) });
        inviteRef.current = null;
        if (!isAnswering()) {
          // Answered from the lock screen or CallKit UI: no in-app attempt yet.
          const attemptId = beginAttempt("inbound", invite, ids);
          recordCallEvent("answer_requested", ids, { data: { source: "callkit" } });
          setState((prev) => ({
            ...prev,
            status: "connecting",
            direction: "inbound",
            error: null,
            attemptId,
          }));
        }
        attachCallListeners(call, incoming.callId);
      });

      invite.on(CallInvite.Event.Rejected, () => {
        recordCallEvent("invite_rejected_event", ids);
        if (isAnswering()) attemptRef.current = null;
        if (inviteRef.current !== invite) return;
        inviteRef.current = null;
        finishCallTrace(ids, "rejected");
        setState((prev) => (prev.status === "incoming" ? IDLE_STATE : prev));
      });

      setState((prev) => {
        // A second caller must not take the screen from a call in progress.
        if (!isFree(prev.status)) return prev;
        inviteRef.current = invite;
        return {
          ...IDLE_STATE,
          status: "incoming",
          number: incoming.from,
          displayName: incoming.displayName,
          direction: "inbound",
          pendingCallId: incoming.callId,
          // No deadline to track: the invite is cancelled when the caller goes,
          // so nothing here has to retire the answer buttons on a clock.
          ringEndsAt: null,
        };
      });
    },
    [attachCallListeners, beginAttempt]
  );

  /**
   * Takes over a call that was answered before JS was running.
   *
   * Answering from the lock screen while the app is terminated is handled by
   * the SDK and CallKit alone: by the time a line of JS runs the call is up,
   * and neither the invite nor its Accepted event is anywhere to be seen. This
   * is how the app's own screen, with its hang-up and mute, catches up with it.
   */
  const adoptActiveCall = useCallback(
    (call: Call) => {
      const uuid = sdkUuidOf(call);
      const current = callRef.current;
      if (
        current &&
        (current === call ||
          (uuid !== null && uuid === sdkUuidOf(current)) ||
          (current.getSid() !== undefined && current.getSid() === call.getSid()))
      ) {
        return;
      }
      if (uuid !== null && wiredUuidsRef.current.has(uuid)) return;
      recordCallEvent("adopted_active_call", idsOfCall(call), { direction: "inbound" });
      attemptRef.current = null;
      attachCallListeners(call);
      setState({
        ...IDLE_STATE,
        status: "connected",
        number: call.getFrom() ?? null,
        direction: "inbound",
        // When it actually connected is not on record here, so the timer
        // counts from when the app found it rather than from nothing.
        connectedAt: Date.now(),
      });
    },
    [attachCallListeners]
  );

  const acceptIncoming = useCallback(async () => {
    // A real invite is accepted, not dialed. This is also what keeps the old
    // CallKit collision away: accepting runs a CXAnswerCallAction, never the
    // CXStartCallAction that connect() needs and that used to be refused,
    // leaving connect() hanging with no call ever reaching Twilio.
    const invite = inviteRef.current;
    if (invite) {
      const ids = idsOfInvite(invite, state.pendingCallId);
      const attemptId = beginAttempt("inbound", invite, ids);
      recordCallEvent("answer_requested", ids, { data: { source: "app" } });
      setState((prev) => ({ ...prev, status: "connecting", error: null, attemptId }));

      // No audio-session release here. It already ran when the ring began,
      // and nothing in the app can take the session back while a call exists
      // (the patched expo-audio/expo-video stand down for any CallKit call).

      // accept() is not awaited for the Call: the invite's Accepted event wires
      // it (see presentInvite). It does always settle — the patched SDK keeps
      // one completion per call and settles it on connect, failure, cancel,
      // refusal, an end before connecting, or a provider reset — so this
      // handler is the answer's failure path, not a dangling promise. The
      // connect timeout below bounds the whole attempt regardless.
      invite.accept().then(
        () => recordCallEvent("invite_accept_resolved", ids),
        (error: unknown) => {
          recordCallEvent("invite_accept_rejected", ids, {
            data: { message: error instanceof Error ? error.message : String(error) },
          });
          // Settled for an attempt that is already over (cancelled, timed
          // out, hung up) or that has a Call whose own events now speak for it.
          if (!isCurrentAttempt(attemptId) || callRef.current !== null) return;
          attemptRef.current = null;
          if (inviteRef.current === invite) inviteRef.current = null;
          finishCallTrace(ids, "answer_failed");
          setState((prev) =>
            prev.attemptId === attemptId && prev.status === "connecting"
              ? {
                  ...prev,
                  status: "failed",
                  error: "This call couldn't be answered. The caller may have hung up.",
                }
              : prev
          );
        }
      );
      return;
    }

    const callId = state.pendingCallId;
    if (!callId) return;
    // Tapped in the instant the window closed. Dialing now would bridge into
    // an empty queue and fail a few seconds later with nothing to explain it.
    if (state.ringEndsAt !== null && Date.now() >= state.ringEndsAt) {
      setState((prev) => ({ ...prev, status: "voicemail", error: null }));
      return;
    }
    const traceId = beginCallTrace("inbound", { path: "queue" });
    attachCallIds(traceId, { callId });
    const attemptId = beginAttempt("inbound", null, { callId });
    callRef.current = null;
    setState((prev) => ({ ...prev, status: "connecting", error: null, attemptId }));
    recordCallEvent("answer_requested", { callId }, { data: { source: "app", path: "queue" } });
    let answering: Promise<Call> | null = null;
    try {
      await releaseStrayCalls(keepCurrentCall);
      answering = answerQueuedCall(callId, state.displayName ?? undefined);
      const call = await withConnectTimeout(answering, CONNECT_TIMEOUT_MS);
      if (!isCurrentAttempt(attemptId)) {
        recordCallEvent("queue_answer_resolved_after_attempt_ended", idsOfCall(call, callId));
        void call.disconnect().catch(() => {});
        return;
      }
      attachCallIds(traceId, idsOfCall(call, callId));
      recordCallEvent("queue_answer_started", idsOfCall(call, callId));
      attachCallListeners(call, callId);
    } catch (error) {
      const timedOut = error instanceof ConnectTimeoutError;
      recordCallEvent(timedOut ? "queue_answer_timeout" : "queue_answer_failed", { callId }, {
        data: { message: error instanceof Error ? error.message : String(error) },
      });
      // As in startCall: a leg that turns up after we gave up is ended, not
      // left to bridge into a caller this screen has already written off.
      if (timedOut && answering) {
        void answering.then((late) => late.disconnect()).catch(() => {});
      }
      if (!isCurrentAttempt(attemptId)) return;
      attemptRef.current = null;
      finishCallTrace({ callId }, timedOut ? "answer_timeout" : "answer_failed");
      // Leaving the refused call in place would block the next answer too.
      await releaseStrayCalls(keepCurrentCall);
      const rangOut = state.ringEndsAt !== null && Date.now() >= state.ringEndsAt;
      setState((prev) => {
        if (prev.attemptId !== attemptId) return prev;
        // The window ran out mid-answer, so this isn't a call that broke — it
        // is a caller who left. Report the reason rather than a bare failure.
        return rangOut
          ? { ...prev, status: "voicemail", error: null }
          : {
              ...prev,
              status: "failed",
              error: error instanceof Error ? error.message : "Unable to answer call",
            };
      });
    }
  }, [
    attachCallListeners,
    beginAttempt,
    keepCurrentCall,
    state.pendingCallId,
    state.displayName,
    state.ringEndsAt,
  ]);

  const rejectIncoming = useCallback(async () => {
    const invite = inviteRef.current;
    const callId = state.pendingCallId;
    recordCallEvent(
      "decline_requested",
      invite ? idsOfInvite(invite, callId) : { callId },
      { data: { path: invite ? "direct" : "queue" } }
    );
    if (!invite && callId) finishCallTrace({ callId }, "declined");
    inviteRef.current = null;
    setState(IDLE_STATE);

    if (invite) {
      try {
        // Declining is per-device. It silences this phone and leaves every
        // other one ringing; the server hears about it through the leg's own
        // status callback and only sends the caller to voicemail once the last
        // device has said no. Telling the server from here instead would lose
        // the decline whenever someone rejects and pockets their phone.
        await invite.reject();
      } catch {
        // The invite was already gone — cancelled, or taken elsewhere.
      }
      return;
    }

    if (!callId) return;
    try {
      // Sends the caller to voicemail now instead of leaving them on hold for
      // the remainder of the ring window.
      await declineCall(callId);
    } catch {
      // They still time out to voicemail on their own — nothing to recover.
    }
  }, [state.pendingCallId]);

  // A connect that never came to anything: no Ringing, no Connected, no
  // Disconnected. Tear down whatever the SDK handed back and say so, rather
  // than leaving an inert screen over the app.
  //
  // Bounded on purpose. An answered call that never connects is still a
  // failure the person holding the phone needs to hear about, with the CallKit
  // call ended so the next one isn't refused — an indefinite "connecting"
  // would trade one stuck screen for another.
  //
  // Scoped to one attempt: the timer belongs to the attempt that was
  // connecting when it started, and on firing it only ever ends that
  // attempt's own call (by uuid) or invite. A newer attempt, or a call that
  // connected in the meantime, is left alone.
  const connectingAttemptId = state.status === "connecting" ? state.attemptId : 0;
  useEffect(() => {
    if (connectingAttemptId === 0) return;
    const attemptId = connectingAttemptId;

    // While waiting, keep the diagnostics current: native milestones (the
    // answer fulfilled, the audio session activating) and the audio health
    // that depends on how long those are taking.
    const poll = setInterval(() => {
      void drainNativeDiagnostics().then(() => refreshAudioHealth(callIdsRef.current));
    }, STATS_FAST_INTERVAL_MS);

    const timer = setTimeout(() => {
      const attempt = attemptRef.current;
      if (!attempt || attempt.id !== attemptId) return;
      const current = callRef.current;
      const call =
        current && (attempt.uuid === null || sdkUuidOf(current) === attempt.uuid) ? current : null;
      const ids = call ? idsOfCall(call, attempt.ids.callId) : attempt.ids;
      recordCallEvent("connect_timeout", ids, {
        data: {
          waitedMs: CONNECT_SILENCE_TIMEOUT_MS,
          attemptId,
          direction: attempt.direction,
          hadCall: call !== null,
          answerPending: attempt.invite !== null && call === null,
          audio: audioHealthFor(ids),
        },
      });
      // Drop it from the screen first, so the Disconnected that the
      // disconnect provokes reads as stale rather than as "call ended".
      attemptRef.current = null;
      if (call) callRef.current = null;
      void (async () => {
        try {
          if (call) {
            await call.disconnect();
          } else if (attempt.invite) {
            // Answered, but the SDK never produced a call: ending the invite
            // ends the CallKit call that the answer left open.
            await attempt.invite.reject();
          }
        } catch {
          // Already gone.
        } finally {
          // Sweep leftovers only if no newer attempt has started meanwhile.
          if (attemptRef.current === null) await releaseStrayCalls(keepCurrentCall);
          finishCallTrace(ids, "connect_timeout");
        }
      })();
      setState((prev) =>
        prev.attemptId === attemptId && prev.status === "connecting"
          ? {
              ...prev,
              status: "failed",
              error:
                attempt.direction === "inbound"
                  ? TIMEOUT_MESSAGES.inbound
                  : TIMEOUT_MESSAGES.outbound,
            }
          : prev
      );
    }, CONNECT_SILENCE_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      clearInterval(poll);
    };
  }, [connectingAttemptId, keepCurrentCall]);

  // Media statistics for a connected call: whether packets actually flow each
  // way, which is what tells a working call from a silent one. Diagnostics
  // only for now — the screen still keys off the call's lifecycle alone.
  const inCall = state.status === "connected" || state.status === "reconnecting";
  useEffect(() => {
    if (!inCall) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();

    const tick = async () => {
      const call = callRef.current;
      if (cancelled || !call) return;
      const ids = idsOfCall(call, callIdsRef.current.callId);
      try {
        const report = await call.getStats();
        if (cancelled) return;
        recordMediaSample(ids, sampleFromStatsReport(report, Date.now()));
      } catch (error) {
        // Recorded as a gap, so missing statistics read as "unknown", never
        // as media that stopped.
        recordStatsUnavailable(ids, error instanceof Error ? error.message : String(error));
      }
      await drainNativeDiagnostics();
      refreshAudioHealth(callIdsRef.current);
      if (cancelled) return;
      const elapsed = Date.now() - startedAt;
      timer = setTimeout(
        () => void tick(),
        elapsed < STATS_FAST_PERIOD_MS ? STATS_FAST_INTERVAL_MS : STATS_SLOW_INTERVAL_MS
      );
    };

    timer = setTimeout(() => void tick(), 1_000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [inCall]);

  // Only failures reach these states now, and they clear themselves rather
  // than leaving the overlay pinned over the app waiting to be dismissed.
  useEffect(() => {
    if (
      state.status !== "disconnected" &&
      state.status !== "failed" &&
      state.status !== "voicemail"
    ) {
      return;
    }
    const timer = setTimeout(
      () => setState((prev) => (isFree(prev.status) && prev.status !== "idle" ? IDLE_STATE : prev)),
      state.status === "voicemail" ? VOICEMAIL_DISMISS_DELAY_MS : DISMISS_DELAY_MS
    );
    return () => clearTimeout(timer);
  }, [state.status]);

  /**
   * Retires the answer buttons the moment the caller's hold runs out.
   *
   * Nothing tells the app that a caller gave up waiting: the ring is a string
   * of notifications that simply stops arriving, so a screen left on
   * "Incoming call" would sit there offering to answer a queue with nobody in
   * it. The server sends the deadline with every ring; this is what acts on
   * it.
   */
  useEffect(() => {
    if (state.status !== "incoming" || state.ringEndsAt === null) return;
    const timer = setTimeout(
      () =>
        setState((prev) =>
          prev.status === "incoming" ? { ...prev, status: "voicemail" } : prev
        ),
      Math.max(state.ringEndsAt - Date.now(), 0)
    );
    return () => clearTimeout(timer);
  }, [state.status, state.ringEndsAt]);

  /**
   * End always clears the screen, even when no Call object was ever handed
   * back. Without that, a connect() that never settled left the user staring
   * at "Calling…" with an inert button and no way out but force-quitting.
   */
  const hangUp = useCallback(async () => {
    const call = callRef.current;
    const attempt = attemptRef.current;
    const ids = call ? idsOfCall(call, callIdsRef.current.callId) : callIdsRef.current;
    recordCallEvent("hangup_requested", ids, {
      data: { hadCall: call !== null, answerPending: attempt?.invite != null && call === null },
    });
    if (!call) finishCallTrace(ids, "hangup_without_call");
    // Off the screen first: the Disconnected that follows is then stale and
    // announces nothing.
    callRef.current = null;
    inviteRef.current = null;
    attemptRef.current = null;
    setState(IDLE_STATE);
    try {
      if (call) {
        await call.disconnect();
      } else if (attempt?.invite) {
        // Ended while the answer was still starting: end the CallKit call.
        await attempt.invite.reject().catch(() => {});
      }
    } finally {
      // Covers the wedged case, where CallKit holds a call the JS never saw.
      await releaseStrayCalls(keepCurrentCall);
    }
  }, [keepCurrentCall]);

  const toggleMute = useCallback(async () => {
    const call = callRef.current;
    if (!call) return;
    const next = !state.isMuted;
    await call.mute(next);
    setState((prev) => ({ ...prev, isMuted: next }));
  }, [state.isMuted]);

  /**
   * Flips between earpiece and speaker. A paired bluetooth headset counts as
   * "not speakerphone", so turning the speaker off from there hands audio back
   * to the headset rather than forcing the earpiece.
   */
  const toggleSpeaker = useCallback(async () => {
    const wantSpeaker = state.audioRoute !== AudioDevice.Type.Speaker;
    if (wantSpeaker) {
      if (await selectAudioDevice(AudioDevice.Type.Speaker)) {
        setState((prev) => ({ ...prev, audioRoute: AudioDevice.Type.Speaker }));
      }
      return;
    }
    // Prefer bluetooth on the way back; fall back to the earpiece.
    for (const type of [AudioDevice.Type.Bluetooth, AudioDevice.Type.Earpiece]) {
      if (await selectAudioDevice(type)) {
        setState((prev) => ({ ...prev, audioRoute: type }));
        return;
      }
    }
  }, [state.audioRoute]);

  /** Sends a DTMF tone — for phone trees reached from an outbound call. */
  const sendDigits = useCallback(async (digits: string) => {
    await callRef.current?.sendDigits(digits);
  }, []);

  // Track the live route so the speaker button reflects reality: Twilio moves
  // audio on its own when a headset connects or CallKit answers a call.
  useEffect(() => {
    let cancelled = false;

    const sync = async () => {
      try {
        const { selected } = await listAudioDevices();
        if (cancelled) return;
        setState((prev) => ({ ...prev, audioRoute: selected?.type ?? null }));
      } catch {
        // Route readback is cosmetic — a failure just leaves the toggle as-is.
      }
    };

    void sync();
    const unsubscribe = onAudioDevicesUpdated((_devices, selected) => {
      setState((prev) => ({ ...prev, audioRoute: selected?.type ?? prev.audioRoute }));
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const reset = useCallback(() => {
    callRef.current = null;
    inviteRef.current = null;
    attemptRef.current = null;
    setState(IDLE_STATE);
  }, []);

  return {
    state,
    startCall,
    presentIncomingCall,
    presentInvite,
    adoptActiveCall,
    acceptIncoming,
    rejectIncoming,
    hangUp,
    toggleMute,
    toggleSpeaker,
    sendDigits,
    reset,
  };
}
