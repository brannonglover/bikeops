/**
 * Whether this device should be registered with Twilio to ring for calls.
 *
 * A device registered without microphone access rings, and the first answer
 * brings up the system's microphone prompt in the middle of a customer's call
 * (Phase 0C). So permission is settled first, in the foreground, and a device
 * without it is not registered at all: the server then rings the shop's other
 * devices, and a caller nobody can answer still reaches voicemail.
 *
 * Pure, with no React Native imports, so it can be exercised directly.
 */

/** Microphone permission as far as calling is concerned. */
export type MicrophoneAccess =
  /** Not read yet, or the read failed: leave the registration as it is. */
  | "unknown"
  /** Never asked, and the prompt can't be shown right now. */
  | "undetermined"
  | "granted"
  | "denied";

/** The parts of expo's PermissionResponse this reads. */
export type PermissionLike = {
  granted: boolean;
  status: string;
  canAskAgain: boolean;
};

export function microphoneAccessFrom(response: PermissionLike): MicrophoneAccess {
  if (response.granted) return "granted";
  if (response.status === "undetermined" && response.canAskAgain) return "undetermined";
  return "denied";
}

/**
 * Whether to show the system microphone prompt now: only when it has never
 * been answered, the app is in the foreground, and no call is ringing,
 * connecting or live. Never while a customer's call is being answered.
 */
export function shouldPromptForMicrophone(input: {
  access: MicrophoneAccess;
  appActive: boolean;
  callIdle: boolean;
}): boolean {
  return input.access === "undetermined" && input.appActive && input.callIdle;
}

export type RegistrationTarget = "registered" | "unregistered";

/**
 * Where this device's Twilio registration should be, or null to leave it.
 *
 * - Signed in with microphone access: registered.
 * - Signed in with access denied, or revoked: unregistered, including a
 *   registration left over from an earlier launch. (iOS ends an app whose
 *   microphone access is revoked, so a revocation is usually seen at the
 *   next launch, not on return to the foreground.)
 * - Signed in, access not known yet or still undetermined: leave as is.
 * - Signed out after being signed in here: unregistered (the phone may be
 *   handed on). Signed out at launch: leave as is; sign-out unregistered.
 */
export function desiredRegistration(input: {
  signedIn: boolean;
  wasSignedIn: boolean;
  microphone: MicrophoneAccess;
}): RegistrationTarget | null {
  if (!input.signedIn) return input.wasSignedIn ? "unregistered" : null;
  if (input.microphone === "granted") return "registered";
  if (input.microphone === "denied") return "unregistered";
  return null;
}
