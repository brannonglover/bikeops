import { NativeModules, Platform } from "react-native";
import { setIsAudioActiveAsync } from "expo-audio";
import { AudioDevice, Call, CallInvite, CallKit, Voice } from "@twilio/voice-react-native-sdk";
import { getVoiceAccessToken } from "@/lib/api";

let voiceDevice: Voice | null = null;

function getVoiceDevice(): Voice {
  if (!voiceDevice) {
    voiceDevice = new Voice();
  }
  return voiceDevice;
}

function currentPlatform(): "ios" | "android" {
  return Platform.OS === "ios" ? "ios" : "android";
}

/**
 * Stands up the SDK's PushKit registry at launch.
 *
 * Needed for dialing and ringing alike. The SDK's iOS CallKit path cannot
 * start any call without it, so dropping this breaks placing a call and
 * answering a queued one. It is also what hands the SDK the VoIP device token
 * that registerForIncomingCalls passes on to Twilio, so it has to run before
 * that as well as before any dial. By itself it brings no inbound call in:
 * Twilio pushes only to a device that has registered.
 */
export async function initializePushRegistry(): Promise<void> {
  if (Platform.OS !== "ios") return;
  await getVoiceDevice().initializePushRegistry();
}

/**
 * Keeps the shop's calls out of the system phone app.
 *
 * CXProviderConfiguration.includesCallsInRecents defaults to YES, so every
 * call the SDK touches was being written into Apple's Phone recents —
 * answering an inbound caller included, because answering is an outbound leg
 * dialed into the queue they are holding in. The shop's history belongs in
 * this app's own Calls list, which is built from the server's Call rows and
 * knows which customer a number belongs to; the system copy is a second,
 * dumber log of the same calls on what is often a shared phone.
 *
 * Replaces the CXProvider outright rather than amending it, so this must run
 * at launch — before initializePushRegistry readies the SDK to place a call,
 * and well before one exists to be orphaned by swapping the provider under it.
 */
export async function configureCallKit(): Promise<void> {
  if (Platform.OS !== "ios") return;
  await getVoiceDevice().setCallKitConfiguration({
    callKitIncludesCallsInRecents: false,
    // Restated because this call replaces the whole configuration, defaults
    // included: one group holding one call, which is the invariant
    // releaseStrayCalls exists to keep from wedging every later dial.
    callKitMaximumCallGroups: 1,
    callKitMaximumCallsPerCallGroup: 1,
    // A partial configuration: the native side reads each key independently
    // and falls back to its own default for anything absent, but the SDK
    // types the argument as the complete set. Naming the two image/sound
    // fields just to satisfy that would hand CallKit an empty filename.
  } as CallKit.ConfigurationOptions);
}

/** What releaseAudioSession did, for the call's diagnostics trace. */
export type AudioReleaseOutcome =
  | "released"
  /** CallKit has claimed or holds the session (native check); left alone. */
  | "skipped_call_owns_session"
  /** Android: a call exists, so the session may be the call's; left alone. */
  | "skipped_call_active"
  /** Couldn't tell whether a call owns the session, so nothing was touched. */
  | "skipped_unknown"
  /** iOS binary without the native check (an older build running newer JS). */
  | "unavailable"
  | "failed";

type NativeReleaseResult = { outcome?: string; reason?: string | null };

/**
 * Hands the app's own audio back before CallKit needs the session.
 *
 * Something in the app that played or recorded sound — the greeting recorder,
 * a voicemail — can leave the process-wide AVAudioSession active. CallKit has
 * to activate that session itself to start or answer a call, and Twilio only
 * turns call audio on when it does (provider:didActivateAudioSession:), so a
 * session the app is still holding can delay that activation or swallow it.
 * Deactivating first leaves it free.
 *
 * On iOS the decision is native, not JS: JS call state can lag (an answer
 * from the lock screen happens while JS is asleep), and a check here followed
 * by a deactivation in a second bridge call would leave a gap between them.
 * The patched SDK's bikeops_releaseAppAudioSession checks CallKit's claim on
 * the session and deactivates in one main-queue block — the queue CallKit's
 * answer, start and activation callbacks arrive on — so it can never
 * deactivate a session CallKit is acquiring or owns. A call that is only
 * ringing has no claim yet, which is what makes releasing during the ring
 * safe.
 *
 * If the native method is missing, nothing is released: no manual fallback.
 */
export async function releaseAudioSession(): Promise<AudioReleaseOutcome> {
  if (Platform.OS === "ios") {
    const native = NativeModules.TwilioVoiceReactNative as
      | { bikeops_releaseAppAudioSession?: () => Promise<NativeReleaseResult> }
      | undefined;
    if (typeof native?.bikeops_releaseAppAudioSession !== "function") return "unavailable";
    try {
      const result = await native.bikeops_releaseAppAudioSession();
      switch (result?.outcome) {
        case "released":
        case "skipped_call_owns_session":
        case "failed":
          return result.outcome;
        default:
          return "skipped_unknown";
      }
    } catch {
      return "failed";
    }
  }

  // Android has no CallKit session to protect; audio focus is per request.
  // Still leave things alone while the SDK has any call.
  try {
    const calls = await getVoiceDevice().getCalls();
    if (calls.size > 0) return "skipped_call_active";
  } catch {
    return "skipped_unknown";
  }
  try {
    await setIsAudioActiveAsync(false);
    return "released";
  } catch {
    return "failed";
  }
}

