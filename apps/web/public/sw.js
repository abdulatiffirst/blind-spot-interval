/* global self, caches, clients, fetch */
const shell = "blind-spot-offline-1";
const binding = "blind-spot-push-binding";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(shell).then((cache) => cache.add("/offline.html")),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("blind-spot-offline-") && name !== shell)
          await caches.delete(name);
      }
      await clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "apply-update" && event.source?.type === "window")
    event.waitUntil(self.skipWaiting());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.mode !== "navigate" ||
    url.origin !== self.location.origin ||
    !["/", "/privacy", "/terms", "/support"].includes(url.pathname)
  )
    return;
  event.respondWith(
    fetch(event.request).catch(() =>
      caches.open(shell).then((cache) => cache.match("/offline.html")),
    ),
  );
});

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const data = event.data?.json();
      if (!data || typeof data.binding !== "string") return;
      const owner = await (await caches.open(binding)).match("/push-binding");
      if ((await owner?.text()) !== data.binding) return;
      await self.registration.showNotification(data.title, {
        body: data.body,
        tag: data.tag,
        icon: "/app-192.png",
        data: { path: data.path, binding: data.binding },
      });
      if (
        Number.isSafeInteger(data.badgeCount) &&
        data.badgeCount >= 0 &&
        self.navigator.setAppBadge
      ) {
        const windows = await clients.matchAll({ type: "window" });
        if (!windows.some((client) => client.visibilityState === "visible")) {
          const current = await (
            await caches.open(binding)
          ).match("/push-binding");
          if ((await current?.text()) === data.binding)
            await self.navigator.setAppBadge(data.badgeCount).catch(() => {});
        }
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const owner = await (await caches.open(binding)).match("/push-binding");
      if ((await owner?.text()) !== event.notification.data.binding) return;
      const url = new URL(event.notification.data.path, self.location.origin);
      if (url.origin !== self.location.origin || url.pathname !== "/") return;
      const windows = await clients.matchAll({ type: "window" });
      const existing = windows.find((client) => client.url === url.href);
      if (existing) {
        await existing.focus();
        return;
      }
      await clients.openWindow(url.href);
    })(),
  );
});
