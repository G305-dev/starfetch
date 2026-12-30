/** Status text from A6/A7 contract 0.6.0. */
export const A67_DELIVERY_LABELS: Readonly<Record<string,string>> = Object.freeze({
  "QUEUED": "Queued",
  "SENDING": "Sending",
  "ACCEPTED": "Accepted by mail server (not a delivery confirmation)",
  "DELIVERED": "Delivered to inbox",
  "READ": "Read",
  "RETRYING": "Retry scheduled",
  "FAILED": "Failed",
  "SUPPRESSED": "Suppressed (not eligible at send time)",
  "CANCELLED": "Cancelled",
  "UNCERTAIN": "Outcome unknown (needs review; never retried automatically)"
});
