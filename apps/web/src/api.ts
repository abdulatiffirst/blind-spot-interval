import { usesFirebase, usesSupabase } from "./auth-mode";
import { authToken, logout } from "./supabase-auth";
import type { User } from "firebase/auth";
let csrf = "";
export const setCsrf = (value: string) => {
  csrf = value;
};
export async function api(
  path: string,
  method = "GET",
  body?: unknown,
  {
    user,
    signal,
    idempotencyKey,
  }: { user?: User; signal?: AbortSignal; idempotencyKey?: string } = {},
) {
  if (usesSupabase && path === "/auth/logout") {
    await logout();
    return { ok: true };
  }
  const token = usesSupabase ? await authToken(user) : null;
  if (usesSupabase && !token)
    throw Object.assign(new Error("Sign in to continue"), { status: 401 });
  const r = await fetch("/api/v1" + path, {
    method,
    signal,
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(usesSupabase
        ? { authorization: `Bearer ${token}` }
        : { "x-csrf-token": csrf }),
      ...(method === "POST"
        ? { "idempotency-key": idempotencyKey ?? crypto.randomUUID() }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await r.json();
  if (!r.ok)
    throw Object.assign(new Error(value.error ?? "Request failed"), {
      status: r.status,
    });
  return value;
}

export async function connectCalendar() {
  if (usesSupabase) {
    const result = await api("/calendar/connect-url");
    location.assign(result.url);
    return;
  }
  if (!usesFirebase) {
    location.assign("/api/v1/calendar/connect");
    return;
  }
  const result = await api("/calendar/connect-url");
  location.assign(result.url);
}
