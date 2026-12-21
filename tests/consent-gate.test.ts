// The AI-permission step in front of the mic (src/lib/companion/consent-gate.ts): which
// message a spent tap shows, when the mic may open, and the one retry of the mount load.
// Rules only, with a fake consent state; not a phone test.
//
//   bun test tests/consent-gate.test.ts
import { describe, expect, test } from "bun:test";
import {
  CONSENT_CHECK_FAILED_MESSAGE,
  CONSENT_DENIED_MESSAGE,
  CONSENT_PRELOAD_RETRY_MS,
  CONSENT_TAP_AGAIN_MESSAGE,
  consentTapOutcome,
  mayOpenMic,
  preloadConsent,
  type ConsentStatus,
} from "../src/lib/companion/consent-gate";

describe("consentTapOutcome (what a tap that was spent on the permission check says)", () => {
  test("granted after the check: tap again", () => {
    expect(consentTapOutcome(true, "granted")).toEqual({ kind: "tap_again", message: CONSENT_TAP_AGAIN_MESSAGE });
  });
  test("user said no (dialog refused): denied", () => {
    expect(consentTapOutcome(false, "denied")).toEqual({ kind: "denied", message: CONSENT_DENIED_MESSAGE });
  });
  test("status says denied even if the call returned true: denied", () => {
    expect(consentTapOutcome(true, "denied").kind).toBe("denied");
  });
  test("load failed (status unknown): NOT the tap-again hint, a connection message instead", () => {
    const o = consentTapOutcome(true, "unknown");
    expect(o).toEqual({ kind: "check_failed", message: CONSENT_CHECK_FAILED_MESSAGE });
    expect(o.message).not.toBe(CONSENT_TAP_AGAIN_MESSAGE);
  });
  test("signed out is not a reason to say tap again either", () => {
    expect(consentTapOutcome(true, "signed_out").kind).toBe("check_failed");
  });
});

describe("mayOpenMic", () => {
  test("only when granted", () => {
    const all: ConsentStatus[] = ["unknown", "granted", "denied", "signed_out"];
    expect(all.filter(mayOpenMic)).toEqual(["granted"]);
  });
});

describe("preloadConsent (mount load, one retry on failure)", () => {
  const run = async (statuses: ConsentStatus[], cancelAfterFirst = false) => {
    let calls = 0;
    const waits: number[] = [];
    let cancelled = false;
    const result = await preloadConsent(
      async () => {
        const status = statuses[Math.min(calls++, statuses.length - 1)];
        if (cancelAfterFirst) cancelled = true;
        return { status };
      },
      async (ms) => void waits.push(ms),
      () => cancelled,
    );
    return { result, calls, waits };
  };
  test("granted first time: one load, no wait", async () => {
    expect(await run(["granted"])).toEqual({ result: "granted", calls: 1, waits: [] });
  });
  test("denied is an answer, not a failure: no retry", async () => {
    expect(await run(["denied"])).toEqual({ result: "denied", calls: 1, waits: [] });
  });
  test("load failure then success: retried once after the pause", async () => {
    expect(await run(["unknown", "granted"])).toEqual({ result: "granted", calls: 2, waits: [CONSENT_PRELOAD_RETRY_MS] });
  });
  test("load failure twice: stops after one retry, stays unknown", async () => {
    expect(await run(["unknown"])).toEqual({ result: "unknown", calls: 2, waits: [CONSENT_PRELOAD_RETRY_MS] });
  });
  test("page left before the retry: no second load", async () => {
    expect((await run(["unknown"], true)).calls).toBe(1);
  });
});
