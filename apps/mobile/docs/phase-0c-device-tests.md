# Phase 0C: physical iPhone call tests

These tests check the Phase 0 calling build on a real iPhone. Each test lists:
- how to run it;
- what should happen;
- which trace events should appear;
- what counts as a failure.

A failed test is only useful with its trace, so note the time of every test call.

## Before you start

1. The backend with the `CallTrace` migration is deployed to production. Without it, traces wait on the phone and retry; calls still work.
2. The internal build (EAS build `019ac8ae-1630-4514-b13b-8b4c3ef35431`) is installed on the test iPhone from its EAS install link. It reports version 1.47.0 (202604071266), the same as the App Store build, so it replaces the App Store app on the phone. To tell them apart, check for the `callkit_incoming_report_requested` event in the first trace. Reinstall from the App Store to go back.
3. Sign in as BBM staff and open the Calls tab once. This registers the phone for incoming calls.
4. Keep a second phone to act as the caller. For the multi-device tests, use a second staff device signed in too.
5. For each test, write down:
   - the time, to the minute;
   - the caller's number, last 4 digits only;
   - the result, pass or fail;
   - what you heard.

## Switching between the internal and App Store builds

Both builds use the same bundle ID (`com.brannonglover.bikeops.app`), the same production APNs environment and the same Twilio push credential. Only one of them can be on the phone at a time.

