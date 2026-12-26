// An ordinary customer: no live voice, and an AI allowance (window.__left units of 15,000).
export const hasLiveVoice = async () => false;
export const getAIAllowanceFn = async () => {
  const left = (window as unknown as { __left?: number }).__left ?? 12_000;
  return {
    unlimited: false,
    role: null,
    plan: "capped",
    remaining: left,
    cap: 15_000,
    windowHours: 24,
    nextFreeAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    nextFreeUnits: 700,
    state: left === 0 ? "exhausted" : left <= 3000 ? "low" : "ok",
    checkedAt: new Date().toISOString(),
  };
};
