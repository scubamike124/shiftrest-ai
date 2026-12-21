// A bounded wait for one auth request. No imports, so it is unit-testable offline.
//
// supabase-js has no request timeout, so a sign-up the network or the email hook never answers
// leaves the customer on a spinner for ever. This turns that into an answer after `ms`. It does
// NOT cancel the request and it never retries: the customer decides whether to resend.

export const AUTH_REQUEST_TIMEOUT_MS = 20_000;

export class AuthTimeoutError extends Error {
  readonly code = "client_timeout";
  constructor(ms: number) {
    super(`The request did not finish within ${Math.round(ms / 1000)} seconds`);
    this.name = "AuthTimeoutError";
  }
}

export function withAuthTimeout<T>(
  work: PromiseLike<T>,
  ms: number = AUTH_REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthTimeoutError(ms)), ms);
    Promise.resolve(work).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
