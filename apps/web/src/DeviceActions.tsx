import { Share2 } from "lucide-react";
import { useEffect, useState } from "react";
import { translate } from "./i18n";
import { Button } from "./ui";

export function ShareLink({
  url,
  label,
  compact = false,
}: {
  url: string;
  label: string;
  compact?: boolean;
}) {
  const [status, setStatus] = useState("");
  const [manual, setManual] = useState(false);
  return (
    <span className="share-action">
      <Button
        type="button"
        className={compact ? "icon-button" : undefined}
        aria-label={label}
        title={compact ? label : undefined}
        onClick={async () => {
          setStatus("");
          setManual(false);
          if (
            navigator.share &&
            (!navigator.canShare || navigator.canShare({ url }))
          ) {
            try {
              await navigator.share({ url });
              return;
            } catch (error) {
              if ((error as DOMException).name === "AbortError") return;
            }
          }
          try {
            await navigator.clipboard.writeText(url);
            setStatus(translate("linkCopied"));
          } catch {
            setManual(true);
          }
        }}
      >
        <Share2 size={16} aria-hidden="true" /> {!compact && label}
      </Button>
      {status && <small role="status">{status}</small>}
      {manual && (
        <input
          readOnly
          value={url}
          aria-label={translate("copyLink")}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </span>
  );
}

export function ReviewWakeLock() {
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let closed = false;
    let pending = false;
    let lock: WakeLockSentinel | undefined;
    const request = async () => {
      if (
        closed ||
        pending ||
        document.visibilityState !== "visible" ||
        (lock && !lock.released)
      )
        return;
      pending = true;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (closed || document.visibilityState !== "visible") {
          await next.release();
          return;
        }
        lock = next;
        setActive(true);
        next.addEventListener(
          "release",
          () => {
            if (!closed) setActive(false);
          },
          { once: true },
        );
      } catch {
        if (!closed) setActive(false);
      } finally {
        pending = false;
      }
    };
    const release = () => {
      void lock?.release().catch(() => {});
    };
    const visibility = () => {
      if (document.visibilityState === "visible") void request();
      else release();
    };
    void request();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", release);
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [enabled]);
  if (!("wakeLock" in navigator)) return null;
  return (
    <div className="wake-action">
      <Button
        type="button"
        aria-pressed={enabled}
        onClick={() => {
          if (enabled) setActive(false);
          setEnabled(!enabled);
        }}
      >
        {translate("keepScreenOn")}
      </Button>
      {enabled && (
        <small role="status">
          {translate(active ? "screenKeptOn" : "screenLockUnavailable")}
        </small>
      )}
    </div>
  );
}
