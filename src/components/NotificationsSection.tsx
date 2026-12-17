import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Bell, CheckCircle2, XCircle, Send, MoonStar } from "lucide-react";
import { toast } from "sonner";
import {
  DEFAULT_NOTIF_PREFS,
  ensurePushSubscription,
  fetchNotifPrefs,
  fetchRecentLog,
  pushSupported,
  saveNotifPrefs,
  subscriptionPayload,
  type NotifPrefsRow,
} from "@/lib/notifications/client";
import {
  subscribePush,
  unsubscribePush,
  sendTestNotification,
} from "@/lib/push/subscribe.functions";
import { REMINDER_DESC, REMINDER_LABEL, type ReminderKind } from "@/lib/notifications/copy";
import { isNativeApp } from "@/lib/native-app";
import { localNotifications } from "@/lib/native/sync";
import { NativeRemindersCard } from "@/components/native/NativeRemindersCard";

const KINDS: Array<{ key: keyof NotifPrefsRow; rk: ReminderKind }> = [
  { key: "wind_down", rk: "wind-down" },
  { key: "caffeine_cutoff", rk: "caffeine-cutoff" },
  { key: "bright_light", rk: "bright-light" },
  { key: "shift_start", rk: "shift-start" },
  { key: "shift_end_recovery", rk: "shift-end-recovery" },
  { key: "smart_alarm", rk: "smart-alarm" },
  { key: "calendar", rk: "calendar-prep" },
  { key: "commute", rk: "commute-leave" },
];

// Inside the iPhone app shell Web Push does not exist; the app schedules
// reminders on the phone instead (local notifications). Older app builds
// without that plugin keep the "not available" message below.
export function NotificationsSection({ signedIn }: { signedIn: boolean }) {
  const [nativeReminders, setNativeReminders] = useState(false);
  useEffect(() => setNativeReminders(isNativeApp() && localNotifications() !== null), []);
  return nativeReminders ? (
    <NativeRemindersCard signedIn={signedIn} />
  ) : (
    <WebPushNotificationsSection signedIn={signedIn} />
  );
}

