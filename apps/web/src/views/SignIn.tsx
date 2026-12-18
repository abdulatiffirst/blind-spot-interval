import { Moon, Sun } from "lucide-react";
import { usesFirebase, usesSupabase } from "../auth-mode";
import { systemMessage, translate, useLanguage } from "../i18n";
import type { useTheme } from "../useTheme";
import { Landing } from "./Landing";

export function SignIn({
  theme,
  signingIn,
  authLoading = false,
  error,
  onSignIn,
  onRetryWorkspace,
  deletionRequested,
}: {
  theme: ReturnType<typeof useTheme>;
  signingIn: boolean;
  authLoading?: boolean;
  error: string;
  onSignIn: () => void;
  onRetryWorkspace?: () => void;
  deletionRequested?: boolean;
}) {
  useLanguage();
  const { dark, toggleTheme } = theme;
  const googleIcon = (
    <img
      className="google-g"
      src="/google-g.png"
      width="20"
      height="20"
      alt=""
    />
  );
  return (
    <Landing
      connectGuide={usesFirebase || usesSupabase}
      theme={
        <button
          type="button"
          className="button icon-button"
          onClick={toggleTheme}
          aria-label={translate("darkTheme")}
          aria-pressed={dark}
        >
          {dark ? <Sun /> : <Moon />}
        </button>
      }
      cta={
        usesFirebase || usesSupabase ? (
          <button
            type="button"
            className="button primary"
            disabled={signingIn || authLoading}
            onClick={onSignIn}
          >
            {googleIcon}
            {signingIn ? translate("signingIn") : translate("signIn")}
          </button>
        ) : (
          <a className="button primary" href="/api/v1/auth/google/start">
            {googleIcon}
            {translate("signIn")}
          </a>
        )
      }
      feedback={
        <>
          {deletionRequested && (
            <p role="status">{translate("deleteAccountRequested")}</p>
          )}
          {error && <p role="alert">{systemMessage(error)}</p>}
          {error && onRetryWorkspace && (
            <button
              type="button"
              className="button"
              onClick={onRetryWorkspace}
              disabled={signingIn}
            >
              {translate("retryWorkspace")}
            </button>
          )}
        </>
      }
    />
  );
}
