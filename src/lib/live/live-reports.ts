/**
 * The numbers of the talks that have ended (times, lengths, codes; never a word), kept on the device until
 * the server has them. A talk often ends because the app is being left, and what is sent in that moment may
 * never arrive: it is sent again the next time the Companion is on the screen. The server keeps a report
 * once, however often it comes (its `row`).
 */
const KEY = "restpilot.liveReports";
const MOST = 20;
const DAYS_MS = 7 * 24 * 3_600_000;

type Entry = { user: string; at: number; row: string; body: string };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const read = (s: Store): Entry[] => {
  try {
    const all = JSON.parse(s.getItem(KEY) ?? "[]") as Entry[];
    return Array.isArray(all) ? all.filter((e) => e?.row && Date.now() - e.at < DAYS_MS) : [];
  } catch {
    return [];
  }
};
const write = (s: Store, all: Entry[]) => {
  try {
    if (all.length) s.setItem(KEY, JSON.stringify(all.slice(-MOST)));
    else s.removeItem(KEY);
  } catch {
    /* no room: it is still sent once */
  }
};

/** `put` answers with the status of the server, and throws when nothing came back. */
export class LiveReports {
  private sending = new Set<string>();
  constructor(
    private readonly store: Store,
    private readonly put: (body: string) => Promise<number>,
  ) {}

  /** Kept and sent in this very moment: the page may be going away. */
  add(user: string, report: Record<string, unknown>): Promise<void> {
    const row = crypto.randomUUID();
    const entry = { user, at: Date.now(), row, body: JSON.stringify({ ...report, row }) };
    write(this.store, [...read(this.store), entry]);
    return this.send(entry);
  }

  /** What has not arrived so far, of the account that is signed in now. */
  async flush(user: string): Promise<void> {
    for (const e of read(this.store)) if (e.user === user) await this.send(e);
  }

  get waiting(): number {
    return read(this.store).length;
  }

  private async send(e: Entry): Promise<void> {
    if (this.sending.has(e.row)) return;
    this.sending.add(e.row);
    try {
      const status = await this.put(e.body);
      // Not signed in properly, asked to wait, or the server is in trouble: later. Anything else is final.
      if (status === 401 || status === 408 || status === 429 || status >= 500) return;
      write(
        this.store,
        read(this.store).filter((x) => x.row !== e.row),
      );
    } catch {
      /* later */
    } finally {
      this.sending.delete(e.row);
    }
  }
}
