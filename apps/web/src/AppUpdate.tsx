import { useEffect, useState } from "react";
import { appWorker } from "./pwa";
import { translate } from "./i18n";
import { Button } from "./ui";

export function AppUpdate() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    if (import.meta.env.DEV || !("serviceWorker" in navigator)) return;
    const controller = new AbortController();
    void appWorker()
      .then((registration) => {
        if (controller.signal.aborted) return;
        const observe = () => {
          setWaiting(registration.waiting);
          registration.installing?.addEventListener(
            "statechange",
            () => setWaiting(registration.waiting),
            { signal: controller.signal },
          );
        };
        observe();
        registration.addEventListener("updatefound", observe, {
          signal: controller.signal,
        });
        void registration.update().catch(() => {});
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  if (!waiting) return null;
  return (
    <div className="install-action">
      <p role="status">
        {translate(updating ? "updatingApp" : "appUpdateReady")}
      </p>
      <Button
        type="button"
        disabled={updating}
        onClick={() => {
          const current = location.href;
          const reload = () => {
            clearTimeout(timer);
            setWaiting(null);
            setUpdating(false);
            if (
              location.href === current &&
              !document.querySelector('[role="dialog"]')
            )
              location.reload();
          };
          const timer = setTimeout(() => {
            navigator.serviceWorker.removeEventListener(
              "controllerchange",
              reload,
            );
            setUpdating(false);
          }, 8000);
          navigator.serviceWorker.addEventListener("controllerchange", reload, {
            once: true,
          });
          setUpdating(true);
          waiting.postMessage({ type: "apply-update" });
        }}
      >
        {translate("updateApp")}
      </Button>
    </div>
  );
}
