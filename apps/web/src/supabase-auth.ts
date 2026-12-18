import { usesSupabase } from "./auth-mode";
import type { User } from "firebase/auth";

type SupabaseUser = {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
};
type StoredSession = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  user: SupabaseUser;
};
export type AuthIdentity = User;
const storageKey = "blind-spot-supabase-session";
const verifierKey = "blind-spot-supabase-pkce-verifier";
let refreshInFlight: Promise<StoredSession | null> | undefined;

function config() {
  const url = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, "");
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key)
    throw new Error("Supabase public configuration is missing.");
  return { url, key };
}
function readSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const value = JSON.parse(raw) as StoredSession;
    if (
      !value.access_token ||
      !value.refresh_token ||
      !value.user?.id ||
      !Number.isFinite(value.expires_at)
    )
      return null;
    return value;
  } catch {
    return null;
  }
}
function writeSession(session: StoredSession | null) {
  if (session) localStorage.setItem(storageKey, JSON.stringify(session));
  else localStorage.removeItem(storageKey);
  window.dispatchEvent(new Event("bsi-supabase-auth"));
}
function asIdentity(user: SupabaseUser): AuthIdentity {
  return {
    uid: user.id,
    email: user.email ?? null,
    displayName:
      String(user.user_metadata?.full_name ?? user.user_metadata?.name ?? "") ||
      null,
    getIdToken: authToken,
  } as unknown as AuthIdentity;
}
async function request<T>(
  path: string,
  body?: unknown,
  accessToken?: string,
): Promise<T> {
  const { url, key } = config();
  const response = await fetch(`${url}/auth/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      apikey: key,
      authorization: `Bearer ${accessToken ?? key}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      data.msg ?? data.message ?? data.error_description ?? "Authentication failed",
    );
  return data as T;
}
function base64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}
function randomVerifier() {
  return base64Url(crypto.getRandomValues(new Uint8Array(48)));
}
function tokenAuthenticationTime(token: string) {
  try {
    const segment = token.split(".")[1];
    if (!segment) return 0;
    const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(
      atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
    );
    if (
      typeof payload.auth_time === "number" &&
      Number.isFinite(payload.auth_time)
    )
      return payload.auth_time;
    const timestamps = Array.isArray(payload.amr)
      ? payload.amr
          .filter(
            (entry: unknown) =>
              !!entry &&
              typeof entry === "object" &&
              (entry as { method?: unknown }).method !== "token_refresh",
          )
          .map((entry: { timestamp?: unknown }) => entry.timestamp)
          .filter(
            (value: unknown): value is number =>
              typeof value === "number" && Number.isFinite(value),
          )
      : [];
    return timestamps.length ? Math.max(...timestamps) : 0;
  } catch {
    return 0;
  }
}
function toSession(value: any): StoredSession {
  if (!value.access_token || !value.refresh_token || !value.user?.id)
    throw new Error("Supabase did not return a valid session.");
  return {
    access_token: value.access_token,
    refresh_token: value.refresh_token,
    expires_at:
      Number(value.expires_at) ||
      Math.floor(Date.now() / 1000) + Number(value.expires_in ?? 3600),
    user: value.user,
  };
}
async function finishOAuthCallback() {
  const current = new URL(location.href);
  const code = current.searchParams.get("code");
  const providerError =
    current.searchParams.get("error_description") ??
    current.searchParams.get("error");
  if (providerError) {
    current.searchParams.delete("error");
    current.searchParams.delete("error_description");
    history.replaceState(history.state, "", current.pathname + current.search + current.hash);
    throw new Error(providerError);
  }
  if (!code) return;
  const verifier = sessionStorage.getItem(verifierKey);
  if (!verifier) throw new Error("Google sign-in verification expired. Try again.");
  const result = await request<any>("token?grant_type=pkce", {
    auth_code: code,
    code_verifier: verifier,
  });
  sessionStorage.removeItem(verifierKey);
  writeSession(toSession(result));
  current.searchParams.delete("code");
  current.searchParams.delete("state");
  current.searchParams.delete("error");
  current.searchParams.delete("error_description");
  history.replaceState(history.state, "", current.pathname + current.search + current.hash);
}
async function refreshSession(): Promise<StoredSession | null> {
  if (refreshInFlight) return refreshInFlight;
  const current = readSession();
  if (!current) return null;
  refreshInFlight = (async () => {
    try {
      const result = await request<any>("token?grant_type=refresh_token", {
        refresh_token: current.refresh_token,
      });
      const next = toSession(result);
      writeSession(next);
      return next;
    } catch {
      writeSession(null);
      return null;
    } finally {
      refreshInFlight = undefined;
    }
  })();
  return refreshInFlight;
}
async function validSession() {
  let session = readSession();
  if (!session) return null;
  if (session.expires_at <= Math.floor(Date.now() / 1000) + 60)
    session = await refreshSession();
  return session;
}
export async function authToken(_user?: AuthIdentity) {
  const session = await validSession();
  return session?.access_token ?? null;
}
export async function observeAuth(
  listener: (user: AuthIdentity | null) => void,
  onError: (error: Error) => void,
) {
  let active = true;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const emit = async () => {
    if (!active) return;
    try {
      const session = await validSession();
      if (active) listener(session ? asIdentity(session.user) : null);
      if (active && session) {
        clearTimeout(refreshTimer);
        const delay = Math.max(
          1000,
          session.expires_at * 1000 - Date.now() - 60000,
        );
        refreshTimer = setTimeout(() => void emit(), delay);
      }
    } catch (error) {
      if (active) onError(error instanceof Error ? error : new Error("Session restore failed"));
    }
  };
  try {
    await finishOAuthCallback();
    await emit();
  } catch (error) {
    if (active) onError(error instanceof Error ? error : new Error("Google sign-in failed"));
  }
  const changed = () => void emit();
  window.addEventListener("storage", changed);
  window.addEventListener("bsi-supabase-auth", changed);
  return () => {
    active = false;
    clearTimeout(refreshTimer);
    window.removeEventListener("storage", changed);
    window.removeEventListener("bsi-supabase-auth", changed);
  };
}
export async function login() {
  if (!usesSupabase) throw new Error("Supabase authentication is not active.");
  const { url } = config();
  const verifier = randomVerifier();
  sessionStorage.setItem(verifierKey, verifier);
  const challenge = await pkceChallenge(verifier);
  const query = new URLSearchParams({
    provider: "google",
    redirect_to: location.origin + location.pathname + location.search,
    code_challenge: challenge,
    code_challenge_method: "s256",
    scopes: "openid email profile",
    query_params: JSON.stringify({ prompt: "select_account" }),
  });
  location.assign(`${url}/auth/v1/authorize?${query.toString()}`);
}
export async function logout() {
  const session = readSession();
  if (session) {
    try {
      await request("logout", {}, session.access_token);
    } catch {
      // Local sign-out must still succeed if the network is unavailable.
    }
  }
  writeSession(null);
  sessionStorage.removeItem(verifierKey);
}
export function signInErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("popup")) return "popupBlocked";
  if (message.includes("network") || message.includes("fetch")) return "authNetwork";
  if (message.includes("verification") || message.includes("expired")) return "authTimeout";
  if (message.includes("owner") || message.includes("authorized")) return "authIncomplete";
  return "authIncomplete";
}
export async function reauthenticateGoogle(_user: AuthIdentity): Promise<boolean> {
  const token = await authToken();
  const authenticatedAt = token ? tokenAuthenticationTime(token) : 0;
  const now = Date.now() / 1000;
  if (
    authenticatedAt > 0 &&
    authenticatedAt <= now + 5 &&
    now - authenticatedAt <= 300
  )
    return true;
  sessionStorage.setItem("bsi-delete-account-pending", "1");
  try {
    await login();
    return false;
  } catch (error) {
    sessionStorage.removeItem("bsi-delete-account-pending");
    throw error;
  }
}