**Why the switch can't leave conflicting registrations:**
- **Twilio:** a registration is keyed by the staff identity (`shop_…_staff_…`) and the phone's VoIP push token. Both builds use the same identity, so the phone has one registration whichever build is installed. If the push token changes after a reinstall, the old token is dead. A push to it fails at APNs, and Twilio drops that binding. The app registers again every time a signed-in staff member opens it.
- **Ordinary push notifications** (the queue path's `incoming_call` alert): tokens are stored per token in `PushToken`. The server deletes a token when Expo reports `DeviceNotRegistered`, and the app deletes its own on sign-out.

**Installing the internal build:** install it over the App Store app from the EAS link. Data and sign-in are kept. Open the app once so it registers again.

**Going back to the App Store build (rollback):**
1. Delete the app from the phone. Both builds report the same version (1.47.0, 202604071266), so the App Store shows "Open" instead of offering to reinstall while the internal build is installed.
2. Reinstall BikeOps from the App Store.
3. Sign in as staff. Open the Calls tab once and allow notifications and the microphone if asked. This registers the phone with Twilio and stores its push token.
4. Make one test call to confirm it rings.

No server-side cleanup is needed. Signing out before deleting the app is optional. It unregisters from Twilio and removes the push token immediately, rather than waiting for the dead-token cleanup.

## How to get a trace for a failed call

The phone uploads a trace as soon as the call ends. If the upload fails, it retries when the app returns to the foreground. After a failed test, open the app once and leave it in the foreground for a few seconds.

Then send me the time of the call, as precisely as you can, and the last 4 digits of the caller. That is enough for me to find the trace:
- The server writes one `[voice] device_trace` log line per uploaded trace. The line includes the CallSids and a timeline of milestones in milliseconds from the start of the call.
- The full event list is stored in the `CallTrace` table.
- The server's own `[voice] webhook` and `[voice] routing` lines for the same CallSid show Twilio's side.

A copyable call ID on the phone would make this faster. See "In-app trace summary" at the end. That screen is not in this build.

## Events of a healthy inbound call

For an answer from the lock screen, the trace should show these events in order:

| # | Event | Source | Meaning |
|---|---|---|---|
| 1 | `voip_push_received` | native | iOS delivered the VoIP push. |
| 2 | `invite_received` | native | Twilio turned the push into a call invite. |
| 3 | `callkit_incoming_report_requested` | native | The app asked CallKit to show the call. |
| 4 | `voip_push_completion_called` | native | The push handler returned. If this comes **before** #3, the PushKit fix becomes a blocker. |
| 5 | `callkit_incoming_reported` with `error: null` | native | CallKit is showing the call. |
| 6 | `callkit_answer_action` | native | You swiped to answer. This sets the audio claim. |
| 7 | `callkit_answer_fulfilled` | native | |
| 8 | `audio_session_activated`, then `audio_device_enabled` (`enabled: true`) | native | CallKit handed over the audio session. |
| 9 | `call_connected` / `sdk_connected` | native / js | |
| 10 | `call_completion_settled` (`reason: connected`) | native | |
| 11 | `audio_health_changed`, ending at `verified` with inbound and outbound `flowing` | js | |
| 12 | `call_disconnected`, `audio_claim_released`, `audio_session_deactivated` | native | |

An answer from inside the app also has `answer_requested` (js), `answer_requested_in_app` and `callkit_answer_transaction` (native) before #6.

Media health is recorded only for diagnostics. **Verified** means packets moved both ways. It does not prove that either person could hear.

## Tests

### 1. Answer from the lock screen

- **Steps:** Lock the iPhone and wait 30 seconds. Call the shop number, answer with the slider, and talk both ways for 20 seconds. The caller hangs up.
- **Expected:**
  - The phone rings within about 3 seconds of the caller hearing ringing.
  - You hear the caller within about 1 second of answering, and they hear you.
- **Events:** the full list above. `audio_session_activated` should come less than 1 second after `callkit_answer_fulfilled`.
- **Failure:** any of these:
  - No ring.
  - Silence for more than 2 seconds after answering.
  - Audio that works in only one direction.
  - `connect_timeout`.
  - `audio_session_activated` missing.
  - `audio_health_changed` reaching `failed` or `degraded`.

### 2. Answer from inside the app (foreground)

- **Steps:** Open the app on the Calls tab. Call, and answer on the app's own call screen.
- **Expected:** same as test 1.
- **Events:** the list above, including `answer_requested`, `answer_requested_in_app` and `callkit_answer_transaction`. `audio_session_release` should appear at ring time with an outcome of `released` or `skipped_*`. It must not appear after `answer_requested`.
- **Failure:** same as test 1. Also a failure: `audio_release_skipped` with reason `call_answer_or_start_in_progress` for a **new** call that rang right after the previous one ended. That would mean a claim leaked.

### 3. Answer with the app in the background (unlocked)

- **Steps:** Open another app, call, and answer from the banner.
- **Expected and failure:** same as test 1.

### 4. Answer with the app force-quit

- **Steps:** Swipe the app away in the app switcher, wait 30 seconds, call, and answer.
- **Expected:** it rings and audio works, as in test 1. This is the PushKit cold-start path.
- **Events:** check events #3 and #4 closely. The trace uploads the next time you open the app.
- **Failure:**
  - No ring, or a ring followed by no audio.
  - `voip_push_completion_called` before `callkit_incoming_report_requested`.
  - The kill message in Console. That needs a Mac; skip it if no ring problems appear.

### 5. Delayed or missing audio

- **Steps:** Repeat test 1 five times in a row, about 1 minute apart. Note how many seconds pass after answering before you hear the caller.
- **Expected:** audio within about 1 second on every call.
- **Failure:** any call over 2 seconds or with no audio. For each failure, send me the time. The trace will show which of these was missing or late:
  - `audio_session_activated`;
  - `audio_device_enabled`;
  - `call_connected`;
  - the inbound media direction.

### 6. Repeated calls (the callback case)

- **Steps:** Call, let it ring for about 5 seconds, and have the caller hang up. Call again within 10 seconds and answer. Then repeat, but decline the first call on the phone before calling back.
- **Expected:**
  - The second call rings and connects normally.
  - Nothing from the first call affects the second: no early hang-up and no wrong call screen.
- **Events:**
  - The first trace ends with `invite_cancelled` or `callkit_end_action`.
  - The second trace is separate and complete.
  - Any `stale_call_event_ignored` is fine, as long as nothing changed state.
- **Failure:**
  - The second call drops, shows no audio, or shows the wrong caller.
  - `connect_timeout` on the second call.
  - `audio_release_skipped` with reason `call_answer_or_start_in_progress` on the second call while no answer is in progress.

### 7. Caller hangs up during the answer

- **Steps:** Have the caller hang up at the same moment you answer. This takes a few tries to land within about half a second.
- **Expected:**
  - The call screen shows "The caller hung up before the call connected" or ends cleanly.
  - No call is stuck on the screen.
  - The next call works.
- **Events:**
  - `cancelled_during_answer` or `invite_cancelled`.
  - `call_completion_settled` with reason `invite_cancelled`, `ended_before_answer` or `disconnected_before_connect`.
  - `audio_claim_released`.
- **Failure:**
  - A call screen that stays up.
  - A CallKit call still showing in the status bar.
  - The next call failing.
  - No `call_completion_settled` for that call's UUID.

### 8. Voicemail playback during a ring

- **Steps:** Open a voicemail and press play. While it is playing, call the shop. Answer.
- **Expected:**
  - The voicemail player disappears ("Voicemail playback is off while you're on a call").
  - The call has normal two-way audio.
- **Events:** normal answer events. There should be no `audio_session_interruption` that leaves the session inactive after `audio_session_activated`.
- **Failure:**
  - Any audio problem on the call.
  - Voicemail audio audible during the call.

### 9. Video during a ring

- **Steps:** Open a video in a chat and start it playing. Call the shop. Answer.
- **Expected:**
  - The video closes when the phone starts ringing.
  - The call has normal audio.
- **Events:** normal answer events. The iOS log may show `[BikeOpsCall] expo-video left the audio session alone`, but reading it needs a Mac, so it is optional.
- **Failure:** any audio problem on the call.

### 10. Recording a voicemail greeting during a ring

- **Steps:** Start recording a voicemail greeting. Call the shop.
- **Expected:**
  - Recording stops.
  - The record and playback controls are disabled while the call is ringing or live.
  - The call audio is normal.
- **Failure:** the recording continues, or the call has audio problems.

### 11. Outbound call

- **Steps:** Dial a customer from the app and talk for 20 seconds.
- **Expected:**
  - You hear ringback.
  - Both directions have audio.
- **Events, in order:**
  1. `dial_requested`
  2. `callkit_start_transaction`
  3. `callkit_start_action`
  4. `callkit_start_fulfilled`
  5. `audio_session_activated`
  6. `call_ringing`
  7. `call_connected`
  8. `call_completion_settled` (`connected`)
- **Failure:** no audio, one-way audio, or `dial_timeout`.

### 12. Two staff devices

- **Steps:** Two staff phones are signed in. Call, and answer on phone B.
- **Expected:**
  - Phone A stops ringing within about 2 seconds.
  - Phone A shows no missed-call error.
  - Phone B has audio.
- **Events:** phone A's trace ends with `invite_cancelled`, and its `call_completion_settled` reason is `invite_cancelled` if it had begun answering.
- **Failure:**
  - Phone A keeps ringing.
  - Phone B has no audio.
  - Either phone's next call fails.

## Exit criteria for Phase 0C

- Tests 1–4 and 11 pass three times each.
- Test 5 has no call over 2 seconds.
- Tests 6, 7 and 12 leave the next call working every time.
- Every failure has a trace that shows where the call stopped.

## In-app trace summary (proposed, not built)

Nothing in the app shows trace IDs today. Once a trace uploads, the phone deletes it.

**Smallest version:**
- **What it records:** `call-diagnostics.ts` keeps a persisted list of the last 10 call summaries. Each summary holds:
  - trace ID, CallSid and our call ID;
  - start time and direction;
  - end reason;
  - worst audio health, plus inbound and outbound media;
  - upload status;
  - the milestone timings.
- **Where it appears:** a "Call diagnostics" row on the staff Settings screen lists those 10 calls. Each row has a Copy button (`expo-clipboard` is already installed) that copies a short plain-text summary.
- **Size:** about 150 lines of JavaScript, with no native or server change.

It needs a new internal build, because the preview build has no update channel.

**Alternative with no app change:** a staff-only page in the web app listing the shop's recent `CallTrace` rows, with a copy button. Shop staff could open it in a browser.
