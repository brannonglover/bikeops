# BikeOps calling: architecture audit

_December 3, 2026. Scope: inbound and outbound calling on iOS (Android noted where it differs), from Twilio webhooks through to the React Native UI. Revised the same day with the decisions in §1a; Phase 0 is implemented (uncommitted, not yet run on a device) and recorded in §6._

## What this audit is based on

- Every Twilio voice webhook in `apps/web`, the TwiML builders, and the ring and leg helpers.
- The mobile call layer: [voice.ts](../src/lib/voice.ts), [useCallManager.ts](../src/hooks/useCallManager.ts), [CallContext.tsx](../src/lib/CallContext.tsx), [CallScreen.tsx](../src/components/calls/CallScreen.tsx), and the SDK patch in `patches/`.
- The native iOS source of `@twilio/voice-react-native-sdk` 1.7.0 (the version locked here) and 1.8.1 (the latest).
- The native iOS source of `expo-audio` 1.1.1 and `expo-video` 3.0.16, the two other libraries in the app that touch the audio session.

What it is **not** based on: device logs, Twilio Voice Insights for a failed call, or production data. The Vercel log search timed out, and there are no database or Twilio credentials in this checkout. Each finding says whether it is **confirmed in code**, **likely**, or **needs a device check**.

---

## 1. Summary

The audio problem has no single cause. Four things stack:

1. **Several components fight over the iPhone's audio session.** Twilio's audio only turns on when CallKit says it has activated the session. Two other libraries in the app also change or activate that session on their own: expo-audio reactivates it after every interruption, and expo-video switches it to playback-only. Either can delay or block CallKit's activation. *(Confirmed in code; how often it happens needs a device check.)*
2. **"Connected" in the app does not mean "audio is flowing".** The app shows connected when Twilio's signalling finishes. Whether the audio device is on is never reported to JavaScript, so a silent call and a working one look the same. *(Confirmed in code.)*
3. **The queue answer path puts two webhooks and a queue bridge between tapping Answer and hearing the caller, and shows "connected" before the bridge happens.** If the shop is still on the queue path, this alone explains "takes a while for any audio". *(Confirmed in code. Which path the shop uses is not confirmed; see F1.)*
4. **Ringing on a closed app depends on the JavaScript runtime starting**, and the SDK tells iOS a VoIP push is handled before it reports the call. If iOS treats that as unreported, it can stop delivering calls for a while. *(Confirmed in code; the iOS penalty needs a device check.)*

The target architecture you described (a native call engine that owns PushKit, CallKit, the audio session and Twilio, driving a custom React Native UI through events) addresses all four. It is a sound direction. Phase 0 below gets most of the reliability gain in days, before the rewrite.

---

## 1a. Decisions (December 3, 2026)

The direction in §5 is approved, with these decisions. They take precedence over anything older in this document.

1. **Root cause before redesign.** Phase 0 measures before anything is replaced. Each call gets a trace that ties together our internal call ID, the Twilio parent and child CallSids, and the CallKit UUID. It records: answer requested, invitation accepted, CallKit action fulfilled, audio session activated, audio device enabled, SDK connected, media statistics, and call termination. Inbound and outbound are both measured.
2. **One owner of the audio session during calls.** No component other than the call path may activate, deactivate or reconfigure `AVAudioSession` while CallKit owns it. That covers expo-audio (interruption handler), expo-video (category changes), voicemail playback and greeting recording, during ringing, dialing and active calls. `releaseAudioSession` must never deactivate a session CallKit activated. Duplicate call handles, duplicate listeners and unresolved answer promises are fixed. **Connection timeouts stay bounded**, end with an explicit reason and clean up after themselves. There is no indefinite "connecting" state.
3. **Direct ringing becomes the default if testing confirms it**, starting with Basement Bike Mechanic (`bbm`) only. The queue path stays as the rollback until multi-device ringing, answered-elsewhere, caller cancellation, voicemail, AI handoff and call history are verified on direct ring. No conference routing now.
4. **Native iOS engine (Phase 2).** A custom Swift Expo module using the Twilio iOS SDK directly. It owns PushKit (registered at app startup), a single persistent `CXProvider`, the Twilio SDK, the call lifecycle and per-call completion handlers, audio session coordination, token caching and refresh, connection recovery, structured diagnostics, and snapshots plus ordered events to React Native. Critical lifecycle work must not depend on JavaScript. Each build has exactly one owner of PushKit, CallKit and Twilio.
5. **Call lifecycle and audio health are separate state.** Lifecycle: Idle, Ringing, Answering, Dialing, Remote ringing, Connecting, Connected, Reconnecting, Ending, Ended, Failed. Audio health: Inactive, Activating, Ready, Verified, Degraded, Failed. The UI derives from both: a call that is Connected with audio not yet Ready shows "Connecting audio…". Media statistics verify flow and detect one-way audio without treating a silent caller as a failure. A subtle local connection tone (played locally, not transmitted, and not touching the session) is to be evaluated.
6. **Custom branded foreground UI** (Phase 3): incoming screen with customer and repair context; Answering and Connecting-audio states; duration; mute, speaker, Bluetooth and keypad; reconnecting and audio-failure feedback; a persistent minimized banner; correct recovery on resume. CallKit stays for background and lock screen. There must never be two presentations of one call or two competing answer actions.
7. **Physical iPhone testing** gates each phase; the matrix is in §6a.

---

## 2. How calls flow today

### 2.1 Inbound: two different architectures, chosen per shop

[incoming/route.ts:111](../../web/src/app/api/webhooks/twilio/voice/incoming/route.ts:111) branches on `AppSettings.voiceNativeRingEnabled`:

**A. Direct ring** (`voiceNativeRingEnabled = true`)

1. Twilio → `/incoming` → creates the `Call` row → returns `<Dial answerOnBridge timeout=30><Client>…` with one `<Client>` for each user in the shop, up to 10 ([voice-twiml.ts:104](../../web/src/lib/voice-twiml.ts:104)).
2. Twilio sends a VoIP push to every registered device for each identity.
3. iOS: `PKPushRegistry` delegate → `TwilioVoiceSDK handleNotification` → `callInviteReceived` → `CXProvider reportNewIncomingCall` → system ring UI. This is native code, but the registry only exists once JavaScript has called `initializePushRegistry` (see F3).
4. JS gets `Voice.Event.CallInvite` → `presentInvite` mirrors it into app state.
5. Answer, from the system UI or the in-app button → `CXAnswerCallAction` → SDK `performAnswerCallAction` (disables Twilio audio and configures the session category) → `[callInvite acceptWithOptions]` → `[action fulfill]` straight away → CallKit activates the session → `didActivateAudioSession` → Twilio audio enabled.
6. Twilio bridges the first device to answer and cancels the rest. `/status` stamps `answeredAt` from the staff leg. `/dial-result` closes the row or sends the caller to voicemail.

**B. Queue** (`voiceNativeRingEnabled = false`, the default)

1. `/incoming` → `ringStaffForHeldCaller` (an ordinary Expo push) → `<Enqueue waitUrl=/wait action=/dequeued>`.
2. `/wait` is requested again roughly every 6 s. It re-sends the push and plays ringback, and sends `<Leave/>` after 25 s.
3. The device shows its own ring UI from the notification (no CallKit while ringing).
4. Answer → `answerQueuedCall` → fetch a token from our API → `Voice.connect({Mode:"answer"})` → **`CXStartCallAction`, so CallKit treats it as an outgoing call** → Twilio → `/outgoing` (2–3 DB queries) → `<Dial timeout=10><Queue url=/answered>` → Twilio fetches `/answered` on the caller's leg → bridge.

### 2.2 Outbound

`placeOutboundCall` → token fetch → `releaseAudioSession` → `Voice.connect({To})` → `CXStartCallAction` → `/outgoing` → `<Dial answerOnBridge><Number>`. The SDK plays `ringtone.wav` from its own `AVAudioPlayer` during `callDidStartRinging`.

### 2.3 AI assistant handoff

`/ai-handoff` rings staff using the same two branches as `/incoming`. An unanswered caller goes back to the assistant instead of voicemail.

---

## 3. Findings

Severity: **High** breaks calls, **Medium** degrades them or hides failures, **Low** is cleanup.

### F1. It is not known which inbound path the shop is on (High; decides everything else)

The two paths fail in different ways. The direct ring uses CallKit to ring. The queue path rings by notification and answers through an *outgoing* CallKit call. Your description ("rings, I accept, then audio is slow or never comes") fits both. **First step: read `voiceNativeRingEnabled` for the shop.**

