/**
 * Automatic delivery quote for the storefront checkout (audit 2026-11-18 pos
 * P2-12). The customer used to tap "Check delivery & get a quote" after typing
 * the address; now the quote is requested on its own once the street and ZIP
 * look complete, after a short pause in typing (debounced), and a stale answer
 * for an address the customer has since changed is dropped.
 *
 * The pure parts (`autoQuoteKey`, `createAutoQuoter`) are unit-tested with fake
 * timers; `useAutoDeliveryQuote` is the thin React wrapper the checkout uses.
 */
"use client";

import { useEffect, useRef, useState } from "react";
import type { DeliveryAddress } from "@/lib/db";
import type { DeliveryQuoteResult } from "./use-shop-checkout";

/** Pause after the last keystroke before quoting. */
export const AUTO_QUOTE_DEBOUNCE_MS = 700;

/** Street has some text and the ZIP is complete (US: 5 or 5+4 digits). */
export function isQuotableAddress(a: DeliveryAddress): boolean {
  const street = a.line1.trim();
  if (street.length < 3 || !/[a-z]/i.test(street)) return false;
  const zip = a.postal_code.trim();
  if ((a.country || "US").toUpperCase() === "US") {
    return /^\d{5}(-\d{4})?$/.test(zip);
  }
  return zip.length >= 3;
}

/**
 * Identity of a quote request: a new key means a new quote is needed. Null when
 * there is nothing to quote yet (partial address, or delivery not chosen).
 */
export function autoQuoteKey(input: {
  enabled: boolean;
  address: DeliveryAddress;
  subtotalCents: number;
  scheduledFor?: string;
}): string | null {
  if (!input.enabled || !isQuotableAddress(input.address)) return null;
  const a = input.address;
  return JSON.stringify([
    a.line1.trim().toLowerCase(),
    a.city.trim().toLowerCase(),
    a.region.trim().toLowerCase(),
    a.postal_code.trim(),
    input.subtotalCents,
    input.scheduledFor ?? "asap",
  ]);
}

/**
 * Debounces quote requests by key. `update(key)` cancels any pending request
 * and, for a non-null key, schedules one after `delayMs`. Only the answer to
 * the latest key is delivered to `onResult`.
 */
export function createAutoQuoter<T>(opts: {
  delayMs: number;
  fetchQuote: () => Promise<T>;
  onStart?: () => void;
  onResult: (result: T) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;
  let current: string | null = null;
  return {
    update(key: string | null): void {
      if (key === current) return;
      current = key;
      seq += 1;
      if (timer) clearTimeout(timer);
      timer = null;
      if (key === null) return;
      const mine = seq;
      timer = setTimeout(() => {
        timer = null;
        opts.onStart?.();
        void opts.fetchQuote().then(
          (result) => {
            if (mine === seq) opts.onResult(result);
          },
          () => undefined,
        );
      }, opts.delayMs);
    },
    cancel(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      current = null;
      seq += 1;
    },
  };
}

/**
 * The checkout's delivery quote, fetched automatically. `requestQuote` is the
 * checkout hook's `quoteDelivery` bound to the current address; it returns null
 * (and sets the checkout error) when the address can't be served.
 */
export function useAutoDeliveryQuote(input: {
  enabled: boolean;
  address: DeliveryAddress;
  subtotalCents: number;
  scheduledFor?: string;
  requestQuote: () => Promise<DeliveryQuoteResult | null>;
}) {
  const [quote, setQuote] = useState<DeliveryQuoteResult | null>(null);
  const [quoting, setQuoting] = useState(false);
  const requestRef = useRef(input.requestQuote);
  requestRef.current = input.requestQuote;

  const quoterRef = useRef<ReturnType<
    typeof createAutoQuoter<DeliveryQuoteResult | null>
  > | null>(null);
  if (!quoterRef.current) {
    quoterRef.current = createAutoQuoter<DeliveryQuoteResult | null>({
      delayMs: AUTO_QUOTE_DEBOUNCE_MS,
      fetchQuote: () => requestRef.current(),
      onStart: () => setQuoting(true),
      onResult: (q) => {
        setQuote(q);
        setQuoting(false);
      },
    });
  }

  const key = autoQuoteKey(input);
  useEffect(() => {
    setQuote(null);
    setQuoting(false);
    quoterRef.current?.update(key);
  }, [key]);
  useEffect(() => () => quoterRef.current?.cancel(), []);

  return { quote, setQuote, quoting };
}
