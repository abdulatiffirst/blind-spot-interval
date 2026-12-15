import { useEffect, useRef, useState } from "react";
import type { AuthIdentity } from "./supabase-auth";

export function useSupabaseSession(enabled: boolean) {
  const [identity, setIdentity] = useState<AuthIdentity | null>();
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const lifetime = useRef<AbortSignal>(null);
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    if (!enabled) {
      setIdentity(null);
      setReady(true);
      return () => controller.abort();
    }
    let unsubscribe: (() => void) | undefined;
    const timeout = setTimeout(() => {
      if (controller.signal.aborted) return;
      setError("restoreSession");
      setReady(true);
    }, 20000);
    import("./supabase-auth")
      .then(async ({ observeAuth }) => {
        if (controller.signal.aborted) return;
        const stop = await observeAuth(
          (user) => {
            if (controller.signal.aborted) return;
            clearTimeout(timeout);
            setIdentity(user);
            setError((current) => (current === "restoreSession" ? "" : current));
            setReady(true);
          },
          () => {
            if (controller.signal.aborted) return;
            clearTimeout(timeout);
            setError("restoreSession");
            setReady(true);
          },
        );
        if (controller.signal.aborted) stop();
        else unsubscribe = stop;
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          clearTimeout(timeout);
          setError("restoreSession");
          setReady(true);
        }
      });
    return () => {
      controller.abort();
      clearTimeout(timeout);
      unsubscribe?.();
    };
  }, [enabled]);

  async function signIn() {
    if (pending.current) return;
    const signal = lifetime.current;
    pending.current = true;
    setSigningIn(true);
    setError("");
    let signInErrorMessage: (error: unknown) => string = (error: unknown) =>
      error instanceof Error && error.message.toLowerCase().includes("network")
        ? "authNetwork"
        : "authIncomplete";
    try {
      const module = await import("./supabase-auth");
      signInErrorMessage = module.signInErrorMessage;
      if (!signal?.aborted) await module.login();
    } catch (error) {
      if (!signal?.aborted) setError(signInErrorMessage(error));
    } finally {
      pending.current = false;
      if (!signal?.aborted) setSigningIn(false);
    }
  }

  return { identity, error, ready, signingIn, signIn };
}
export type SupabaseSession = ReturnType<typeof useSupabaseSession>;
