import React, { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "./style.css";
import { connectFlow, usesFirebase, usesLegacy, usesSupabase } from "./auth-mode";
import { translate, useLanguage } from "./i18n";
import { legalPath } from "./legal";
import { useFirebaseSession } from "./useFirebaseSession";
import { useSupabaseSession } from "./useSupabaseSession";
import { useTheme } from "./useTheme";
import { SignIn } from "./views/SignIn";
import { standalone, startAppWorker } from "./pwa";

const Workspace = lazy(() => import("./Workspace"));
const LegalPage = lazy(() => import("./views/Legal"));

function Loading() {
  return (
    <main className="center-screen" aria-busy="true">
      <img
        className="brand-mark"
        src="/favicon.svg"
        width="38"
        height="38"
        alt="Blind Spot Interval"
      />
    </main>
  );
}

class AppBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="center-screen">
        <p role="alert">{translate("workspaceError")}</p>
        <button
          type="button"
          className="button"
          onClick={() => window.location.reload()}
        >
          {translate("retryWorkspace")}
        </button>
      </main>
    );
  }
}

function Entry() {
  const language = useLanguage();
  const firebaseAuth = useFirebaseSession(usesFirebase);
  const supabaseAuth = useSupabaseSession(usesSupabase);
  const auth = usesSupabase ? supabaseAuth : firebaseAuth;
  const theme = useTheme();
  const [openedWorkspace, setOpenedWorkspace] = useState(false);
  const hasIdentity = !!auth.identity;
  useEffect(() => {
    if (hasIdentity) setOpenedWorkspace(true);
  }, [hasIdentity]);
  useEffect(() => {
    if (auth.identity === null)
      void navigator.clearAppBadge?.().catch(() => {});
    if (
      auth.identity === undefined ||
      !localStorage.getItem("blind-spot-push-owner")
    )
      return;
    const sync = () => {
      void import("./push-client")
        .then(({ clearDevicePush, syncDevicePush }) =>
          auth.identity ? syncDevicePush(auth.identity.uid) : clearDevicePush(),
        )
        .catch(() => {});
    };
    sync();
    window.addEventListener("online", sync);
    const permissionChanged = () => {
      if ("Notification" in window && Notification.permission !== "granted")
        sync();
    };
    window.addEventListener("focus", permissionChanged);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("focus", permissionChanged);
    };
  }, [auth.identity]);
  useEffect(() => {
    document.documentElement.lang = language;
    document
      .querySelector('link[rel="manifest"]')
      ?.setAttribute(
        "href",
        language === "ru" ? "/app.ru.webmanifest" : "/app.webmanifest",
      );
    document.title = translate("pageTitle");
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute("content", document.title);
  }, [language]);
  if (usesLegacy || connectFlow || hasIdentity || openedWorkspace)
    return (
      <Suspense fallback={<Loading />}>
        <Workspace auth={auth} theme={theme} />
      </Suspense>
    );
  if (standalone() && auth.identity === undefined && !auth.error)
    return <Loading />;
  return (
    <SignIn
      theme={theme}
      signingIn={auth.signingIn}
      authLoading={!auth.ready}
      error={auth.error}
      onSignIn={auth.signIn}
    />
  );
}

const publicPath = legalPath(location.pathname);
startAppWorker();
const root = createRoot(document.getElementById("root")!);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
root.render(
  <React.StrictMode>
    <AppBoundary>
      <Suspense fallback={<Loading />}>
        {publicPath ? <LegalPage path={publicPath} /> : <Entry />}
      </Suspense>
    </AppBoundary>
  </React.StrictMode>,
);
