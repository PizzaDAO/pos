/**
 * What a customer agrees to when a till records an SMS marketing opt-in (pure,
 * client-safe; recorded by ./sms-consent).
 *
 * The text is guests' `DISCLOSURE.sms` (guests src/lib/disclosure.ts, "sms-v1")
 * word for word; the version id names this surface. Changing the text needs a
 * new version id, since guests stores both as the TCPA evidence.
 */
export const TILL_SMS_DISCLOSURE = {
  version: "pos-counter-sms-v1",
  text: "I agree to receive recurring marketing text messages at this number. Msg frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase.",
} as const;

/** Where the consent was captured, in guests' in-store vocabulary. */
export const IN_STORE_SOURCE = "in_store";
