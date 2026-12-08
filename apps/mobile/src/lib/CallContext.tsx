import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState, Pressable, Text, View } from "react-native";
import * as Notifications from "expo-notifications";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { Ionicons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  callProgressLabel,
  useCallManager,
  RING_WINDOW_MS,
  type CallState,
} from "@/hooks/useCallManager";
import { callsQueryKey } from "@/lib/staff-queries";
import { useAuth } from "@/lib/auth";
import { normalizeNotificationData } from "@/lib/notification-routing";
import {
  configureCallKit,
  getActiveCall,
  getPendingCallInvites,
  initializePushRegistry,
  onIncomingCallInvite,
  registerForIncomingCalls,
  unregisterForIncomingCalls,
} from "@/lib/voice";
import {
  flushCallDiagnostics,
  persistCallDiagnostics,
  recordCallEvent,
} from "@/lib/call-diagnostics";
import {
  desiredRegistration,
  microphoneAccessFrom,
  shouldPromptForMicrophone,
  type MicrophoneAccess,
  type RegistrationTarget,
} from "@/lib/calling-readiness";
import { useTheme } from "@/lib/ThemeContext";
import { formatPhoneNumber } from "@/lib/format";
import { CallScreen } from "@/components/calls/CallScreen";
import { colors, spacing, fontSize, borderRadius } from "@/lib/theme";

export type RegistrationState = {
  status: "idle" | "registering" | "registered" | "failed";
  error: string | null;
};

const REGISTRATION_IDLE: RegistrationState = { status: "idle", error: null };

const MICROPHONE_OFF: RegistrationState = {
  status: "failed",
  error: "Microphone access is off — this phone won't ring for calls",
};

/**
 * Folds the things a ring depends on into the one state screens show. A
 * failure in any wins, microphone and notifications first because those the
 * user can fix from Settings; otherwise the device is only "registered" once
 * all are.
 */
function combineRegistration(
  microphone: MicrophoneAccess,
  permission: RegistrationState,
  voice: RegistrationState
): RegistrationState {
  if (microphone === "denied") return MICROPHONE_OFF;
  if (permission.status === "failed") return permission;
  if (voice.status === "failed") return voice;
  if (permission.status === "registering" || voice.status === "registering") {
    return { status: "registering", error: null };
  }
  if (permission.status === "registered" && voice.status === "registered") {
    return { status: "registered", error: null };
  }
  return REGISTRATION_IDLE;
}

/**
 * A notification older than this is from a call that has already timed out to
 * voicemail, so tapping it should not raise a ringing screen for a caller who
 * is no longer there. Comfortably longer than the server's ring window.
 */
const CALL_NOTIFICATION_TTL_MS = 45_000;

type CallContextValue = {
  state: CallState;
  /**
   * Whether this device can actually receive inbound calls: notification
   * permission (the queue path rings by ordinary notification, and Android
   * needs it to show Twilio's call notification) and this device's Twilio
   * registration (the native-ring path pushes only to registered devices).
   */
  registration: RegistrationState;
  startCall: (toNumber: string, displayName?: string) => Promise<void>;
  acceptIncoming: () => Promise<void>;
  rejectIncoming: () => Promise<void>;
  hangUp: () => Promise<void>;
  toggleMute: () => Promise<void>;
  toggleSpeaker: () => Promise<void>;
  sendDigits: (digits: string) => Promise<void>;
};

const CallContext = createContext<CallContextValue | null>(null);

export function useCall(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall must be used within a CallProvider");
  return ctx;
}

/**
 * Whether a call is ringing, being placed, or live — false outside a
 * CallProvider (customer screens). Media that would touch the audio session
 * keys off this: while it's true, the session belongs to the call.
 */
export function useCallInProgress(): boolean {
  const ctx = useContext(CallContext);
  return ctx !== null && ctx.state.status !== "idle";
}

/**
 * The call reduced to a status strip, for when staff minimize the call screen
 * to look something up mid-call. Tapping it brings the full screen back.
 */
