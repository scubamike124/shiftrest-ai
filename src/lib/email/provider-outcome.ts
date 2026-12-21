// Pure decisions about what the email provider's answer means. No imports, so they are
// unit-testable offline (tests/auth-email-diagnostics.test.ts).

/** A 2xx whose body says success:false is a rejection, not a delivery. */
export function isProviderRejection(resp: unknown): boolean {
  return !!resp && typeof resp === "object" && (resp as { success?: unknown }).success === false;
}

// 429: rate limited. Uses EmailAPIError.status when available, else the message text.
export function isRateLimited(error: unknown): boolean {
  if (error && typeof error === "object" && "status" in error) {
    return (error as { status: number }).status === 429;
  }
  return error instanceof Error && error.message.includes("429");
}

// 403: a permanent configuration/authorization failure (e.g. sender domain not verified).
export function isForbidden(error: unknown): boolean {
  if (error && typeof error === "object" && "status" in error) {
    return (error as { status: number }).status === 403;
  }
  return error instanceof Error && error.message.includes("403");
}

export type ProviderFailureAction = "cooldown" | "dead_letter" | "retry";

/** What the dispatcher does with a failed send: pause (429), DLQ at once (403), else bounded retry. */
export function providerFailureAction(error: unknown): ProviderFailureAction {
  if (isRateLimited(error)) return "cooldown";
  if (isForbidden(error)) return "dead_letter";
  return "retry";
}
