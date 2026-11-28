import { useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";

export function useFirebaseSession(enabled: boolean) {
  const [identity, setIdentity] = useState<User | null>();
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const lifetime = useRef<AbortSignal>(null);
  const popupPending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    if (!enabled) return () => controller.abort();

    const onError = () => {
      if (controller.signal.aborted) return;
      clearTimeout(timeout);
      setError("restoreSession");
      setReady(true);
    };
    const timeout = setTimeout(onError, 20_000);
    let unsubscribe: (() => void) | undefined;
    import("./firebase")
      .then(({ observeAuth }) => {
        if (controller.signal.aborted) return;
        setReady(true);
        unsubscribe = observeAuth((user) => {
          if (controller.signal.aborted) return;
          clearTimeout(timeout);
          setIdentity(user);
          setError((current) => (current === "restoreSession" ? "" : current));
        }, onError);
      })
      .catch(onError);
    return () => {
      controller.abort();
      clearTimeout(timeout);
      unsubscribe?.();
    };
  }, [enabled]);

  async function signIn() {
    if (popupPending.current) return;
    const signal = lifetime.current;
    popupPending.current = true;
    setSigningIn(true);
    setError("");
    try {
      const { firebaseAuth, login, signInErrorMessage } =
        await import("./firebase");
      if (signal?.aborted) return;
      try {
        const user = await login();
        if (!signal?.aborted && firebaseAuth().currentUser === user)
          setIdentity(user);
      } catch (error) {
        if (!signal?.aborted) setError(signInErrorMessage(error));
      }
    } catch {
      if (!signal?.aborted) setError("restoreSession");
    } finally {
      popupPending.current = false;
      if (!signal?.aborted) setSigningIn(false);
    }
  }

  return { identity, error, ready, signingIn, signIn };
}

export type FirebaseSession = ReturnType<typeof useFirebaseSession>;