function CallBanner({
  state,
  acceptIncoming,
  rejectIncoming,
  hangUp,
  onExpand,
}: {
  state: CallState;
  acceptIncoming: () => Promise<void>;
  rejectIncoming: () => Promise<void>;
  hangUp: () => Promise<void>;
  onExpand: () => void;
}) {
  useTheme();

  if (state.status === "idle") return null;

  const isIncoming = state.status === "incoming";
  // The caller has gone to voicemail: nothing to answer and nothing to hang
  // up, so the strip is a notice with a way to clear it.
  const isVoicemail = state.status === "voicemail";
  const title =
    state.displayName ?? (state.number ? formatPhoneNumber(state.number) : "Unknown caller");

  return (
    <Pressable
      onPress={onExpand}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        paddingTop: spacing[10],
        paddingBottom: spacing[3],
        paddingHorizontal: spacing[4],
        backgroundColor:
          isIncoming || isVoicemail ? colors.slate[700] : colors.emerald[600],
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        zIndex: 1000,
      }}
      accessibilityRole="button"
      accessibilityLabel="Return to call"
    >
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.white, fontWeight: "600", ...fontSize.sm }}>
          {state.status === "connected" ? "On call" : callProgressLabel(state)}
        </Text>
        <Text style={{ color: colors.emerald[50], ...fontSize.xs }}>{title}</Text>
        {state.error ? (
          <Text style={{ color: colors.emerald[50], ...fontSize.xs }}>{state.error}</Text>
        ) : null}
      </View>

      {/* A minimized call that is still ringing needs answer/decline here —
          hangUp only disconnects an established call, so it would be inert. */}
      {isIncoming ? (
        <View style={{ flexDirection: "row", gap: spacing[2] }}>
          <Pressable
            onPress={() => void rejectIncoming()}
            style={{
              padding: spacing[2],
              borderRadius: borderRadius.full,
              backgroundColor: colors.red[600],
            }}
            accessibilityRole="button"
            accessibilityLabel="Decline call"
          >
            <Ionicons
              name="call"
              size={20}
              color={colors.white}
              style={{ transform: [{ rotate: "135deg" }] }}
            />
          </Pressable>
          <Pressable
            onPress={() => void acceptIncoming()}
            style={{
              padding: spacing[2],
              borderRadius: borderRadius.full,
              backgroundColor: colors.emerald[600],
            }}
            accessibilityRole="button"
            accessibilityLabel="Answer call"
          >
            <Ionicons name="call" size={20} color={colors.white} />
          </Pressable>
        </View>
      ) : isVoicemail ? (
        <Pressable
          onPress={() => void hangUp()}
          style={{
            padding: spacing[2],
            borderRadius: borderRadius.full,
            backgroundColor: colors.slate[600],
          }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
        >
          <Ionicons name="close" size={20} color={colors.white} />
        </Pressable>
      ) : (
        <Pressable
          onPress={() => void hangUp()}
          style={{
            padding: spacing[2],
            borderRadius: borderRadius.full,
            backgroundColor: colors.red[600],
          }}
          accessibilityRole="button"
          accessibilityLabel="Hang up"
        >
          <Ionicons
            name="call"
            size={20}
            color={colors.white}
            style={{ transform: [{ rotate: "135deg" }] }}
          />
        </Pressable>
      )}
    </Pressable>
  );
}

/**
 * Pulls the call details out of a notification, or null if it isn't one.
 *
 * `ringEndsAt` is when the caller stops holding and is sent to voicemail. The
 * server sends it with every ring, which is what makes it trustworthy: the
 * ring repeats every few seconds, so a device woken by a later one is already
 * part-way through the window and must not start counting from now. Only when
 * the server didn't send it — an alert from an older build — is it estimated
 * from the notification's own timestamp, which is at least closer than the
 * moment of the tap.
 */
function incomingCallFromNotification(
  notification: Notifications.Notification
): {
  callId: string;
  number: string;
  displayName: string | null;
  ringEndsAt: number | null;
} | null {
  const data = normalizeNotificationData(notification.request.content.data);
  if (!data || data.type !== "incoming_call") return null;
  if (typeof data.callId !== "string" || typeof data.from !== "string") return null;

  const sent = typeof data.ringEndsAt === "string" ? Date.parse(data.ringEndsAt) : NaN;
  const age = notificationAgeMs(notification);
  const ringEndsAt = Number.isFinite(sent)
    ? sent
    : age === null
      ? null
      : Date.now() - age + RING_WINDOW_MS;

  return {
    callId: data.callId,
    number: data.from,
    displayName: typeof data.customerName === "string" ? data.customerName : null,
    ringEndsAt,
  };
}

