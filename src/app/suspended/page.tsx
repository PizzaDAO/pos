import type { Metadata } from "next";

export const metadata: Metadata = { title: "Business suspended" };

/**
 * Shown to staff of a business the platform suspended or cancelled (audit
 * 2026-11-18 pos P1-8): its back office, till and kitchen are closed, and an
 * empty back office would look like a bug.
 */
export default function SuspendedPage() {
  return (
    <main
      id="main-content"
      className="mx-auto mt-24 w-full max-w-md rounded-lg border p-6 text-center"
    >
      <h1 className="mb-2 text-xl font-semibold">This business is suspended</h1>
      <p className="mb-4 text-sm text-muted-foreground">
        The back office, till, kitchen display and online store are turned off
        for now. Contact support to find out why and to get it reactivated.
      </p>
      <form action="/auth/signout?redirect=/login" method="post">
        <button className="h-11 rounded-md border px-4 text-sm">
          Sign out
        </button>
      </form>
    </main>
  );
}
