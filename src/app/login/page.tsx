import { SignInForm } from "@/components/auth/sign-in-form";
import { safeRedirectPath } from "@/lib/auth/safe-redirect";

/**
 * Tenant app login (/admin, /terminal, /kitchen). Email magic-link primary, with
 * optional password. After login, role/tenant are resolved from the session's
 * memberships in each gated route's server guard (a chooser appears at
 * /login/choose when the user belongs to multiple tenants). In simulated mode
 * the form shows a "simulated auth" notice and a Continue button.
 */
export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect?: string; error?: string }>;
}) {
  const { redirect, error } = await searchParams;
  const dest = safeRedirectPath(redirect, "/admin");
  return (
    <>
      <SignInForm
        redirect={dest}
        heading="Sign in"
        subheading={
          error === "link_invalid"
            ? "That sign-in link was invalid, expired, or opened in a different browser. Request a new one here; you'll land where the link was going."
            : error === "link_other_account"
              ? "That link is for a different account than the one signed in on this browser, so we kept you signed in. To use it, sign out below, then open the link again."
              : "Pizzeria staff sign-in."
        }
      />
      {error === "link_other_account" ? (
        <form
          action={`/auth/signout?redirect=${encodeURIComponent(
            `/login?redirect=${encodeURIComponent(dest)}`,
          )}`}
          method="post"
          className="mx-auto mt-4 max-w-sm px-4 text-center"
        >
          <button type="submit" className="text-sm underline">
            Sign out of the current account
          </button>
        </form>
      ) : null}
      <p className="mx-auto mt-4 max-w-sm px-4 text-center text-sm text-muted-foreground">
        Signed up a business and lost the link to claim it?{" "}
        <a href="/signup/claim" className="underline">
          Resend the claim email
        </a>
        .
      </p>
    </>
  );
}