/**
 * Places an outbound call to a phone number via the shop's Twilio number.
 * The custom `To` param is read by the /outgoing TwiML webhook to dial the
 * PSTN leg — see bikeopsco's src/lib/voice.ts for the server-side half.
 */
export async function placeOutboundCall(
  toNumber: string,
  displayName?: string
): Promise<Call> {
  const { token } = await getVoiceAccessToken(currentPlatform());
  await releaseAudioSession();
  const voice = getVoiceDevice();
  return voice.connect(token, {
    params: { To: toNumber },
    contactHandle: displayName,
  });
}

/**
 * The audio routes Twilio reports for the active call. Earpiece and speaker
 * always exist; bluetooth appears only while a headset is paired.
 */
export async function listAudioDevices(): Promise<{
  devices: AudioDevice[];
  selected: AudioDevice | null;
}> {
  const { audioDevices, selectedDevice } = await getVoiceDevice().getAudioDevices();
  return { devices: audioDevices, selected: selectedDevice ?? null };
}

/**
 * Routes call audio to the speaker or back to the earpiece. Resolves false
 * when the requested route isn't available (no bluetooth headset, say), so
 * callers can leave the toggle where it was instead of lying about the route.
 */
export async function selectAudioDevice(type: AudioDevice.Type): Promise<boolean> {
  const { devices } = await listAudioDevices();
  const match = devices.find((device) => device.type === type);
  if (!match) return false;
  await match.select();
  return true;
}

/** Subscribes to route changes (headset plugged in, etc.). Returns unsubscribe. */
export function onAudioDevicesUpdated(
  listener: (devices: AudioDevice[], selected?: AudioDevice) => void
): () => void {
  const voice = getVoiceDevice();
  voice.on(Voice.Event.AudioDevicesUpdated, listener);
  return () => {
    voice.removeListener(Voice.Event.AudioDevicesUpdated, listener);
  };
}

/**
 * Answers an inbound call announced by a push notification.
 *
 * This is the queue path, used while the shop's server still parks inbound
 * callers in a queue and rings staff with an ordinary notification rather than
 * a Twilio invite (voiceNativeRingEnabled off). There is no invite to accept,
 * so answering means placing an outbound leg that dials into that queue, which
 * /outgoing recognises by Mode=answer. Invites are accepted in
 * useCallManager's acceptIncoming instead.
 */
export async function answerQueuedCall(
  callId: string,
  displayName?: string
): Promise<Call> {
  const { token } = await getVoiceAccessToken(currentPlatform());
  await releaseAudioSession();
  return getVoiceDevice().connect(token, {
    params: { Mode: "answer", CallId: callId },
    contactHandle: displayName,
  });
}

/**
 * Disconnects any call the SDK still knows about.
 *
 * CallKit is configured by the SDK with maximumCallGroups = 1 and
 * maximumCallsPerCallGroup = 1, so a single call left half-open blocks every
 * later one: CXStartCallAction is refused, and the SDK's connect() then
 * neither resolves nor rejects (it only logs), wedging the UI on "Calling…"
 * with no Call object to hang up. Sweeping before dialing and after a failure
 * is what keeps one bad attempt from poisoning all the rest.
 */
export async function releaseStrayCalls(keep?: (call: Call) => boolean): Promise<void> {
  try {
    const calls = await getVoiceDevice().getCalls();
    // `keep` is asked per call, after the list arrives, so a call that became
    // current while the list was being fetched is still spared.
    await Promise.all(
      Array.from(calls.values())
        .filter((call) => !keep?.(call))
        .map((call) =>
          call.disconnect().catch(() => {
            // Already gone — nothing to release.
          })
        )
    );
  } catch {
    // Best-effort cleanup; never block placing or ending a call.
  }
}

/** The SDK did not hand back a call in time. Distinct so callers can clean up after it. */
export class ConnectTimeoutError extends Error {
  constructor() {
    super("The call couldn't be connected. Please try again.");
    this.name = "ConnectTimeoutError";
  }
}

/**
 * Rejects if the SDK doesn't settle in time. connect() can hang indefinitely
 * when CallKit refuses the call, and an unbounded await there is what left the
 * call screen stuck with a dead End button.
 */
export function withConnectTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConnectTimeoutError()), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}


/**
 * The access token the last successful registration used: a fallback for
 * unregistering when a fresh token can't be fetched. Tokens last an hour (the
 * server's ttl), so it is no substitute for unregistering before sign-out
 * (unregisterBeforeSignOut), which is what normally does it.
 */
let registeredToken: string | null = null;

/** Unregistered by sign-out itself; nothing left for CallProvider to undo. */
let unregisteredForSignOut = false;