/**
 * Drops "Incoming call" notifications from the shade.
 *
 * A ringing call is one notification rather than a stack: the server sends a
 * fresh push every few seconds for as long as the caller holds, but keys them
 * all to the call id so each replaces the last. What is left to do here is
 * clear the survivor once the call is no longer ringing — answered, declined
 * or timed out — which nothing on the server can do, since the push it would
 * need to send is the one it stops sending.
 *
 * `keep` spares the alerts that still mean something: the call being handled
 * right now, or a second caller still waiting in the queue behind it.
 */
async function dismissIncomingCallNotifications(
  keep: (notification: Notifications.Notification) => boolean = () => false
): Promise<void> {
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .filter(
          (n) => normalizeNotificationData(n.request.content.data)?.type === "incoming_call"
        )
        .filter((n) => !keep(n))
        .map((n) => Notifications.dismissNotificationAsync(n.request.identifier))
    );
  } catch {
    // Tray cleanup is cosmetic; not worth surfacing a failure.
  }
}

/**
 * Age of a notification in milliseconds, or null when it can't be determined.
 *
 * `date` is not one unit across platforms: iOS serializes
 * timeIntervalSince1970 (SECONDS), Android getTime() (milliseconds). Comparing
 * the iOS value against Date.now() directly makes every notification look
 * decades old — which silently swallowed every inbound call until this was
 * normalized. Anything below the year-2001-in-milliseconds mark has to be
 * seconds, since as milliseconds it would predate the product by decades.
 */
function notificationAgeMs(notification: Notifications.Notification): number | null {
  const raw: unknown = notification.date;
  const value = raw instanceof Date ? raw.getTime() : typeof raw === "number" ? raw : null;
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  const millis = value < 1e12 ? value * 1000 : value;
  return Date.now() - millis;
}

