import { Download, Share } from "lucide-react";
import { useEffect, useState } from "react";
import { translate } from "./i18n";

type InstallPrompt = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};
let prompt: InstallPrompt | undefined;
let installed = false;
const refresh = () => window.dispatchEvent(new Event("blind-spot-install"));
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  prompt = event as InstallPrompt;
  refresh();
});
window.addEventListener("appinstalled", () => {
  installed = true;
  prompt = undefined;
  refresh();
});
export const standalone = () =>
  matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
export const appleMobile = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let registration: Promise<ServiceWorkerRegistration> | undefined;
export function appWorker() {
  return (registration ??= navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .catch((error) => {
      registration = undefined;
      throw error;
    }));
}

export function startAppWorker() {
  if (import.meta.env.DEV || !("serviceWorker" in navigator)) return;
  const register = () => {
    void appWorker().catch(() => {});
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

export function OfflineNotice() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online ? null : (
    <p className="banner" role="status">
      {translate("offlineWorkspace")}
    </p>
  );
}

export function InstallApp({ settings = false }: { settings?: boolean }) {
  const [open, setOpen] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem("blind-spot-install-dismissed") === "true",
  );
  const [, redraw] = useState(0);
  useEffect(() => {
    const change = () => redraw((n) => n + 1);
    window.addEventListener("blind-spot-install", change);
    return () => window.removeEventListener("blind-spot-install", change);
  }, []);
  useEffect(() => {
    if (!settings || import.meta.env.DEV || !("serviceWorker" in navigator))
      return;
    const controller = new AbortController();
    void appWorker()
      .then((worker) => {
        if (controller.signal.aborted) return;
        setWaiting(!!worker.waiting);
        worker.addEventListener(
          "updatefound",
          () => {
            worker.installing?.addEventListener(
              "statechange",
              () => {
                setWaiting(!!worker.waiting);
              },
              { signal: controller.signal },
            );
          },
          { signal: controller.signal },
        );
      })
      .catch(() => {});
    return () => controller.abort();
  }, [settings]);
  const hide = standalone() || installed || (!settings && dismissed);
  if (hide)
    return waiting ? <p role="status">{translate("appUpdate")}</p> : null;
  const embedded = /FBAN|FBAV|Instagram|Line\/|MicroMessenger|; wv\)/i.test(
    navigator.userAgent,
  );
  return (
    <div className="install-action">
      <button
        type="button"
        className="button"
        aria-expanded={open}
        onClick={async () => {
          const native = prompt;
          if (!native) {
            setOpen(!open);
            return;
          }
          prompt = undefined;
          try {
            await native.prompt();
            if ((await native.userChoice).outcome === "accepted")
              installed = true;
            else setOpen(true);
          } catch {
            setOpen(true);
          }
          refresh();
        }}
      >
        <Download size={16} /> {translate("installApp")}
      </button>
      {open && (
        <div>
          {embedded ? (
            <p>{translate("installBrowser")}</p>
          ) : appleMobile() ? (
            <ol>
              <li>
                <Share size={15} /> {translate("installShare")}
              </li>
              <li>{translate("installHome")}</li>
              <li>{translate("installConfirm")}</li>
            </ol>
          ) : (
            <p>{translate("installMenu")}</p>
          )}
          <button
            type="button"
            className="button"
            onClick={() => {
              localStorage.setItem("blind-spot-install-dismissed", "true");
              setDismissed(true);
              setOpen(false);
            }}
          >
            {translate("dismiss")}
          </button>
        </div>
      )}
      {waiting && <p role="status">{translate("appUpdate")}</p>}
    </div>
  );
}
