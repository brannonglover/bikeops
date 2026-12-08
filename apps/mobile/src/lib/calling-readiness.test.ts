/**
 * Run with: npx tsx --test src/lib/calling-readiness.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  desiredRegistration,
  microphoneAccessFrom,
  shouldPromptForMicrophone,
} from "./calling-readiness";

test("permission responses map to access", () => {
  assert.equal(microphoneAccessFrom({ granted: true, status: "granted", canAskAgain: true }), "granted");
  assert.equal(
    microphoneAccessFrom({ granted: false, status: "undetermined", canAskAgain: true }),
    "undetermined"
  );
  assert.equal(microphoneAccessFrom({ granted: false, status: "denied", canAskAgain: false }), "denied");
  // Android "don't ask again" reads as undetermined with no way to ask: denied.
  assert.equal(
    microphoneAccessFrom({ granted: false, status: "undetermined", canAskAgain: false }),
    "denied"
  );
});

test("the prompt is shown only in the foreground with no call in progress", () => {
  const base = { access: "undetermined" as const, appActive: true, callIdle: true };
  assert.equal(shouldPromptForMicrophone(base), true);
  assert.equal(shouldPromptForMicrophone({ ...base, callIdle: false }), false, "never while answering");
  assert.equal(shouldPromptForMicrophone({ ...base, appActive: false }), false);
  assert.equal(shouldPromptForMicrophone({ ...base, access: "denied" }), false);
  assert.equal(shouldPromptForMicrophone({ ...base, access: "granted" }), false);
});

test("a device registers only with microphone access", () => {
  const signedIn = { signedIn: true, wasSignedIn: true };
  assert.equal(desiredRegistration({ ...signedIn, microphone: "granted" }), "registered");
  assert.equal(desiredRegistration({ ...signedIn, microphone: "denied" }), "unregistered");
  assert.equal(desiredRegistration({ ...signedIn, microphone: "undetermined" }), null);
  assert.equal(desiredRegistration({ ...signedIn, microphone: "unknown" }), null);
  // A leftover registration from an earlier launch is removed when denied.
  assert.equal(
    desiredRegistration({ signedIn: true, wasSignedIn: false, microphone: "denied" }),
    "unregistered"
  );
});

test("sign-out unregisters a device signed in here; a signed-out launch leaves it", () => {
  assert.equal(
    desiredRegistration({ signedIn: false, wasSignedIn: true, microphone: "granted" }),
    "unregistered"
  );
  assert.equal(desiredRegistration({ signedIn: false, wasSignedIn: false, microphone: "unknown" }), null);
});
