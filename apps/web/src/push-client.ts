import { api } from "./api";
import { appWorker, appleMobile, standalone } from "./pwa";

const ownerKey = "blind-spot-push-owner";
const deviceKey = "blind-spot-push-device";
const bindingKey = "blind-spot-push-binding";
const badgeSupported = () =>
  standalone() && typeof navigator.setAppBadge === "function";
export const pushSupported = () =>
  window.isSecureContext &&
  "Notification" in window &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  (!appleMobile() || standalone());

export function notificationDevice() {
  const saved = localStorage.getItem(deviceKey);
  if (saved) return saved;
  const next = crypto.randomUUID();
  localStorage.setItem(deviceKey, next);
  return next;
}

export const devicePath = () => "/notifications/" + notificationDevice();
export const hasLocalPush = (uid?: string) => {
  const owner = localStorage.getItem(ownerKey);
  return !!owner && (uid === undefined || owner === uid);
};

export async function clearDevicePush(uid?: string) {
  if (!hasLocalPush(uid)) return;
  localStorage.removeItem(ownerKey);
  const removal = uid
    ? api(devicePath(), "DELETE", undefined, {
        signal: AbortSignal.timeout(3000),
      }).catch(() => {})
    : null;
  await Promise.allSettled([
    caches.delete(bindingKey),
    (async () => {
      const worker = await navigator.serviceWorker.getRegistration("/");
      const subscription = await worker?.pushManager.getSubscription();
      await subscription?.unsubscribe();
      for (const notification of (await worker?.getNotifications()) ?? [])
        notification.close();
    })(),
    removal,
  ]);
}

function appServerKey(publicKey: string) {
  return Uint8Array.from(
    atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")),
    (character) => character.charCodeAt(0),
  );
}

export async function enablePush(uid: string, publicKey: string) {
  if (
    !pushSupported() ||
    (await Notification.requestPermission()) !== "granted"
  )
    return false;
  const worker = await appWorker();
  await navigator.serviceWorker.ready;
  const subscription =
    (await worker.pushManager.getSubscription()) ??
    (await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKey(publicKey),
    }));
  const { endpoint, keys } = subscription.toJSON();
  const binding = crypto.randomUUID();
  try {
    await api(devicePath(), "PUT", {
      subscription: { endpoint, keys },
      binding,
      badge: badgeSupported(),
    });
    await (
      await caches.open(bindingKey)
    ).put("/push-binding", new Response(binding));
    localStorage.setItem(ownerKey, uid);
    return true;
  } catch (error) {
    await Promise.allSettled([
      subscription.unsubscribe(),
      caches.delete(bindingKey),
      api(devicePath(), "DELETE"),
    ]);
    throw error;
  }
}

export async function syncDevicePush(uid: string) {
  if (!hasLocalPush()) return;
  if (!hasLocalPush(uid)) {
    await clearDevicePush();
    return;
  }
  const worker = await navigator.serviceWorker.getRegistration("/");
  const subscription = await worker?.pushManager.getSubscription();
  if (
    !pushSupported() ||
    Notification.permission !== "granted" ||
    !subscription
  ) {
    await clearDevicePush(uid);
    return;
  }
  const device = await api(devicePath());
  if (!device.enabled) await clearDevicePush(uid);
  else {
    const binding = await (
      await caches.open(bindingKey)
    ).match("/push-binding");
    const confirmed = await binding?.text();
    if (confirmed) {
      const { endpoint, keys } = subscription.toJSON();
      if (
        device.endpoint !== endpoint ||
        Boolean(device.badge) !== badgeSupported()
      )
        await api(devicePath(), "PUT", {
          subscription: { endpoint, keys },
          binding: confirmed,
          badge: badgeSupported(),
        });
    }
  }
}

export async function devicePushActive(
  uid: string,
  expectedEndpoint: string | null,
) {
  if (
    !hasLocalPush(uid) ||
    !pushSupported() ||
    Notification.permission !== "granted"
  )
    return false;
  const worker = await navigator.serviceWorker.getRegistration("/");
  const subscription = await worker?.pushManager.getSubscription();
  const binding = await (await caches.open(bindingKey)).match("/push-binding");
  return (
    !!expectedEndpoint &&
    subscription?.endpoint === expectedEndpoint &&
    !!binding
  );
}
