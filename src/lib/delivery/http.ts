/**
 * Customer-facing HTTP answers for a failed delivery quote (audit 2026-11-18
 * pos P2-6). Shared by the public quote route and order intake so neither ever
 * returns a provider's error text: an out-of-zone address keeps its own
 * customer message (422), and anything else (a DoorDash 4xx/5xx, a timeout, no
 * provider) is logged with its detail and answered "Delivery is unavailable
 * right now."
 */
import { NextResponse } from "next/server";
import { captureError, type ErrorContext } from "@/lib/observability";
import {
  DELIVERY_UNAVAILABLE_MESSAGE,
  UpstreamTimeoutError,
} from "@/lib/net/timeout";
import { DeliveryUnavailableError } from "./errors";
import { DoorDashApiError } from "./providers/doordash-drive";

export function deliveryQuoteFailure(
  err: unknown,
  context: ErrorContext,
): NextResponse {
  if (err instanceof DeliveryUnavailableError) {
    return NextResponse.json(
      { error: err.message, deliverable: false },
      { status: 422 },
    );
  }
  captureError(err, {
    ...context,
    ...(err instanceof DoorDashApiError
      ? { providerStatus: err.status, providerBody: err.body.slice(0, 500) }
      : {}),
  });
  // A provider that did not answer in time (audit P1-7) is a 503; any other
  // provider failure a 502. Same customer copy either way.
  return NextResponse.json(
    { error: DELIVERY_UNAVAILABLE_MESSAGE, deliverable: false },
    { status: err instanceof UpstreamTimeoutError ? 503 : 502 },
  );
}