### F2. The queue answer path is long, and reports "connected" before the bridge (High if the shop uses it)

What sits between tapping Answer and hearing the caller, all in sequence:

| Step | Where |
|---|---|
| HTTPS fetch of a voice token from our API | [voice.ts:157](../src/lib/voice.ts:157) |
| CallKit `CXStartCallAction` transaction | SDK `makeCallWithAccessToken` |
| Twilio signalling and TwiML App request | — |
| `/outgoing` serverless function (can cold-start), 2–3 Prisma queries | [outgoing/route.ts:59](../../web/src/app/api/webhooks/twilio/voice/outgoing/route.ts:59) |
| `<Dial><Queue url>`: Twilio fetches `/answered` (another function, another DB write) **before** bridging | [voice-twiml.ts:277](../../web/src/lib/voice-twiml.ts:277) |
| Bridge | — |

The dequeue `<Dial>` has no `answerOnBridge`. Twilio answers the device's leg as soon as `/outgoing`'s TwiML starts running, so the SDK fires `Connected` and the app shows the call as connected and starts the timer, while the two webhooks and the bridge are still in progress. That is exactly the "can't tell if it connected" symptom.

Ways this path fails outright: the queue emptying between `/wait`'s `<Leave/>` and the bridge, which leaves a 10 s `<Dial>` timeout of dead air; `/outgoing` deciding the caller is out of time and playing "That caller has gone to voicemail"; and a cold start on either webhook pushing the bridge past the window.

### F3. Ringing a closed app depends on the JavaScript runtime (High)

`PKPushRegistry` is only created when JavaScript calls `initializePushRegistry` ([CallContext.tsx:402](../src/lib/CallContext.tsx:402)), and only after `configureCallKit` has been awaited ([CallContext.tsx:399](../src/lib/CallContext.tsx:399)). SDK 1.7.0 and 1.8.1 have no launch-time registration, and the TwilioVoice notification observer belongs to the RN module instance, which does not exist until JS touches it.

When iOS has closed the app, a VoIP push launches it in the background, and nothing handles the push until React Native has loaded the bundle and mounted `CallProvider`. That eats into the caller's 30 s ring, and it makes call delivery depend on JS starting up healthily in the background. *(Confirmed in code.)*

**Answering itself does not need JS.** `performAnswerCallAction`, the accept, and audio enabling are all native. This is why a call answered from the lock screen can connect while the app's own state is empty until `getActiveCall()` picks it up.

### F4. The PushKit completion handler is called before the call is reported (Medium–High; needs a device check)

`TwilioVoicePushRegistry.m` posts an `NSNotification` and calls `completion()` straight away. The CallKit report happens later, in `callInviteReceived`, which TwilioVoice calls on the main queue (`delegateQueue:nil`). Apple requires every VoIP push to be reported to CallKit. If iOS decides one wasn't, it kills the app, and after repeated misses it **stops delivering VoIP pushes to the app** for a while. That matches "the customer had to call a couple of times". It is unchanged in 1.8.1.

To check: look in Console.app on a staff phone for `Killing app because it never posted an incoming call to the system after receiving a PushKit VoIP push`.

### F5. Several components compete for `AVAudioSession` (High)

| Owner | What it does to the shared session | When |
|---|---|---|
| Twilio `TVODefaultAudioDevice` + CallKit | Sets PlayAndRecord/VoiceChat in `block()` during the answer or start action; audio enabled only in `didActivateAudioSession` | Every call |
| **expo-audio** `AudioModule` | **Calls `setActive(true)` on every interruption-ended notification, whether or not it has any players** | From the moment the module loads, which `import … from "expo-audio"` in [voice.ts](../src/lib/voice.ts) guarantees at launch |
| expo-audio `setIsAudioActiveAsync(false)` | Deactivates the session, notifying others | `releaseAudioSession` before dialing, and now on ring |
| expo-audio `setAudioModeAsync` | Switches the category to playAndRecord or playback | Greeting recorder ([VoicemailGreetingRecorder.tsx:91](../src/components/calls/VoicemailGreetingRecorder.tsx:91)) |
| **expo-video** `VideoManager` | **Sets the category to `.playback`/`.moviePlayback` (no microphone)** when a player's mixing mode changes, when playback starts or stops, or when it is muted | Voicemail player, chat `VideoViewer` |
| Twilio SDK ringback | `AVAudioPlayer` on the shared session | Outbound ringing |

CallKit expects to be the only thing that activates the session during a call. Apple's guidance is that the app should configure it but never activate it. expo-audio's interruption handler breaks that rule automatically: CallKit activations and deactivations themselves raise interruptions, so the app can end up activating its own session around CallKit's. The likely result is that `didActivateAudioSession` arrives late or not at all, and Twilio's audio never turns on. *(Handler confirmed in code; the effect needs a device check.)*

expo-video's category change mid-call takes away the microphone. The partial fix (uncommitted, see §6 Phase 0) removes the voicemail player during calls. `VideoViewer` in chat is still unguarded.

### F6. Twilio's audio device lifecycle is correct, but has no fallback and no visibility (Medium)

Checked against the SDK 1.7.0 source (`TwilioVoiceReactNative+CallKit.m`):