/** How long sign-out waits for the unregister before going ahead anyway. */
const SIGN_OUT_UNREGISTER_TIMEOUT_MS = 8_000;

/**
 * Registers this device to receive inbound calls as Twilio Client invites.
 *
 * Called by CallProvider once a staff member is signed in. Registering hands
 * inbound calls to the operating system: Twilio delivers the invite as a VoIP
 * push (FCM on Android), and iOS *requires* every VoIP push to be reported to
 * CallKit, so the ring and the answer happen on the system's incoming-call
 * screen. The app's own CallScreen takes over once the call is answered.
 *
 * Harmless while the shop's server still rings staff the old way: Twilio
 * only pushes when the server dials this device's Client identity, which it
 * does only with voiceNativeRingEnabled on. Until then the ordinary
 * "incoming_call" notification and answerQueuedCall keep doing the ringing.
 *
 * Requires a push credential configured on the Twilio side, which the access
 * token carries. Without one the registration still succeeds and no push is
 * ever sent, so a silent device is the expected symptom of a missing
 * TWILIO_IOS_PUSH_CREDENTIAL_SID / TWILIO_ANDROID_PUSH_CREDENTIAL_SID.
 */
export async function registerForIncomingCalls(): Promise<void> {
  const { token } = await getVoiceAccessToken(currentPlatform());
  await getVoiceDevice().register(token);
  registeredToken = token;
  unregisteredForSignOut = false;
}

/**
 * Stops inbound calls reaching this device. Called on sign-out so a phone that
 * has been handed on does not keep ringing for the shop.
 *
 * Prefers a fresh token and falls back to the one registration used, since
 * sign-out has usually ended the session a fresh one would come from.
 */
export async function unregisterForIncomingCalls(): Promise<void> {
  let token: string | null = null;
  try {
    ({ token } = await getVoiceAccessToken(currentPlatform()));
  } catch (error) {
    // Signed out, and sign-out already unregistered: done.
    if (unregisteredForSignOut) return;
    token = registeredToken;
    if (!token) throw error;
  }
  await getVoiceDevice().unregister(token);
  registeredToken = null;
}

/**
 * Unregisters this device while the staff session still exists, so a fresh
 * token can be fetched. Called at the start of sign-out. Without it the
 * unregister ran after the session was gone, fell back to the token from the
 * last registration, and failed once that was over an hour old (the usual
 * case at the end of a day): the signed-out phone kept ringing for the shop.
 *
 * Best effort and bounded: sign-out goes ahead if this fails or is slow, and
 * CallProvider's own unregister after sign-out remains the fallback.
 */
export async function unregisterBeforeSignOut(): Promise<void> {
  try {
    await Promise.race([
      unregisterForIncomingCalls().then(() => {
        unregisteredForSignOut = true;
      }),
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("timed out")), SIGN_OUT_UNREGISTER_TIMEOUT_MS)
      ),
    ]);
    console.log("[voice] unregistered for incoming calls before sign-out");
  } catch (error) {
    console.warn("[voice] unregistering before sign-out failed:", error);
  }
}

/** Details the server attached to an invite via the `To` query string. */
export type IncomingInvite = {
  invite: CallInvite;
  callId: string | null;
  displayName: string | null;
  from: string;
};

function describeInvite(invite: CallInvite): IncomingInvite {
  // Set by fanOutStaffLegs on the server. `callId` is what ties the ringing
  // invite back to the Call row, which is how the rest of the app finds the
  // customer, the conversation and the history for this caller.
  const params = invite.getCustomParameters();
  const callId = typeof params.callId === "string" ? params.callId : null;
  const name = typeof params.name === "string" ? params.name.trim() : "";
  return {
    invite,
    callId,
    displayName: name.length > 0 ? name : null,
    from: invite.getFrom(),
  };
}

/**
 * Subscribes to inbound call invites. Returns an unsubscribe function.
 *
 * The OS is already ringing by the time this fires — the SDK reports the call
 * natively before JS is necessarily awake — so this is about mirroring that
 * into the app's own state, not about starting the ring.
 */
export function onIncomingCallInvite(
  listener: (incoming: IncomingInvite) => void
): () => void {
  const voice = getVoiceDevice();
  const handler = (invite: CallInvite) => listener(describeInvite(invite));
  voice.on(Voice.Event.CallInvite, handler);
  return () => {
    voice.removeListener(Voice.Event.CallInvite, handler);
  };
}

/**
 * Invites already pending when JS starts.
 *
 * A call that arrives while the app is terminated is reported to CallKit by the
 * native layer and may be answered there before a line of JS has run, so the
 * event above is missed entirely. This is how that call is picked up on boot.
 */
export async function getPendingCallInvites(): Promise<IncomingInvite[]> {
  const invites = await getVoiceDevice().getCallInvites();
  return Array.from(invites.values()).map(describeInvite);
}

/** The Call the SDK is already running, if JS started after one was answered. */
export async function getActiveCall(): Promise<Call | null> {
  try {
    const calls = await getVoiceDevice().getCalls();
    return Array.from(calls.values())[0] ?? null;
  } catch {
    return null;
  }
}
