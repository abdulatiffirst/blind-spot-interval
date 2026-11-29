import { useEffect, useState } from "react";
import {
  advanceOptions,
  pushDefaults,
  type PushPreferences,
} from "../../../packages/shared/src/push";
import { api } from "./api";
import { translate } from "./i18n";
import { appleMobile, standalone } from "./pwa";
import {
  clearDevicePush,
  devicePath,
  devicePushActive,
  enablePush,
  hasLocalPush,
  pushSupported,
} from "./push-client";

type Remote = {
  publicKey: string | null;
  endpoint: string | null;
  enabled: boolean;
  preferences: PushPreferences;
};

export function NotificationSettings({
  uid,
  onboarding = false,
}: {
  uid: string;
  onboarding?: boolean;
}) {
  const [remote, setRemote] = useState<Remote>();
  const [enabled, setEnabled] = useState(false);
  const [preferences, setPreferences] = useState(pushDefaults);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const supported = pushSupported();
  useEffect(() => {
    const dismissed =
      localStorage.getItem("blind-spot-notifications-later:" + uid) === "true";
    setDismissed(dismissed);
    if (
      !supported ||
      (onboarding && (!standalone() || dismissed || hasLocalPush(uid)))
    )
      return;
    const controller = new AbortController();
    void api(devicePath(), "GET", undefined, { signal: controller.signal })
      .then(async (value: Remote) => {
        const active =
          value.enabled && (await devicePushActive(uid, value.endpoint));
        if (controller.signal.aborted) return;
        setRemote(value);
        setPreferences(value.preferences);
        setEnabled(active);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setStatus(translate("notificationError"));
      });
    return () => controller.abort();
  }, [uid, supported, onboarding]);
  async function action(work: () => Promise<void>) {
    setStatus("");
    setBusy(true);
    try {
      await work();
    } catch {
      setStatus(translate("notificationError"));
    } finally {
      setBusy(false);
    }
  }
  async function enable() {
    if (!remote?.publicKey) return;
    await action(async () => {
      const active = await enablePush(uid, remote.publicKey!);
      setEnabled(active);
      setStatus(
        translate(active ? "notificationsEnabled" : "notificationPermission"),
      );
    });
  }
  const denied = supported && Notification.permission === "denied";
  if (onboarding && (dismissed || !remote?.publicKey || (denied && !status)))
    return null;
  if (onboarding && enabled && !status) return null;
  const flags = [
    ["atReview", "notifyAtReview"],
    ["overdue", "notifyOverdue"],
    ["summary", "notifySummary"],
    ["showTitles", "notifyTitles"],
  ] as const;
  const times = [
    ["summaryTime", "notifySummaryTime"],
    ["quietStart", "notifyQuietStart"],
    ["quietEnd", "notifyQuietEnd"],
  ] as const;
  return (
    <section className="settings-card" aria-label={translate("notifications")}>
      <h2>{translate(onboarding ? "neverMissReview" : "notifications")}</h2>
      {onboarding && <p>{translate("notificationIntro")}</p>}
      {!supported && (
        <p>
          {translate(
            appleMobile() && !standalone()
              ? "notificationInstallFirst"
              : "notificationUnsupported",
          )}
        </p>
      )}
      {supported && !remote?.publicKey && !onboarding && (
        <p>{translate("notificationUnavailable")}</p>
      )}
      {denied && <p>{translate("notificationPermission")}</p>}
      {status && <p role="status">{status}</p>}
      {enabled && !onboarding && <p>{translate("notificationsEnabled")}</p>}
      {supported && remote?.publicKey && !denied && !enabled && (
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={() => void enable()}
        >
          {translate("enableNotifications")}
        </button>
      )}
      {onboarding && !enabled && (
        <button
          type="button"
          className="button"
          onClick={() => {
            localStorage.setItem(
              "blind-spot-notifications-later:" + uid,
              "true",
            );
            setDismissed(true);
          }}
        >
          {translate("notificationsLater")}
        </button>
      )}
      {!onboarding && (enabled || hasLocalPush(uid)) && (
        <div className="form-actions">
          {enabled && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  await api(devicePath() + "/test", "POST");
                  setStatus(translate("notificationTestSent"));
                })
              }
            >
              {translate("notificationTest")}
            </button>
          )}
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() =>
              void action(async () => {
                await clearDevicePush(uid);
                setEnabled(false);
              })
            }
          >
            {translate("disableNotifications")}
          </button>
        </div>
      )}
      {!onboarding && remote?.publicKey && (
        <details>
          <summary>{translate("notificationOptions")}</summary>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void action(async () => {
                await api("/notification-preferences", "PATCH", preferences);
                setStatus(translate("prefsSaved"));
              });
            }}
          >
            {flags.map(([field, label]) => (
              <label className="notification-check" key={field}>
                <input
                  type="checkbox"
                  checked={preferences[field]}
                  onChange={(event) =>
                    setPreferences({
                      ...preferences,
                      [field]: event.target.checked,
                    })
                  }
                />
                {translate(label)}
              </label>
            ))}
            <label>
              {translate("notifyAdvance")}
              <select
                value={preferences.advance}
                onChange={(event) =>
                  setPreferences({
                    ...preferences,
                    advance: Number(
                      event.target.value,
                    ) as PushPreferences["advance"],
                  })
                }
              >
                {advanceOptions.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes
                      ? translate("notifyMinutes", { minutes })
                      : translate("notifyOff")}
                  </option>
                ))}
              </select>
            </label>
            {times.map(([field, label]) => (
              <label key={field}>
                {translate(label)}
                <input
                  type="time"
                  required
                  value={preferences[field]}
                  onChange={(event) =>
                    setPreferences({
                      ...preferences,
                      [field]: event.target.value,
                    })
                  }
                />
              </label>
            ))}
            <button type="submit" className="button" disabled={busy}>
              {translate("savePrefs")}
            </button>
          </form>
        </details>
      )}
    </section>
  );
}