function WebPushNotificationsSection({ signedIn }: { signedIn: boolean }) {
  const qc = useQueryClient();
  // Always render "unsupported" on the first paint so SSR markup and the
  // initial client render match. Real permission is resolved post-mount.
  const [perm, setPerm] = useState<NotificationPermission | "unsupported">("unsupported");
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
    if (typeof window === "undefined" || !pushSupported()) {
      setPerm("unsupported");
    } else {
      setPerm(Notification.permission);
    }
  }, []);
  const supported = hydrated && perm !== "unsupported";

  const subscribeFn = useServerFn(subscribePush);
  const unsubscribeFn = useServerFn(unsubscribePush);
  const testFn = useServerFn(sendTestNotification);

  const { data: prefs = DEFAULT_NOTIF_PREFS } = useQuery({
    queryKey: ["notif-prefs"],
    queryFn: fetchNotifPrefs,
    enabled: signedIn,
  });

  const { data: log = [] } = useQuery({
    queryKey: ["notif-log"],
    queryFn: () => fetchRecentLog(10),
    enabled: signedIn && prefs.enabled,
    refetchInterval: prefs.enabled ? 30_000 : false,
  });

  const save = useMutation({
    mutationFn: saveNotifPrefs,
    onMutate: async (partial) => {
      await qc.cancelQueries({ queryKey: ["notif-prefs"] });
      const prev = qc.getQueryData<NotifPrefsRow>(["notif-prefs"]) ?? prefs;
      qc.setQueryData(["notif-prefs"], { ...prev, ...partial });
      return { prev };
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(["notif-prefs"], ctx.prev);
      toast.error(err instanceof Error ? err.message : "Couldn't save preference.");
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["notif-prefs"] }),
  });

  async function enableEverything() {
    if (!signedIn) {
      toast.error("Sign in to enable reminders across devices.");
      return;
    }
    if (!supported) {
      toast.error("This browser doesn't support push. On iPhone: Share → Add to Home Screen, then re-open.");
      return;
    }
    // Detect-before-request: iOS Safari (non-standalone) and a few other
    // contexts throw NotAllowedError ("not allowed by user agent…") if we
    // call requestPermission() directly. Route those to the friendly panel.
    const { canRequestNotificationPermission } = await import("@/lib/notify");
    const gate = canRequestNotificationPermission();
    if (!gate.ok) {
      if (gate.reason === "denied") setPerm("denied");
      else setPerm("unsupported");
      return;
    }
    try {
      let permission: NotificationPermission;
      try {
        permission = await Notification.requestPermission();
      } catch (permErr) {
        console.error("Notification.requestPermission threw", permErr);
        setPerm("unsupported");
        return;
      }
      setPerm(permission);
      if (permission !== "granted") {
        toast.error("Permission was not granted. You can re-enable in browser settings.");
        return;
      }
      const sub = await ensurePushSubscription();
      if (!sub) {
        toast.error("Couldn't register for push. Try again or check browser settings.");
        return;
      }
      await subscribeFn({ data: subscriptionPayload(sub) });
      await save.mutateAsync({ enabled: true, timezone: DEFAULT_NOTIF_PREFS.timezone });
      toast.success("Smart reminders are on.");
    } catch (err) {
      console.error("enableEverything failed", err);
      toast.error("Couldn't enable reminders on this device.");
    }
  }


  async function disableEverything() {
    try {
      const reg = await navigator.serviceWorker.getRegistration("/sw.js");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await unsubscribeFn({ data: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
      }
      await save.mutateAsync({ enabled: false });
      toast.success("Reminders paused.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't disable reminders.");
    }
  }

  async function sendTest() {
    try {
      const result = await testFn({});
      if (result.sent > 0) toast.success("Test sent — check your notifications.");
      else toast.error("No active push subscription. Enable reminders first.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed.");
    }
  }

  const enabled = !!prefs.enabled && perm === "granted";

  const quietStart = prefs.quiet_start.slice(0, 5);
  const quietEnd = prefs.quiet_end.slice(0, 5);

  return (
    <section className="rounded-2xl border border-border bg-card">
      <header className="flex items-start justify-between gap-3 p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Bell className="h-5 w-5" />
          </span>
          <div>
            <h3 className="text-sm font-semibold">Smart reminders</h3>
            <p className="text-xs text-muted-foreground">
              AI-timed pings around your shifts. Quiet hours and a daily cap keep it polite.
            </p>
          </div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
            enabled
              ? "bg-mint/15 text-mint"
              : "bg-secondary text-muted-foreground"
          }`}
        >
          {enabled ? "ON" : "OFF"}
        </span>
      </header>

      <div className="px-4 pb-4">
        {!hydrated ? (
          <div className="rounded-xl border border-border bg-secondary/40 p-3 text-xs text-muted-foreground">
            Loading reminder settings…
          </div>
        ) : !enabled ? (
          <UnenabledState
            perm={perm}
            supported={supported}
            onEnable={enableEverything}
          />
        ) : (
          <div className="flex gap-2">
            <button
              onClick={sendTest}
              className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-secondary text-sm font-semibold"
            >
              <Send className="h-4 w-4" /> Send test
            </button>
            <button
              onClick={disableEverything}
              className="h-11 rounded-xl bg-destructive/10 px-4 text-sm font-semibold text-destructive"
            >
              Pause
            </button>
          </div>
        )}
      </div>

      {enabled ? (
        <>
          <Divider />
          <div className="divide-y divide-border">
            {KINDS.map(({ key, rk }) => (
              <ToggleRow
                key={rk}
                label={REMINDER_LABEL[rk]}
                desc={REMINDER_DESC[rk]}
                checked={!!prefs[key]}
                onChange={(v) => save.mutate({ [key]: v } as Partial<NotifPrefsRow>)}
              />
            ))}
          </div>

          <Divider />
          <div className="space-y-4 p-4">
            <div>
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <MoonStar className="h-3.5 w-3.5" /> Quiet hours
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Reminders that fall inside this window are skipped, never queued.
              </p>
              <div className="mt-3 flex items-center gap-2">
                <input
                  type="time"
                  value={quietStart}
                  onChange={(e) =>
                    save.mutate({ quiet_start: e.target.value + ":00" })
                  }
                  className="h-11 flex-1 rounded-xl border border-border bg-background px-3 text-sm"
                />
                <span className="text-xs text-muted-foreground">to</span>
                <input
                  type="time"
                  value={quietEnd}
                  onChange={(e) =>
                    save.mutate({ quiet_end: e.target.value + ":00" })
                  }
                  className="h-11 flex-1 rounded-xl border border-border bg-background px-3 text-sm"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Daily cap
                </p>
                <span className="text-sm font-semibold">{prefs.daily_cap}</span>
              </div>
              <input
                type="range"
                aria-label="Daily notification cap"
                min={1}
                max={6}
                value={prefs.daily_cap}
                onChange={(e) => save.mutate({ daily_cap: Number(e.target.value) })}
                className="mt-2 w-full"
              />
              <p className="text-[11px] text-muted-foreground">
                Max number of pings in any 24-hour window.
              </p>
            </div>
          </div>

          <Divider />
          <div className="p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Recent reminders
            </p>
            {log.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Nothing yet — your next reminder will appear here.
              </p>
            ) : (
              <ul className="mt-2 space-y-2">
                {log.map((entry) => (
                  <LogRow key={entry.id} entry={entry} />
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

function detectInstallContext(): {
  iosSafariNoStandalone: boolean;
  browserName: string;
} {
  if (typeof window === "undefined") return { iosSafariNoStandalone: false, browserName: "this browser" };
  const ua = window.navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/.test(ua) && !("MSStream" in window);
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  let browserName = "this browser";
  if (/CriOS|Chrome/.test(ua)) browserName = "Chrome";
  else if (/FxiOS|Firefox/.test(ua)) browserName = "Firefox";
  else if (/EdgiOS|Edg/.test(ua)) browserName = "Edge";
  else if (/Safari/.test(ua)) browserName = "Safari";
  return { iosSafariNoStandalone: isIos && !standalone, browserName };
}

function UnenabledState({
  perm,
  supported,
  onEnable,
}: {
  perm: NotificationPermission | "unsupported";
  supported: boolean;
  onEnable: () => void;
}) {
  const { iosSafariNoStandalone, browserName } = detectInstallContext();

  if (!supported && isNativeApp()) {
    return (
      <div className="rounded-xl border border-border bg-secondary/40 p-3 text-xs leading-relaxed text-muted-foreground">
        <p className="font-semibold text-foreground">Reminders aren't available in the app yet</p>
        <p className="mt-1">Notifications inside the RestPilot app are not supported yet.</p>
      </div>
    );
  }

  if (!supported && iosSafariNoStandalone) {
    return (
      <div className="rounded-xl border border-border bg-secondary/40 p-3 text-xs leading-relaxed text-muted-foreground">
        <p className="font-semibold text-foreground">Add RestPilot to your Home Screen first</p>
        <p className="mt-1">
          iOS only lets web apps send notifications after they're installed as a Home Screen app.
        </p>
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>Tap the Share icon in Safari's toolbar.</li>
          <li>Choose <span className="font-semibold text-foreground">Add to Home Screen</span>.</li>
          <li>Open RestPilot from the new icon, then come back here to enable.</li>
        </ol>
      </div>
    );
  }

  if (!supported) {
    return (
      <div className="rounded-xl border border-border bg-secondary/40 p-3 text-xs leading-relaxed text-muted-foreground">
        <p className="font-semibold text-foreground">Reminders aren't supported in {browserName}</p>
        <p className="mt-1">
          Push notifications require Safari (iOS 16.4+ as a Home Screen app) or a recent
          Chrome/Edge/Firefox on desktop or Android.
        </p>
      </div>
    );
  }

  if (perm === "denied") {
    return (
      <div className="rounded-xl border border-border bg-secondary/40 p-3 text-xs leading-relaxed text-muted-foreground">
        <p className="font-semibold text-foreground">Notifications are blocked for this site</p>
        <p className="mt-1">
          Open your browser settings → Notifications → Allow for RestPilot, then return here and
          tap Enable.
        </p>
        <button
          onClick={onEnable}
          className="mt-3 h-10 w-full rounded-xl bg-primary text-sm font-semibold text-primary-foreground"
        >
          Try enabling again
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={onEnable}
      className="h-11 w-full rounded-xl bg-primary text-sm font-semibold text-primary-foreground"
    >
      Enable smart reminders
    </button>
  );
}

function Divider() {
  return <div className="mx-4 h-px bg-border" />;
}

function ToggleRow(props: {
  label: string;
  desc: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3 p-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold">{props.label}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{props.desc}</p>
      </div>
      <Switch checked={props.checked} onChange={props.onChange} />
    </div>
  );
}

function Switch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
      className={`relative h-7 w-12 shrink-0 rounded-full transition ${
        checked ? "bg-primary" : "bg-secondary"
      }`}
    >
      <span
        className={`absolute top-0.5 h-6 w-6 rounded-full bg-background shadow transition ${
          checked ? "translate-x-5" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

function LogRow({
  entry,
}: {
  entry: {
    kind: string;
    scheduled_for: string;
    sent_at: string | null;
    suppressed_reason: string | null;
    title: string | null;
  };
}) {
  const when = useMemo(() => {
    const d = new Date(entry.scheduled_for);
    return d.toLocaleString([], {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
  }, [entry.scheduled_for]);
  const sent = entry.sent_at !== null;
  return (
    <li className="flex items-start gap-3 rounded-xl bg-secondary/60 p-3">
      <span className={sent ? "text-mint" : "text-muted-foreground"}>
        {sent ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold">
          {labelOf(entry.kind)} · {when}
        </p>
        <p className="truncate text-[11px] text-muted-foreground">
          {sent ? entry.title ?? "Sent" : `Skipped: ${entry.suppressed_reason ?? "unknown"}`}
        </p>
      </div>
    </li>
  );
}

function labelOf(kind: string): string {
  return (REMINDER_LABEL as Record<string, string>)[kind] ?? kind;
}

// Keep unused imports happy when nothing renders; ensures tree-shake doesn't drop them.
void useEffect;
