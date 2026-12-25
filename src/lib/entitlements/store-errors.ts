/** The database change of docs/storekit is not applied yet: Apple purchases stay off, everything else works. */
export class StoreNotReadyError extends Error {
  constructor() {
    super("The App Store tables are not installed (docs/storekit is not applied)");
    this.name = "StoreNotReadyError";
  }
}

export function isStoreNotReady(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "StoreNotReadyError";
}

/** PostgREST / Postgres errors meaning "that table or function does not exist". */
export function isMissingRelationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === "42P01" || e.code === "42883" || e.code === "PGRST205" || e.code === "PGRST202")
    return true;
  return (
    typeof e.message === "string" &&
    /(relation|table|function) .*(does not exist|not find|schema cache)/i.test(e.message)
  );
}