| Callback | What it does to the audio device | Correct? |
|---|---|---|
| `performAnswerCallAction` | `enabled = NO`, `block()` (configures the session), accept, `fulfill` | Yes (matches Twilio's quickstart) |
| `performStartCallAction` | `enabled = NO`, `block()`, connect, `fulfill` | Yes |
| `didActivateAudioSession` | `enabled = YES` | Yes, and it is the **only** place audio turns on |
| `didDeactivateAudioSession` | `enabled = NO` | Yes |
| `providerDidReset` | `enabled = NO` | Yes, but it doesn't end or clean up calls |

The lifecycle is right. It is fragile because everything depends on one CallKit callback that F5 can interfere with. Nothing tells JavaScript whether it fired, and nothing notices if it never comes.

### F7. Race conditions in the JavaScript answer path (Medium)

Confirmed in code:

- **Two handles for one call.** `performAnswerVoiceCallWithUUID` sends `CallInvite.Event.Accepted` straight away. `invite.accept()` only resolves after `callDidConnect` (the native resolver runs through `callKitCompletionCallback`). The `Accepted` handler in `presentInvite` ([useCallManager.ts:334](../src/hooks/useCallManager.ts:334)) attaches listeners to one `Call` object, and then `acceptIncoming` ([useCallManager.ts:415](../src/hooks/useCallManager.ts:415)) attaches them again to a second one. Every event is handled twice, and `callRef` ends up pointing at whichever arrived last.
- **A slow but working call gets hung up.** `CONNECT_SILENCE_TIMEOUT_MS` (20 s, [useCallManager.ts:110](../src/hooks/useCallManager.ts:110)) disconnects any call still "connecting". On a slow network or a cold-start webhook (F2), that kills a call that would have connected.
- **One completion slot shared by every call.** `callKitCompletionCallback` is a single property. An outbound connect and an answer that overlap overwrite each other's resolver.
- **A failed answer never settles.** If the invite is gone (cancelled the moment it was answered), `acceptWithOptions` returns nil and `accept()` never resolves. Twilio has documented this in 1.8.x (VBLOCKS-7039) but not fixed it. Twilio issue #704 is the related crash.
- **The CallKit provider is replaced at runtime.** `configureCallKit` swaps `CXProvider` ([voice.ts:49](../src/lib/voice.ts:49)). It is only safe because it runs before the push registry exists. The old provider is dropped rather than invalidated, and any change in launch order (or a remount of `CallProvider`) would orphan a live call.

### F8. "Connected" is not "audio connected" (Medium; the core UX problem)

`CallScreen` treats `connected` and `reconnecting` as being on the call ([CallScreen.tsx:76](../src/components/calls/CallScreen.tsx:76)), and the timer starts on `Call.Event.Connected`. No state covers "media is connected but the audio device isn't on yet", and nothing checks that audio packets are arriving. Users have no way to tell a silent call from one where the customer simply hasn't spoken.

### F9. SDK version and compatibility (Medium)

- Locked at **1.7.0** (native iOS SDK 6.13.3). The latest is **1.8.1**. The 2.0 previews are no longer maintained.
- 1.8.0 fixes `Voice.connect` never settling when CallKit refuses the call. `withConnectTimeout` and `releaseStrayCalls` in the app work around exactly that. 1.8.0 also fixes a speaker override that never cleared. 1.8.1 is Android only.
- **1.8.x does not change** anything about PushKit timing, the completion handler, or audio activation, so upgrading does not fix F3–F6.
- The local patch for #722 (cancel with no matching invite) has to be re-applied against 1.8.x.
- Twilio's GitHub issues have no open report matching our audio symptom.

### F10. Startup recovery loses context (Low–Medium)

`adoptActiveCall` ([useCallManager.ts:380](../src/hooks/useCallManager.ts:380)) recovers a call answered before JS started, but it loses `callId`, the display name and the real connect time (the timer restarts from zero), and it guesses the direction is inbound. Nothing records a ring that came and went while JS wasn't running.

### F11. Server-side issues (Low)

- The direct ring includes every `User` in the shop, cut to 10 in database order ([voice-twiml.ts:122](../../web/src/lib/voice-twiml.ts:122)). In a shop with more than 10 users, some phones are silently never rung.
- Each `<Client>` asks for three status callbacks, so up to 30 webhook invocations per inbound call. That isn't on the audio path, but it adds load and cold starts.
- `CallLeg`, `/staff-answer` and `/staff-leg` are dead (Design B), but they are still deployed and still referenced from `/dequeued`.
- The comment in `mintVoiceAccessToken` ([voice.ts:144](../../web/src/lib/voice.ts:144)) says nothing registers for push, which is no longer true.

### F12. No diagnostics to work from (Medium)

Native logs go to `NSLog`, JS logs go to `console.*`, and the server logs untagged lines. Nothing connects Twilio `CallSid`, our `Call.id` and the CallKit UUID. There are no device timestamps for answer → fulfill → audio activation → connected. That is why this audit can't say which cause dominates.

---

## 4. Routing options

| | Queue (current default) | Direct `<Dial><Client>` (exists, per shop) | Conference |
|---|---|---|---|
| Steps from Answer to audio | Token fetch + CallKit start + 2 webhooks + bridge | Accept + media; Twilio bridges immediately | Accept + REST participant join (or join on answer) |
| Caller hears while ringing | Our ringback over an already-answered line | A real ring; call unanswered until bridged (`answerOnBridge`) | Hold music or ring in the conference |
| Multi-device ringing | Repeated ordinary pushes | Native, cancels the others automatically | Our code creates and cancels legs |
| "Answered on another phone" | Server claims the call + cancels | Twilio cancels the other invites | Our code |
| Ring on a locked phone | Ordinary notification; answering needs the app | CallKit system UI | CallKit system UI |
| Transfer, hold, add a colleague, barge-in | Hard | Not possible without re-routing | Built for it |
| Failure points | Most (queue timing, two webhooks, cold starts) | Fewest | Moderate (REST calls, conference events) |
| Cost | Base | Base | Per-participant conference minutes |

**Recommendation:** make **direct ring** the only inbound path now and retire the queue once the soak in Phase 1 succeeds. It is already built, removes every step in F2, and gives a true "ringing until answered" experience. Move to **conference routing** later, and only if you want Quo-style features (warm transfer, hold, adding a colleague, shared lines). It costs more and adds server state, so it should be driven by those features rather than by the current bug.

---

## 5. Target architecture

### 5.1 Native call engine (Swift, as an Expo module)

One `CallEngine` singleton that owns:

- **PushKit:** a `PKPushRegistry` created in `application(_:didFinishLaunchingWithOptions:)` through an Expo `AppDelegateSubscriber`, so it works with no JS. The VoIP completion handler is called **after** `reportNewIncomingCall`'s completion (fixes F3 and F4).
- **CallKit:** a single `CXProvider`, configured once at launch (recents opt-out, one call group) and never replaced (fixes the provider swap in F7).
- **Twilio Voice iOS SDK used directly**, with no RN SDK on iOS. That removes the shared completion slot, the double `Call` handles and the patch.
- **The audio session:** an `AudioSessionCoordinator` that is the only code allowed to configure or activate it. It enables Twilio audio in `didActivate`, logs and raises an event if activation hasn't happened within N seconds of fulfilling the answer, and lets the rest of the app ask whether a call holds the session.
- **Token handling:** a cached voice token refreshed ahead of expiry, so placing or answering a call never waits on an HTTP request.

**Option to weigh:** patch the RN SDK further instead of replacing it. That is cheaper at first, but F4, F6 and F7 live in the SDK's design, so the patches would keep growing. **Recommended: a direct Swift engine on iOS**, keeping the RN SDK on Android for now.

### 5.2 Call lifecycle and audio health

Two state machines per call, owned natively (keyed by the CallKit UUID, with `callSid` and our `callId` attached). They are deliberately separate: Twilio's "connected" says signalling and media transport are up, and says nothing about whether the phone's audio path works.

**Lifecycle**

```
Idle
 ├─ inbound push ──► Ringing
 │                    ├─ answer action ─────────────► Answering ─► Connecting
 │                    └─ decline / cancel / ring-out / answered elsewhere ─► Ended(reason)
 └─ start action ──► Dialing ─► Remote ringing ─► Connecting
Connecting ─► Connected ⇄ Reconnecting
Connecting ─(bounded timeout)─► Failed(connect_timeout)
any ─► Ending ─► Ended(reason)  |  any ─► Failed(code)
```

**Audio health**

```
Inactive ─(answer/start fulfilled)─► Activating ─(session activated + audio device on)─► Ready
Activating ─(no activation within 5 s)─► Failed(audio_session_not_activated)
Ready ─(packets moving both ways over 4 s)─► Verified
Ready | Verified ─(a direction stalls)─► Degraded(no_inbound_audio | no_outbound_audio | no_media_flow)
```

Health is decided by packet counters, not audio levels: a caller who says nothing still sends packets, so silence is never a failure. Only a direction whose counter stops moving is. The classifier exists today as [call-health.ts](../src/lib/call-health.ts) with tests, and is used for diagnostics only.

**What the UI shows** comes from both: Connected + audio not Ready → "Connecting audio…"; Connected + Verified → normal call; Connected + Degraded → a quiet "can't hear?" hint with route controls; audio Failed → an explicit failure with a call-back prompt. A local connection tone during "Connecting audio…" may be added if testing shows the gap is noticeable; it must play through the call's own audio path or not at all, never by reconfiguring the session.

Rules: transitions happen only on native callbacks, except the bounded timeouts, which always end in Failed with a reason and clean up the CallKit call. Every transition gets a monotonic timestamp and a sequence number. Unexpected transitions are logged, not dropped.

### 5.3 Event bridge and recovery

- The engine emits ordered `callStateChanged {uuid, callSid, callId, lifecycle, audioHealth, reason, seq, t}` and `diagnostic {…}` events.
- `getSnapshot()` returns every live call and its full state. JS calls it on mount and on every return to the foreground, and reconciles by `seq`. This replaces `getActiveCall`, `getPendingCallInvites` and `adoptActiveCall`, and is what makes a call answered before React Native starts show correctly.
- Commands (`answer`, `decline`, `hangUp`, `mute`, `setRoute`, `sendDigits`, `dial`) go through CallKit transactions, so the system UI and the app UI can never disagree or race.

### 5.4 Custom BikeOps UI

React Native renders entirely from engine state (both machines). Foreground: a branded incoming screen with customer and repair context; distinct Answering, Connecting audio, Connected, Reconnecting and audio-failure states; duration from Connected; mute, speaker, Bluetooth and keypad; the minimized banner; correct recovery on resume.

**Limitation to plan around:** iOS requires every VoIP push to show CallKit's incoming UI, and CallKit's UI is what appears on the lock screen and when the app is backgrounded. The branded UI applies in the foreground and after answering; CallKit stays for background and lock screen. The app must not present its own incoming screen on top of CallKit's for the same call, and must route every answer through one CallKit action so two answer paths can never race. A branded icon in CallKit (`iconTemplateImageData`) and a custom ringtone are possible.

### 5.5 Other audio users

Rule: while any call is ringing, dialing or live, nothing but the call path touches `AVAudioSession`.

- Voicemail playback, greeting recording and greeting preview are off during calls (done in Phase 0). Later they can go through the engine's coordinator instead.
- expo-audio's interruption-ended handler only reactivates the session when it paused something itself (patched in Phase 0).
- expo-video never reconfigures a session that a voice call holds (patched in Phase 0), and the chat `VideoViewer` doesn't create a player during calls.
- In Phase 2 the engine's `AudioSessionCoordinator` becomes the single place session changes go through, and these guards become assertions.

### 5.6 Diagnostics

Built in Phase 0, kept and moved into the engine in Phase 2:

- Device: a per-call trace (JS events plus a native ring buffer of CallKit, PushKit, audio-session and Twilio callbacks with monotonic and wall-clock times and app state), uploaded in batches to `POST /api/calls/diagnostics` and stored as `CallTrace` rows, with the Twilio CallSids resolved server-side.
- Server: one `[voice] webhook` JSON line per authenticated voice webhook (route, CallSid, ParentCallSid, statuses, queue result and time) and one `[voice] routing` line for each inbound routing decision (AI agent, direct ring, or queue and why).
- Together they give one timeline per call: webhook received → push sent → push received → reported → answer requested → fulfilled → session activated → audio device on → connected → media verified → ended.

**Upload incident, 2026-12-04 (fixed server-side)**
- **What happened:** no trace reached the server after the Phase 0 deploy. The app always includes a "device" trace, for events that belong to no call, with `direction: "unknown"`. The server accepted only `inbound` or `outbound`, so it refused every batch with 400. The app kept the traces on the phone and retried on every foreground, and the refusals were never logged.
- **Fix:** the server now accepts `unknown` and stores it as null. Device traces are never linked to a call. A trace keeps its first kind and owner: a device trace can't replace a call trace, or the reverse. Every refused upload logs `[voice] device_trace_rejected` with the reason, the status and the trace count, but no field values. Rules and tests: `apps/web/src/lib/call-trace-upload.ts` and `call-trace-upload.test.ts`.
- **No app change was needed.** Traces saved on the phone upload the next time the app comes to the foreground.

**Follow-up: per-trace acknowledgements (not built)**
- **Today, uploads are all or nothing.** One invalid trace makes the server refuse the whole request with 400. The app then keeps every trace in that batch and sends the same batch again. A malformed trace can therefore block valid ones indefinitely, until the oldest are trimmed at 60 pending traces.
- **Constraint for the fix:** the current app deletes every trace in a request once the request returns 2xx. The server must therefore never answer 2xx for a trace it did not store. Partial success inside a 2xx response would make today's app delete traces that were never saved. The only exceptions are the owner and kind conflicts, which no retry could fix.
- **Proposed design:**
  - The server validates each trace separately. It answers 200 with `{ accepted: [traceId…], rejected: [{ traceId, reason }] }`, and only when the app has said it understands that response, for example with a request header such as `X-Trace-Ack: 1`.
  - A new app version sends the header. It deletes accepted traces, drops rejected ones after logging them, and keeps the rest.
  - Old apps don't send the header and keep today's all-or-nothing behaviour.
  - This needs a mobile build, so it waits for the next app release.

---

## 6. Phased plan

Each phase keeps outbound calls, inbound routing, voicemail, multi-device ringing, call history and AI handoff working, and has an exit check.

### Phase 0: stabilize and measure — complete for internal use (December 2026; see the close-out below)

Nothing below is committed, and none of it has run on a phone yet. The native patches have not been compiled (no Xcode in the environment that wrote them); the first EAS build is their compile check.

**Diagnostics**
- [call-diagnostics.ts](../src/lib/call-diagnostics.ts): per-call traces keyed by call ID, CallSid and CallKit UUID; inbound and outbound; batched upload on sign-in and each return to the foreground ([CallContext.tsx:665](../src/lib/CallContext.tsx:665)), retained on failure.
- SDK patch (`patches/@twilio+voice-react-native-sdk+1.7.0.patch`): a native event buffer (`[BikeOpsCall]` in device logs too) covering VoIP push received and completed, invite received and cancelled, CallKit provider created and reset, incoming call reported, answer and start transactions, answer/start/end actions and their fulfilment, audio session activated and deactivated, audio device enabled, interruptions, route changes, and Twilio call events. Drained from JS via `bikeops_drainDiagnostics`.
- [call-health.ts](../src/lib/call-health.ts): the audio-health classifier from §5.2, fed by `getStats()` every 2 s for the first 20 s of a call and every 10 s after ([useCallManager.ts:723](../src/hooks/useCallManager.ts:723)).
- Server: `CallTrace` model and migration `20261203120000_call_traces`, `POST /api/calls/diagnostics` ([route.ts](../../web/src/app/api/calls/diagnostics/route.ts)), `[voice] webhook` and `[voice] routing` logs ([voice.ts:364](../../web/src/lib/voice.ts:364)).

**Audio ownership**
- expo-audio patch: the interruption-ended handler only reactivates the session if it had players or a recording to resume.
- expo-video patch: `setAudioSession` returns early when the session is `.playAndRecord`/`.voiceChat` (a voice call). Before this, any player change — even pausing or muting a player — could switch a live call's session to `.playback`.
- `VideoViewer` creates no player while a call is in progress and closes if a call starts ([VideoViewer.tsx:29](../src/components/ui/VideoViewer.tsx:29)).
- Voicemail playback unmounts during calls ([VoicemailPanel.tsx:65](../src/components/calls/VoicemailPanel.tsx:65)); greeting recording and preview are disabled and an in-progress recording is stopped ([VoicemailGreetingRecorder.tsx:89](../src/components/calls/VoicemailGreetingRecorder.tsx:89)).
- `releaseAudioSession` ([voice.ts:98](../src/lib/voice.ts:98)) refuses while the SDK holds any call, reports an explicit outcome that is recorded in the trace, and is only called before CallKit activates anything. Phase 0A moved the decision into native code and removed the answer-path call (below).

**JavaScript races**
- An answered invite's `Call` is wired once, from the `Accepted` event ([useCallManager.ts:441](../src/hooks/useCallManager.ts:441)); the `Call` that `accept()` resolves with is ignored, and listener attachment is idempotent per SDK call.
- `accept()` is no longer awaited for the call; its rejection moves the screen to Failed with a reason ([useCallManager.ts:538](../src/hooks/useCallManager.ts:538)). The patched SDK now rejects instead of asserting when the invite is gone, and settles CallKit's completion on answer failure.
- The connect timeout stays bounded (20 s). On expiry it records `connect_timeout` with the audio-health snapshot, disconnects the call — or, if the answer never produced one, rejects the invite to end the CallKit call — clears stray calls, and shows a direction-specific message ([useCallManager.ts:671](../src/hooks/useCallManager.ts:671)). Dial and queue-answer timeouts use a typed `ConnectTimeoutError` and disconnect a call that turns up late.

**Not yet done in Phase 0**
- Confirm BBM's routing (`voiceNativeRingEnabled`). The new `[voice] routing` log line answers this from the first call after deploy.
- Console.app check for the PushKit kill message (F4); the native buffer now records push receipt and completion times to support it.
- Twilio Voice Insights for two or three bad calls.
- SDK 1.8.1 upgrade and the PushKit completion-after-report patch: deferred to Phase 2, which replaces the RN SDK on iOS.

Exit: traces from 20+ real BBM calls (inbound and outbound) show where the time goes, and the share of calls ending `connect_timeout` or with audio Failed/Degraded is known.

#### Phase 0A: review and hardening (December 4, 2026)

Still uncommitted and not compiled. This supersedes the bullets above where they differ.

**Audio session ownership — decided natively, not from JS state**
- `releaseAudioSession` on iOS now calls `bikeops_releaseAppAudioSession` in the SDK patch. It runs on the main queue — the same queue as the CallKit provider delegate — so it cannot interleave with an answer, start or activation callback. It refuses (`skipped_call_owns_session`, with a reason) if CallKit has activated the session, if any non-ended call is connected or outgoing (`CXCallObserver`), or if an answer or start action has been received and not yet resolved (a per-UUID claim set first thing in `performAnswerCallAction`/`performStartCallAction`). If the native method is missing it does nothing (`unavailable`); there is no JS fallback.
- The release was removed from the answer path entirely. It remains only at ring time, before any answer action exists, where the native check blocks it once an answer begins.
- Residual assumption: CallKit activates the session only after an action is fulfilled, so the claim is always set first. Traces confirm this per call: `callkit_answer_action` must precede `audio_session_activated`.
- expo-audio patch: `setAudioModeAsync`, `setIsAudioActiveAsync`, player activation and recorder `prepare` throw while `CXCallObserver` lists any non-ended call; deactivation after pause is skipped; the interruption-ended handler never reactivates while a call exists, even if it had paused players.
- expo-video patch: `VideoManager.setAudioSession` — the only place expo-video changes the session — returns early while a call exists or the session is in voice-chat mode. AVPlayer can still activate the session implicitly when playing, so the JS guards (no player during a call) remain necessary.
- No manual audio activation was added as a fallback for a missing `didActivateAudioSession`.

**Answer handling — bounded and attempt-scoped**
- The SDK's single shared CallKit completion slot was replaced with a per-UUID map. Every exit settles it exactly once: connected, connect failed, disconnected before connect, invite cancelled, answer failed, answer transaction refused, ended before answer, replaced, provider reset (`call_completion_settled` in the trace). So an un-awaited `accept()` no longer hides an unresolved native promise.
- JS: each answer or dial is an attempt with an id. Events from a `Call` that is no longer current are recorded as `stale_call_event_ignored` and change nothing; duplicate handles are ignored; a call or invite that resolves after its attempt ended is disconnected. Listeners are removed when a call ends.
- The 20 s timeout is keyed on the attempt id and only disconnects the call whose UUID matches that attempt, so it cannot end a later call.

**Audio health**
- Inbound and outbound are judged separately (`flowing`/`stalled`/`unknown`), so one-way audio is named. Failing `getStats()` reads give `stats_unavailable` with both directions unknown — never `degraded`.
- "Verified" means packets move both ways. It is not evidence anyone can hear, and the UI must not present it so. Silence is not a failure: Opus sends packets when nobody speaks (DTX may need the 5-packet threshold tuned once real traces exist).

**Diagnostics**
- Finished traces upload immediately; pending ones persist to a file and retry on foreground and sign-in. Events that arrive after a trace finished (within 15 min, matched by CallSid or CallKit UUID) re-queue it.
- Uploads are idempotent: the server upserts on (shop, traceId) and the app only drops a trace if its version didn't change during the upload.
- The queue holds 60 traces; when full, clean calls are evicted before failed ones. Uploads are chunked under Vercel's body limit, failed calls first.
- Tokens, JWTs, phone numbers, names and email addresses are dropped or masked before storage, on the device and again on the server.
- The endpoint is shop-scoped: the call ID is kept only if it belongs to the shop, and a trace another user already owns is not overwritten.

**Routing (unchanged)**
- Runtime logs show no queue-path ring push in 4 days, and the "accept" behaviour described only happens on direct ring. BBM is therefore very likely on direct ring already. Confirmed on 2026-12-04: the first call after deploy logged `path: "direct_ring"`.

**PushKit (still deferred, conditionally)**
- The completion is called right after a synchronous notification whose handler may report the call asynchronously. Safe to defer only if traces show `invite_received` before `voip_push_completion_called` for each call and Console shows no "never posted an incoming call" kill. Either one failing makes it a Phase 0 blocker; the fix is to hold the completion until `reportNewIncomingCall` completes.

#### Phase 0B: validation and release preparation (December 4, 2026)

Branch `calls/phase-0-stabilize`. Nothing is pushed or deployed.

**Review fixes**
- **Audio claims:** claims were only pruned lazily: when CallKit marked the call ended, or 60 s later. A claim left behind by a failed answer could block the ring-time release for a call-back within that minute. Each terminal path now releases its claim straight away (`BikeOpsReleaseCallAudioClaim`, logged as `audio_claim_released`). The terminal paths are:
  - end action;
  - answer failed;
  - answer transaction refused;
  - invite cancelled;
  - connect failed;
  - disconnected;
  - provider reset, which clears all claims.

  The release moves to the main queue, so it is ordered with the ownership check. The 60 s prune remains as a backstop.
- **Report diagnostics:** requesting CallKit's incoming-call report and CallKit completing it are now separate events: `callkit_incoming_report_requested` and `callkit_incoming_reported`. Placeholder reports for unmatched cancels have their own pair. The PushKit check compares `callkit_incoming_report_requested` with `voip_push_completion_called`.
- **Trace retention:** the diagnostics endpoint deletes the shop's traces older than 90 days on each upload, as a best effort. No separate job is needed.

**Reviewed, not changed**
- **expo-video:** `setAudioSession` always runs on expo-video's serial `managerQueue`, never on main. It reads `CXCallObserver.calls` there. Apple doesn't document the observer's threading, but it is a read-only snapshot backed by CallKit's own queue. Making the read run on main would risk a deadlock. The check is for safety only: a stale read can at worst let one player update through.
- **Ordering of the audio checks:**
  - Twilio-side: the ownership check, the release, the CallKit delegate callbacks and the claim updates all run on the main queue, so they cannot interleave.
  - expo-audio and expo-video: they check `CXCallObserver` and then change the session on their own queues. That leaves a window of microseconds between the check and the change. Closing it would mean putting every library's session changes on one queue, which is architecture work for Phase 2. The JS guards (no players during a call) cover the same window.
- **Unrelated changes:** none. Every file in the diff is part of the calling work.

**Clean install** (fresh clone of the branch, `npm ci` from the lockfile):
- All three patches applied:
  - `@twilio/voice-react-native-sdk@1.7.0`;
  - `expo-audio@1.1.1`;
  - `expo-video@3.0.16`.
- The patched files match the working copy. The only differences are blank lines whose trailing spaces patch-package drops.
- `expo prebuild --platform all --clean` succeeded, and the generated iOS project has:
  - `aps-environment` set to `production`;
  - `UIBackgroundModes` of `voip`, `audio`, `remote-notification`, `fetch` and `processing`;
  - deployment target 16.0.
- **Existing issue, not changed:** the expo-audio plugin's microphone text (about voicemail greetings) overwrites the calling text in `NSMicrophoneUsageDescription`. The permission works; only the wording is wrong.

**Android**
- All three patches touch only `ios/` files, so Android has no native change.
- The shared JS changes do run on Android:
  - attempt scoping;
  - the timeout;
  - diagnostics;
  - player guards.

  Android's `releaseAudioSession` path is unchanged. Android was not compiled here (no Android SDK on this machine). It needs one smoke call on an Android staff phone, if there is one, before a store release.

**Backend**
- **Migration:** `20261203120000_call_traces` only creates a table, its indexes and a foreign key to `Shop`. It does not touch existing tables, so older backends and older app builds are unaffected.
- **Applied on deploy:** the Vercel build runs `prisma migrate deploy` before `next build`, so the table exists before the code that uses it serves traffic.
- **Old app builds:** they never call `/api/calls/diagnostics`. The other server changes only add log lines.
- **Diagnostics endpoint:**
  - **Idempotent:** it upserts on (shopId, traceId).
  - **Shop-scoped:** it requires staff of the shop.
  - **Call links:** it links a call only when the call belongs to that shop. The match is by id, by the parent or child CallSid, or by a staff leg's CallSid. Inbound traces carry the staff leg's CallSid, and the stored row adds the parent and child CallSids from the Call row.
  - **Ownership:** it ignores another user's upload under the same traceId.
  - **Privacy:** it scrubs tokens, numbers, names and email addresses on both the device and the server.
- **Calls are isolated from diagnostics:**
  - On the phone: every diagnostics entry point catches its own errors, and uploads are asynchronous, after the call.
  - On the server: the routing logs are synchronous `console.info` calls with no I/O.

**Deployment sequence** (each step needs your approval):
1. **Check the preview database first:** before pushing the branch anywhere, confirm that Vercel's Preview `DATABASE_URL` points at the staging Supabase project, and that `PRODUCTION_SUPABASE_PROJECT_REF` is set on Preview.
   - Preview builds also run `migrate deploy`.
   - The isolation check only *warns* when the ref is unset.
   - So without this check, pushing the branch could apply the migration to production.
2. **Merge to `main`:** this deploys production. The build applies the migration, then deploys the code.
3. **Check the deploy:**
   - Without a session, `POST https://bikeops.co/api/calls/diagnostics` should return 401, not 404.
   - The first inbound call should log a `[voice] routing` line.
4. **Install the internal build** and run the Phase 0C tests ([phase-0c-device-tests.md](phase-0c-device-tests.md)).
5. **Later, after 0C passes:**
   - Bump the app version, for example to 1.48.0. The native code changed, so the new build needs its own `runtimeVersion`.
   - Then build for the store.
   - **Never** publish this JS with `eas update` to the `production` channel for the 1.47.0 runtime. The JS does check for the new native methods, but old binaries would run untested code paths against the old native code.

**Rollback**

| Layer | How | Notes |
|---|---|---|
| Backend code | Promote the previous production deployment in Vercel, or revert the merge commit. | The old code ignores the `CallTrace` table. |
| Database | Leave the table in place. | Nothing else depends on it, and the old code never reads it. If the table must go: `DROP TABLE "CallTrace";` plus deleting its `_prisma_migrations` row. Do this only after reverting the code. |
| Internal build | Delete it from the phone and reinstall the App Store 1.47.0 build. | The internal build was not distributed through the store. |
| Native patches | Revert commit `1211e7a`. | The JS in `a48a09d` falls back when the native methods are missing: the release returns `unavailable` and the diagnostics drain is a no-op. |
| Routing | No change was made. | The queue and direct-ring paths both remain. `voiceNativeRingEnabled` is untouched. |

**BBM routing: confirmed direct ring (2026-12-04)**
- The first inbound call after the Phase 0 deploy logged `[voice] routing` with `path: "direct_ring"` for `shop_default` (BBM), CallSid `CA575a…ab8b`, at 20:19:32 UTC. `voiceNativeRingEnabled` is already on for BBM. No setting was changed.
- **What this means for the bug:** BBM's late or missing audio happened on the direct-ring path, which rings through PushKit and answers through CallKit. The queue path's steps (F2: notification ring, outgoing CallKit call, queue dequeue) are not involved for BBM. The fixes that matter for BBM are the Phase 0 PushKit/CallKit/audio-session changes, not the routing switch.
- Other shops still default to `voiceNativeRingEnabled = false` and use the queue path.

### Phase 0C: device results and the consolidated follow-up build

Testing ran on internal build `019ac8ae` (1.47.0, 202604071266). The five confirmed defects below are fixed on branch `calls/phase-0c-fixes` and built as internal build `5eeb5c7f` (1.47.0, 202604071267); see "Follow-up build: what was fixed" below. Routing, the ring timeout, TwiML, answer behaviour and the audio ownership architecture are unchanged.

**Test call log**
- **Calls:** BBM, direct ring, caller `…5603`.
- **Times:** ms from when the invite reached JavaScript. "Measured" means from the device trace or the server logs. "Inferred" means from code or from the tester's report.

| Call (UTC) | Outcome | Answer → session active | Answer → audio device on | Answer → Twilio connected | Media | Cleanup |
|---|---|---|---|---|---|---|
| 2026-12-06 00:04:39 | Not answered. Twilio leg `no-answer` about 5 s after ringing began (see "Short ring" below). | — | — | — | — | CallKit ended 1 s after Twilio's cancel |
| 2026-12-06 00:04:55 | Answered. The microphone prompt appeared during the call. | 319 ms | 320 ms | 1,128 ms | Stalled in both directions ("degraded") | Claim released 1 ms after the phone hung up |
| 2026-12-06 00:06:12 | Answered. The tester reports immediate audio. | 242 ms | 242 ms | 1,051 ms | No verdict: the call lasted about 4 s, shorter than the 4 s sample window | Claim released in the same ms as the disconnect |
| 2026-12-06 18:12:25 | Answered after about 15.5 s of ringing, 26 s of talk. The tester reports a good call both ways. | 273 ms | 273 ms | 1,146 ms | Scored "stalled" both ways, **but the reading is invalid** (defect 5) | Claim released in the same ms as the disconnect |

The "stalled" media on 00:04:55 and 18:12:25 comes from defect 5, so it isn't evidence about the audio. No iOS trace so far has a valid media reading.

**Decision: PushKit completion order (2026-12-06)**
- **Measured, all three calls:**
  - `callkit_incoming_report_requested` and `voip_push_completion_called` land in the same ms. The code fixes their order: Twilio's `handleNotification` reports the call synchronously, then the push handler calls `completion()`.
  - CallKit's confirmation (`callkit_incoming_reported`) comes 21–146 ms *after* the completion.
- **Apple's example** ([Responding to VoIP notifications from PushKit](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit)) calls the completion *inside* the report's completion callback. Three successful calls don't show that the current order is safe in every app state.
- **Decision:**
  - This does **not** block internal device testing.
  - It **must** be fixed before Phase 0 counts as complete and before any public release.
  - The fix goes into the consolidated build.

**Consolidated follow-up internal build: confirmed defects**

1. **PushKit completion after the CallKit report** (native, PushKit patch).
   - Call the PushKit `completion` from inside CallKit's report completion callback.
   - Call it exactly once per push on every path:
     - the report succeeds;
     - the report fails (an error from CallKit);
     - the push carries a cancel rather than an invite;
     - Twilio rejects or can't parse the payload;
     - the push is a duplicate for a call already reported.
   - Never wait for Twilio to connect, for JavaScript to start or for media. The completion depends only on CallKit's answer to the report.
   - Guard it with a once-only flag stored per push, and record `voip_push_completion_called` with the path taken.
2. **Microphone permission is first requested during a call** (product defect; must be fixed before public release).
   - **Confirmed in code:** the app only asks for the microphone when recording a voicemail greeting (`VoicemailGreetingRecorder`). Incoming-call registration never checks or asks for it, so on a new install iOS asks during the first call.
   - See "Calling readiness check" below.
3. **Audio health reports `failed: audio_device_disabled` during a normal answer.**
   - `audio_session_activated` and `audio_device_enabled` are separate native events, 0–1 ms apart. Health is scored after each event (`updateAudio` → `classifyAudioHealth`), so between the two the session is active and the device isn't enabled yet. That scores "failed", and it stays as the trace's worst health.
   - **Fix:** treat "session active, device not yet enabled" as part of activating, within a short grace period, for example the same 5 s used for session activation.
   - Report `failed: audio_device_disabled` only when the grace period runs out, or when the device is explicitly turned off after it was on.
   - Keep three distinct outcomes: normal activation (`activating`), missing evidence (`unknown` / `waiting_for_media_samples` / `stats_unavailable`) and genuine failure (`failed`).
   - Add classifier tests for each, including a device that never enables.
4. **Late native events are filed under the device trace instead of the call.**
   - `audio_session_deactivated` (and the `audio_route_changed` near it) arrive after the call's trace finishes. They carry no call ids, and the call is no longer live, so `drainNativeDiagnostics` files them under the device trace.
   - **Fix:** attach a session-wide event to the most recently ended call while it's still inside the existing 15-minute late-event window, but only if no newer call has started since that call ended.
   - Better still, have the native layer tag session events with the UUID of the CallKit call holding the audio claim, where there is one.
   - An event must never be attached to a later call.

5. **iOS media statistics are always read as zero, so every call scores "stalled" in both directions.**
   - **Found on the 2026-12-06 18:12 call:** the tester heard good two-way audio for 26 s, and the trace said no packets moved either way.
   - **Confirmed in code:**
     - The SDK's TypeScript says `Call.getStats()` returns one `StatsReport`.
     - On iOS the native method resolves with an **array** of reports (`TwilioVoiceStatsReport jsonWithStatsReportsArray:` in `TwilioVoiceReactNative.m`, `call_getStats`).
     - `sampleFromStatsReport` (`call-health.ts`) reads `localAudioTrackStats` and `remoteAudioTrackStats` off that array. Both are undefined, so every sample is 0 / 0.
   - **Fix:**
     - Accept an array or a single report, and sum the audio-track counters across all reports.
     - A sample with no audio-track rows at all counts as missing evidence (`stats_unavailable`), never as zero packets, so a parsing failure can't again look like a media failure.
     - Add tests with the real iOS (array) and Android shapes.
   - The microphone-denied test below is only meaningful once this is fixed.

**Calling readiness check (original design; as built, see below)**
- **Goal:** a phone advertises itself as able to take calls only when it really can.
- **When it runs:** when staff turn on calling (sign-in, or opening the Calls tab), and on every return to the foreground. Revoking permission in Settings sends the app back to the foreground, so revocations are caught.
- **Microphone check:** read the microphone authorization state (`getRecordingPermissionsAsync` from `expo-audio`, already installed).
  - **Not yet asked:** ask in the foreground with a short explanation, before registering for incoming calls.
  - **Granted:** register for incoming calls as today.
  - **Denied or revoked:** don't register for incoming calls, or unregister if already registered. Twilio then doesn't ring this phone, and other staff phones still do. If no staff phone can ring, Twilio's Dial ends at once and the caller goes to voicemail instead of hearing a phone that can't connect.
- **Recovery:** a persistent "Calls are off on this phone: microphone access is needed" banner on the Calls tab, with an **Open Settings** button. Coming back from Settings re-runs the check.
- **Diagnostics:** record the readiness result in the device trace, for example `calling_readiness` with `microphone: granted|denied|undetermined` and `registered: true|false`. A call that reaches a phone without permission then shows up in its trace.
- **Still to verify:** whether missing microphone permission explains stalled media in **both** directions. The phone's own sending stopping is expected. Packets *received* stalling isn't obviously explained, so a controlled test should check it: a call with the microphone denied, comparing the `rx` and `tx` counters.

**Follow-up build: what was fixed (2026-12-06, build `5eeb5c7f`, 202604071267)**

One commit per defect on `calls/phase-0c-fixes`. Where the build differs from the plan above, it says so.

1. **PushKit completion** (`1b5f6ff`, native patch).
   - Each push gets a once-only settle block (`BikeOpsBeginPush`). The CallKit report the push causes claims it and calls it from CallKit's report completion, on success or error.
   - Pushes that report nothing new: a duplicate of a known call re-reports that call's UUID (CallKit answers "already exists", nothing new on screen); a cancel with no invite uses the existing placeholder; a malformed or non-Twilio payload reports a placeholder and ends it at once. Each settles from its report's completion.
   - With no module listening there is no CXProvider to report with, so it settles at once (path `no_module_listening`). An 8 s watchdog settles anything still open; a second settle is ignored and logged.
   - `voip_push_completion_called` keeps its name and now carries `push`, `path` and `uuid`. In a healthy trace it now comes **after** `callkit_incoming_reported`.
2. **Calling readiness** (`70ee44b`). Built as designed, with these specifics:
   - Asked only in the foreground with no call ringing, connecting or live; rechecked on foreground and when a call ends.
   - Registers only with access granted; denied or revoked unregisters (also a leftover registration from an earlier launch). iOS ends an app whose microphone access is revoked, so a revocation is normally seen at the next launch.
   - Register and unregister stay serialized; each run reads the latest target when it starts.
   - The Calls tab's existing banner (tap opens Settings) reads "Microphone access is off — this phone won't ring for calls". Recorded as `calling_readiness` with `microphone`.
3. **Audio health** (`b0a2b4c`). The grace is 2 s (`AUDIO_DEVICE_GRACE_MS`), not 5 s: natively the two events are 0–1 ms apart. A device reported off after activation fails at once. Worst health never ranks `inactive` or `activating`, and health stops being evaluated once the call has ended, so teardown can't become the verdict.
4. **Late event attribution** (`a67fa76`). Native tagging was built rather than the time rule: each audio session activation starts a generation owned by the call whose answer or start asked for audio, and every session snapshot carries `audioGeneration`, `audioGenerationActive` and `audioCallUuid`. JS attributes by that UUID; time decides only when exactly one call could own the event (started before it, live or ended within 10 s). Attributed events carry `attributedBy`.
5. **Media statistics** (`b009e91`). Array or single report; counters keyed per stream (peer connection, track, SSRC); absent counters are `null` (no evidence), never 0. A direction is flowing on any packet in 4 s (silence suppression leaves only comfort-noise packets), stalled only after 8 s of present counters that didn't move, otherwise unknown. `media_sample` events now log `rx`/`tx` totals (null when absent) and stream counts.

Internal builds now take their own build number (`15a8595`, `autoIncrement` on the preview profile).

**Short ring on 2026-12-06 00:04:39: resolved, not a defect**
- **Controlled test (2026-12-06 18:18), caller stayed on the line:**

  | Time (UTC) | Event |
  |---|---|
  | 18:18:13.3 | `/incoming`, `direct_ring` |
  | 18:18:14 | Staff leg `CAc8cb…f330` ringing |
  | 18:18:48 | Staff leg `no-answer`; `/dial-result` with `DialCallStatus=no-answer` and parent `CallStatus=ringing` (caller still there) |
  | 18:18:49.0 | `/voicemail` |
  | 18:19:07 | Parent `completed`, 17 s |
  | 18:19:09 | Recording delivered |

  It rang for about 34 s: the 30 s Dial timeout plus setup.
- **Comparison:** at 00:04:39, `/dial-result` reported the parent as `no-answer` instead of `ringing`, and the parent's final status had already arrived. So in that call the caller's leg ended first, at about 5 s, and Twilio cancelled the ring because of it.
- **Conclusion:** the ring timeout and the voicemail route work as designed. No change.

**Original investigation of the 00:04:39 call**
- **TwiML:** the call used direct ring (`[voice] routing` → `direct_ring`). The TwiML is `<Dial answerOnBridge="true" timeout="30">` with one `<Client>` per staff user (`buildRingStaffTwiml`, `DIAL_RING_SECONDS = 30`). Nothing on the server shortens it.
- **Legs:** parent `CAee19…c947`, one staff leg `CA3c61…01b5`. It was the only leg, so only one staff identity was rung (inferred: BBM has one staff user).
- **Measured times:**

  | Time (UTC) | Event |
  |---|---|
  | 00:04:39.4 | `/incoming` |
  | 00:04:40 | Staff leg ringing (Twilio timestamp) |
  | 00:04:45 | Staff leg `no-answer`, duration 0 |
  | 00:04:45 | Parent's **final** status `no-answer`, duration 0 (received 00:04:46.07) |
  | 00:04:46.36 | `/dial-result`: `DialCallStatus=no-answer`, parent `CallStatus=no-answer` |
  | 00:04:46.6 | `/voicemail` requested |

  No recording webhook followed.
- **Phone:** the phone rang, and the trace shows no decline and no `connect_timeout`. It ends with Twilio's own `invite_cancelled` 5.7 s after the invite. The only app paths that reject an invite are a tap on Decline and the connect timeout after an answer, so no app timer ended it.
- **Reading (inferred, not confirmed):**
  - The parent call's *final* status arrived at the moment the ring ended. Its `CallStatus` at `/dial-result` was not one of `queued`, `ringing` or `in-progress`, so `/dial-result` treated the caller as gone.
  - Both point to the caller's leg ending at about 00:04:45, with Twilio then cancelling the ring, rather than the ring timing out.
- **Supporting evidence (2026-12-06 18:12):** the next call rang for about 15.5 s before being answered, well past 5 s. A short ring isn't happening on every call.
- **Next (not yet run):** a controlled unanswered call with the caller staying on the line should ring for about 30 s and then play voicemail. If it ends after about 5 s with the caller still connected, the logs from that call will show which leg ended first.

### Phase 0 close-out: lifecycle corrections and the final internal build (December 2026)

Phase 0 is complete for internal use. The extensive device matrix is retired: after a basic incoming and outgoing call on the final internal build, BikeOps is used normally, and real calls are the test. Diagnostics run on their own; the database is queried only to investigate a real calling problem.

**What the final build adds** (branch `calls/phase-0c-lifecycle`)
- **Audio health follows the call lifecycle** (`82f1d7d`, `d7544a6`). Each call attempt has its own tracker ([call-audio-tracker.ts](../src/lib/call-audio-tracker.ts)) with phases ringing, activating, connected, ending and ended. Ending starts at the first confirmed termination for that attempt (hang-up request, CallKit end action, decline, cancel, timeout, failure, disconnect). Only events stamped before then change the call's verdict, worst health and media results; later ones are recorded as `audio_teardown_health`. This fixes the R2 defect, where a normal hang-up overwrote a verified call with "failed".
- **Legitimate pauses are told apart from lost audio** (`010525e`). A CallKit hold, an iOS interruption and Twilio reconnecting read `interrupted` (`call_on_hold`, `system_interruption`, `reconnecting`). An unexplained deactivation gets 3 s to come back (`audio_session_recovering`) before it is `failed: audio_session_lost`. A system interruption is excused for 30 s at most. Media after a pause is judged from a fresh baseline. Route changes are recorded, not judged.
- **Attempt scoping** (`010525e`). An event that carries only the Call id goes to the attempt that is still live, not to an earlier attempt still tearing down.
- **CallKit hold is logged natively** (`e3ab819`, `callkit_set_held_action`). Logging only.
- **Sign-out now unregisters the phone** (functional fix, found in the pre-build review). Sign-out used to end the session first, so the unregister that followed had no fresh token, fell back to the one from the last registration, and failed once that was over an hour old: a phone signed out at the end of a day stayed registered and kept ringing for shop calls. `staffLogout` now unregisters first, while the session exists (`unregisterBeforeSignOut` in [voice.ts](../src/lib/voice.ts), bounded at 8 s); CallProvider's unregister stays as the fallback.

**Validation done**
- Automated: 52 unit tests across the audio classifier, lifecycle tracker, attribution, trace matching and calling readiness, including a replay of the R2 call's exact event order. Each new test was checked to fail with its fix removed.
- Device (builds `019ac8ae`, `5eeb5c7f`): PushKit completion after the CallKit report, microphone prompt at launch (R1), answer to audio session in 0.24–0.33 s and to connected in about 1.1 s, teardown events in the right trace, media counters rising both ways at the voice packet rate (about 50 a second) and verified about 5 s after connect (R2 trace, read from the database), the ring timeout and the voicemail route (controlled unanswered call, 2026-12-06 18:18, at the then 30 s timeout; it is now 20 s, `DIAL_RING_SECONDS`).
- Code review of the call paths for missed calls, silent audio, failed connections and wrong termination before the final build.

**Validation limitations (accepted for internal use)**
- **Not run on a device:** an unanswered call on the final build (R3); microphone access revoked (R4); two calls back to back (R5); hold, Siri and other interruptions; Bluetooth route changes; caller hang-up while answering; answered on another device; outbound calls on the follow-up builds; Android. These are covered by unit tests and code review only, and real use will exercise them.
- **Microphone revoked without reopening BikeOps:** iOS ends the app when microphone access changes, and nothing removes the phone's Twilio registration until the app runs again. The next call still rings this phone; if answered, the caller likely hears nothing. The app then sees the denial and unregisters, so one call is expected to be affected. Packet-based health can't detect this (a denied microphone still sends silent packets).
- **Hold on builds before the final one** reads as a lost session after 3 s, because those builds don't log the hold.
- **"Verified" means packets flow both ways**, not that anyone can hear: output route, volume and a muted or denied microphone are invisible to it.
- **Uploads are all or nothing** (see §5.6, per-trace acknowledgements). One rejected trace holds back its batch until trimmed.
- **Known, not fixed (from the review):**
  - Queue path only (shops with `voiceNativeRingEnabled` off; not BBM): answering connects the longest-waiting caller, not necessarily the one tapped (`buildDequeueTwiml`).
  - "End & Accept" from CallKit while on a call works, but the app screen can briefly show the previous caller's name and timer.

**How diagnostics work in normal use**
- Every call's trace uploads by itself a few seconds after the call ends, and again with any late events; anything that fails waits on the phone and retries on the next foreground.
- When a call goes wrong, note the time. The trace for that call (by time, CallSid or caller) plus the `[voice] webhook` and `[voice] routing` server logs give its timeline. A per-call query:

  ```sql
  select e->>'name' as name,
    round((e->>'t')::numeric - extract(epoch from ct."startedAt")*1000) as ms,
    e->'data' as data
  from "CallTrace" ct, jsonb_array_elements(ct.events::jsonb) e
  where ct."callSid" = '<CallSid>'   -- or ct."traceId", or a startedAt range
  order by (e->>'t')::numeric;
  ```

### Next: toward the native BikeOps Voice Engine

Priorities, in order: reliable incoming calls; immediate two-way audio after answering; reliable outgoing calls; correct ringing and voicemail; consistent termination; a polished native experience. Diagnostics serve these and are not a project of their own.

1. **Watch real calls, cheaply (ongoing).** A periodic server-side summary of the stored traces flags only calls that need a look: connect timeouts, `failed` or `degraded` audio, calls that rang no device, outbound failures. No manual checklist.
2. **Phase 2 design, then a first engine slice (iOS).** A Swift Expo module that owns PushKit, one `CXProvider`, the Twilio iOS SDK and the audio session (§5.1, §6 Phase 2), behind a build flag so the current path stays as the fallback. First slice: incoming call end to end (push → report → answer → audio → hang-up), with the reusable pure pieces carried over: the lifecycle tracker, audio classifier, trace matching and their tests.
3. **Phase 3: the BikeOps call screen** on engine state, so ringing, connecting audio and connected are distinct on screen.
4. **Phase 1 items that still matter fold in where they are cheap:** ranking ring targets within the 10-client cap, and answered-elsewhere behaviour across two devices once a second staff phone is in use.

### Phase 1: direct ring for BBM (rescoped: BBM is already on direct ring)

The original step 1 (turn direct ring on for BBM) is already true, so there is no baseline-versus-direct-ring comparison to run for BBM. Phase 1 becomes verification and hardening of the path BBM already uses:

1. ~~Turn on `voiceNativeRingEnabled` for BBM only.~~ Already on. The Phase 0C traces are the direct-ring baseline.
2. Verify on direct ring, with two phones: multi-device ringing, answered-elsewhere, caller hang-up while ringing and while answering, voicemail on no answer, AI handoff, and call history entries. Phase 0C tests 6, 7 and 12 already cover part of this.
3. Rank ring targets within the 10-client cap (owner and staff with a registered device first).
4. Decide separately whether to make direct ring the default for other shops. That is the only remaining routing change, and it needs its own approval. The queue path stays in the code as the rollback. No conference routing.

Exit: the checks in step 2 pass, and BBM's connect-timeout and audio-failure rates in Phase 0C traces are known and acceptable.

### Phase 2: native iOS call engine (2–4 weeks)

A Swift Expo module using the Twilio iOS SDK directly. It owns:
- PushKit, registered at app startup via an `AppDelegateSubscriber`, with each push's completion called only after its CallKit report completes;
- one persistent `CXProvider`;
- the Twilio SDK, the call lifecycle and per-call completion handlers (no shared completion slot);
- audio session coordination (§5.5);
- voice token caching and refresh;
- connection recovery and reconnect handling;
- structured diagnostics (§5.6);
- snapshots and ordered events to React Native (§5.3).

Critical lifecycle work never waits on JavaScript. PushKit, CallKit and Twilio have exactly one owner per build, so iOS switches fully per build, behind a build flag; the RN SDK stays on Android.

Exit: the §6a matrix passes on two iPhones with traces attached.

### Phase 3: custom UI on engine state (1–2 weeks)

Replace `useCallManager` and `CallScreen` state handling with engine state, deriving the screen from lifecycle and audio health (§5.2, §5.4). Evaluate the local connection tone.

Exit: a user can always tell answering, connecting audio and connected apart. A call recovered after relaunch shows the right caller and duration.

### Phase 4: Android parity (2–3 weeks, optional)

Either keep the RN SDK behind the same JS event contract, or build a Kotlin engine on `ConnectionService`. Keep the FCM merge plugin either way.

### Phase 5: conference routing (only if features call for it)

Warm transfer, hold, adding a colleague, shared inbox lines. Server-side conference orchestration plus participant events into the engine.

### 6a. Physical device test matrix

Run on physical iPhones (two for the multi-device rows), inbound and outbound where it applies, with diagnostics uploading:

| Scenario | Notes |
|---|---|
| App in foreground, background, locked | Answer from the app and from CallKit |
| App terminated by the system | Ring and answer must work with no JS running first |
| App force-quit by the user | iOS does not deliver VoIP pushes after a force-quit until the app is opened again; document, don't treat as a failure |
| Two devices ringing | One answers; the other stops ringing and logs answered-elsewhere |
| Caller hangs up while ringing / while answering | No stuck screen; Ended with a reason |
| Answer while voicemail or a chat video is playing | Playback stops; call audio works |
| Bluetooth connect/disconnect and speaker toggles mid-call | Route changes recorded; audio follows |
| Wi-Fi ↔ cellular handover; brief network loss | Reconnecting then Connected, or Failed with a reason |
| Repeated inbound and outbound calls back to back | No leaked calls, listeners or stale state |
| Expired voice token | Refreshed without blocking the answer |
| Call answered before React Native initializes | The app shows the live call correctly on open |

---

## 7. Trade-offs and risks

- **Native engine:** you own more native code and need Swift expertise and on-device testing for every release. In exchange, you get rid of the SDK design problems behind F4, F6 and F7, and get reliable startup without JS.
- **Direct ring:** callers wait on Twilio's ring rather than our ringback. The 10-client cap needs the targeting fix. A shop with no registered devices goes straight to voicemail after 30 s, which needs a registration health check in the app.
- **Audio verification:** stats polling adds a little overhead, and the packet threshold (5 packets per direction in 4 s) may need tuning against real traces.
- **CallKit stays:** the lock-screen ring can't be fully branded.
- **Phase 0 patches are native:** they need a new build, not an EAS Update, and three libraries are now patched (Twilio RN SDK, expo-audio, expo-video). Upgrading any of them means re-applying the patch.
- **Diagnostics volume:** a trace is uploaded per call per device; rows should get a retention policy before many shops are on it.

## 8. Open questions

1. ~~Is BBM on direct ring or queue?~~ Answered 2026-12-04: direct ring (F1, from the `[voice] routing` log).
2. Does the PushKit kill message appear in device logs? (F4)
3. For a bad call, does Twilio Voice Insights show audio in both directions?
4. Does the problem happen more often when the app was closed, in the background, or open? (Phase 0 traces record app state per event.)
5. Is Android affected, or only iOS?