export function CallProvider({ children }: { children: ReactNode }) {
  const {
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
  } = useCallManager();
  const { staffUser } = useAuth();
  const queryClient = useQueryClient();
  const [permission, setPermission] = useState<RegistrationState>(REGISTRATION_IDLE);
  const [voiceRegistration, setVoiceRegistration] =
    useState<RegistrationState>(REGISTRATION_IDLE);
  const [microphone, setMicrophone] = useState<MicrophoneAccess>("unknown");
  const registration = combineRegistration(microphone, permission, voiceRegistration);

  // The full call screen is the default; minimizing trades it for the banner.
  const [minimized, setMinimized] = useState(false);

  // Every new call opens full-screen, however the last one was left.
  useEffect(() => {
    if (state.status === "incoming" || state.status === "connecting") {
      setMinimized(false);
    }
  }, [state.status]);

  /**
   * Refresh the call log the moment a call finishes, so the row that was "In
   * progress" a second ago reads "Answered" instead of waiting out the list's
   * 15s poll.
   *
   * Twice, because the outcome isn't ours to decide: answeredAt and the final
   * status arrive from Twilio's status callback, which can land just after we
   * hang up. The first refetch usually wins; the delayed one covers the race.
   */
  const wasActiveRef = useRef(false);
  useEffect(() => {
    const active =
      state.status === "connected" ||
      state.status === "reconnecting" ||
      state.status === "connecting" ||
      state.status === "ringing";

    if (active) {
      wasActiveRef.current = true;
      return;
    }
    if (!wasActiveRef.current || state.status !== "idle") return;
    wasActiveRef.current = false;

    void queryClient.invalidateQueries({ queryKey: callsQueryKey });
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: callsQueryKey });
    }, 2_500);
    return () => clearTimeout(timer);
  }, [state.status, queryClient]);

  const minimize = useCallback(() => setMinimized(true), []);
  const expand = useCallback(() => setMinimized(false), []);

  // Twilio invites. Subscribed for the provider's whole life rather than per
  // staff session: on a cold start the invite can fire before the session has
  // been read back from the keychain, and the OS is ringing regardless.
  useEffect(() => onIncomingCallInvite(presentInvite), [presentInvite]);

  // Required for the Twilio SDK to place calls at all on iOS — see
  // initializePushRegistry. Not tied to the staff session: it has to run at
  // launch, before anyone tries to dial or answer.
  //
  // CallKit is configured first, and awaited: that call swaps out the very
  // provider the registry is about to make ready, so the order is not
  // cosmetic. A failure there is logged rather than thrown — it costs the
  // recents opt-out, not the ability to make calls.
  //
  // Then whatever the SDK took in before JS was running. A call answered from
  // the lock screen is adopted first, so that an invite still pending behind
  // it cannot claim the screen.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await configureCallKit().catch((error) => {
        console.warn("[voice] CallKit configuration failed:", error);
      });
      await initializePushRegistry().catch((error) => {
        console.warn("[voice] PushKit registry init failed:", error);
      });
      if (cancelled) return;

      const active = await getActiveCall();
      if (cancelled) return;
      if (active) {
        console.log("[voice] adopting a call answered before launch");
        adoptActiveCall(active);
      }

      try {
        const pending = await getPendingCallInvites();
        if (cancelled) return;
        pending.forEach(presentInvite);
      } catch (error) {
        console.warn("[voice] reading pending call invites failed:", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [adoptActiveCall, presentInvite]);

  /**
   * Register/unregister calls run one at a time, in order. Without that a
   * quick sign-out could unregister before a slower register finished, and
   * the registration would outlive the session.
   */
  const voiceOpsRef = useRef<Promise<void>>(Promise.resolve());
  const queueVoiceOp = useCallback((op: () => Promise<void>) => {
    voiceOpsRef.current = voiceOpsRef.current.then(op).catch(() => {});
  }, []);

  const staffUserId = staffUser ? staffUser.id : null;
  const callIdle = state.status === "idle";
  const callIdleRef = useRef(callIdle);
  callIdleRef.current = callIdle;

  /**
   * Microphone permission, settled before this device is registered to ring.
   *
   * Asked in the foreground, while no call is ringing or live, the first time
   * a staff member is signed in, so the prompt never lands in the middle of
   * answering a customer. Rechecked on every return to the foreground and
   * whenever a call ends (a prompt deferred by a call is shown then).
   */
  useEffect(() => {
    if (staffUserId === null) {
      setMicrophone("unknown");
      return;
    }
    let cancelled = false;

    const check = async () => {
      try {
        let access = microphoneAccessFrom(await getRecordingPermissionsAsync());
        if (
          shouldPromptForMicrophone({
            access,
            appActive: AppState.currentState === "active",
            callIdle: callIdleRef.current,
          })
        ) {
          access = microphoneAccessFrom(await requestRecordingPermissionsAsync());
        }
        if (!cancelled) setMicrophone(access);
      } catch (error) {
        // Unreadable is not "denied": leave the registration as it stands.
        console.warn("[voice] reading microphone permission failed:", error);
        if (!cancelled) setMicrophone("unknown");
      }
    };

    if (callIdle) void check();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active" && callIdleRef.current) void check();
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [staffUserId, callIdle]);

  // The readiness the device ended up with, in its diagnostics.
  useEffect(() => {
    if (staffUserId === null) return;
    recordCallEvent("calling_readiness", {}, { data: { microphone } });
  }, [staffUserId, microphone]);

  /**
   * Keeps this device's Twilio registration where it should be (see
   * desiredRegistration): registered while a staff member is signed in and
   * the microphone is available, unregistered on sign-out or when access is
   * denied or revoked. Unregistering removes only this device's push
   * binding, so the shop's other phones keep ringing, and with none left
   * the caller still reaches voicemail.
   *
   * Register and unregister run one at a time, in order (queueVoiceOp), and
   * each run reads the target as it stands when it starts, not when it was
   * queued: a quick sign-out, or a permission change mid-registration, ends
   * with the device where the latest state says, never where a stale one did.
   *
   * Keyed on the user id rather than the user object: auth re-reads the
   * cached session on every foreground, handing back an equal user in a new
   * object, and that is no reason to register again. A failed attempt is
   * retried on the next foreground.
   */
  const targetRef = useRef<RegistrationTarget | null>(null);
  const appliedRef = useRef<RegistrationTarget | "unknown">("unknown");
  const retryRef = useRef(false);
  const wasSignedInRef = useRef(false);

  const reconcileRegistration = useCallback(() => {
    queueVoiceOp(async () => {
      const target = targetRef.current;
      if (target === null || (target === appliedRef.current && !retryRef.current)) return;
      if (target === "registered") {
        setVoiceRegistration({ status: "registering", error: null });
        try {
          await registerForIncomingCalls();
          appliedRef.current = "registered";
          retryRef.current = false;
          console.log("[voice] registered for incoming calls");
          // A newer target was queued behind this run, and sets its own state.
          if (targetRef.current === "registered") {
            setVoiceRegistration({ status: "registered", error: null });
          }
        } catch (error) {
          retryRef.current = true;
          console.warn("[voice] registering for incoming calls failed:", error);
          if (targetRef.current === "registered") {
            setVoiceRegistration({
              status: "failed",
              error: "This phone couldn't sign up to ring for incoming calls",
            });
          }
        }
      } else {
        try {
          await unregisterForIncomingCalls();
          appliedRef.current = "unregistered";
          retryRef.current = false;
          console.log("[voice] unregistered for incoming calls");
        } catch (error) {
          retryRef.current = true;
          console.warn("[voice] unregistering for incoming calls failed:", error);
        }
      }
    });
  }, [queueVoiceOp]);

  useEffect(() => {
    const signedIn = staffUserId !== null;
    const target = desiredRegistration({
      signedIn,
      wasSignedIn: wasSignedInRef.current,
      microphone,
    });
    if (signedIn) {
      wasSignedInRef.current = true;
    } else if (target === "unregistered") {
      wasSignedInRef.current = false;
    }
    if (target !== "registered") setVoiceRegistration(REGISTRATION_IDLE);
    targetRef.current = target;
    if (target !== null) reconcileRegistration();
  }, [staffUserId, microphone, reconcileRegistration]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active" && retryRef.current) reconcileRegistration();
    });
    return () => sub.remove();
  }, [reconcileRegistration]);

  /**
   * Whether notifications can reach this device.
   *
   * The queue path rings by ordinary push notification, and on Android the
   * native-ring path shows Twilio's call notification, so a device with
   * notifications switched off is not one that rings quietly; it is one that
   * never hears about the call, which is worth saying out loud here rather
   * than leaving to be discovered by a customer going unanswered.
   *
   * Rechecked on foreground because permission can be revoked from Settings
   * while the app sits in the background.
   */
  useEffect(() => {
    if (!staffUser) {
      setPermission(REGISTRATION_IDLE);
      return;
    }

    let cancelled = false;

    const check = async () => {
      setPermission((prev) => ({ status: "registering", error: prev.error }));
      try {
        const { granted } = await Notifications.getPermissionsAsync();
        if (cancelled) return;
        setPermission({
          status: granted ? "registered" : "failed",
          error: granted
            ? null
            : "Notifications are off — this phone will not ring for incoming calls",
        });
      } catch (error) {
        if (cancelled) return;
        setPermission({
          status: "failed",
          error:
            error instanceof Error
              ? error.message
              : "Could not check whether this device can receive calls",
        });
      }
    };

    void check();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") void check();
    });

    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [staffUser]);

  // The queue path: while the shop's server still parks callers in a queue,
  // inbound calls arrive as notifications rather than Twilio invites. Kept
  // alongside the invite path above so this build rings on either server.
  // Wired up here rather than in useNotifications — CallProvider sits inside
  // NotificationProvider and so can't reach back up to it.
  useEffect(() => {
    if (!staffUser) return;

    const present = (notification: Notifications.Notification) => {
      const incoming = incomingCallFromNotification(notification);
      if (!incoming) return;
      // Belt and braces behind the server's collapse key: a staff phone can
      // be newer than the server it talks to, or older, and on the pairing
      // where the pushes are not yet collapsed this is what keeps the shade
      // from filling up. Scoped to this callId either way — a second caller
      // holding in the queue is ringing too, and their alert has to survive.
      void dismissIncomingCallNotifications(
        (n) =>
          n.request.identifier === notification.request.identifier ||
          incomingCallFromNotification(n)?.callId !== incoming.callId
      );
      presentIncomingCall(incoming);
    };

    // Live events need no freshness check — they are happening right now.
    // Arrived while the app is open: ring immediately rather than show a
    // banner the user then has to tap.
    const received = Notifications.addNotificationReceivedListener(present);
    // Tapped from the background or lock screen.
    const responded = Notifications.addNotificationResponseReceivedListener((response) =>
      present(response.notification)
    );

    // Cold start replays the tap that launched the app — and keeps replaying it
    // on every later launch until something clears it, so this is the one path
    // that must not ring for a call that is long over. An unreadable age fails
    // open: a spurious ring is cheaper than a missed customer.
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (!response) return;
      const age = notificationAgeMs(response.notification);
      if (age !== null && age > CALL_NOTIFICATION_TTL_MS) return;
      present(response.notification);
    });

    return () => {
      received.remove();
      responded.remove();
    };
  }, [staffUser, presentIncomingCall]);

  // Clear a call's notifications once it is no longer ringing, so neither a
  // handled call nor a missed one leaves the ring's stack of alerts in the
  // notification shade.
  //
  // Keyed off *leaving* "incoming" rather than off the status that follows
  // it: a call that is declined or rings out returns to "idle", which is also
  // the status at launch, and sweeping on "idle" itself would clear a call
  // that is ringing right now but has not been presented yet.
  const ringingCallIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.status === "incoming") {
      ringingCallIdRef.current = state.pendingCallId;
      return;
    }
    const callId = ringingCallIdRef.current;
    if (!callId) return;
    ringingCallIdRef.current = null;
    void dismissIncomingCallNotifications(
      (n) => incomingCallFromNotification(n)?.callId !== callId
    );
  }, [state.status, state.pendingCallId]);

  // A call that rang while the app was asleep never reached "incoming" here —
  // the received listener only fires while the app is awake — so nothing
  // above would ever clear its alerts. Sweep anything older than the ring
  // window on the way back in: at that age the caller has already been sent
  // to voicemail. An unreadable age is left alone rather than risk clearing a
  // call that is ringing at this moment.
  useEffect(() => {
    const sweepStale = () =>
      void dismissIncomingCallNotifications((n) => {
        const age = notificationAgeMs(n);
        return age === null || age <= CALL_NOTIFICATION_TTL_MS;
      });

    sweepStale();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") sweepStale();
    });
    return () => sub.remove();
  }, []);

  // Call traces upload in batches: on sign-in, and each time the app comes
  // back to the foreground — which is when calls answered from the lock
  // screen, and the native events that went with them, are first visible.
  useEffect(() => {
    if (staffUserId === null) return;
    void flushCallDiagnostics();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") void flushCallDiagnostics();
      // Leaving the foreground is the last reliable moment before iOS may
      // suspend or kill the app: write unfinished traces to disk.
      else if (next === "background") void persistCallDiagnostics();
    });
    return () => sub.remove();
  }, [staffUserId]);

  const value: CallContextValue = {
    state,
    registration,
    startCall,
    acceptIncoming,
    rejectIncoming,
    hangUp,
    toggleMute,
    toggleSpeaker,
    sendDigits,
  };

  return (
    <CallContext.Provider value={value}>
      {children}
      {minimized ? (
        <CallBanner
          state={state}
          acceptIncoming={acceptIncoming}
          rejectIncoming={rejectIncoming}
          hangUp={hangUp}
          onExpand={expand}
        />
      ) : (
        <CallScreen
          state={state}
          acceptIncoming={acceptIncoming}
          rejectIncoming={rejectIncoming}
          hangUp={hangUp}
          toggleMute={toggleMute}
          toggleSpeaker={toggleSpeaker}
          sendDigits={sendDigits}
          onMinimize={minimize}
        />
      )}
    </CallContext.Provider>
  );
}
