import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import { api } from "./api";
import { usesSupabase } from "./auth-mode";
import { translate, type MessageKey } from "./i18n";
import { Button, Dialog } from "./ui";

export function DeleteAccount({
  user,
  onRequested,
}: {
  user: User;
  onRequested: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();

  useEffect(() => {
    if (usesSupabase && sessionStorage.getItem("bsi-delete-account-pending") === "1") {
      sessionStorage.removeItem("bsi-delete-account-pending");
      setOpen(true);
    }
  }, []);

  async function confirm() {
    setBusy(true);
    setError(undefined);
    try {
      try {
        if (usesSupabase) {
          const auth = await import("./supabase-auth");
          const reauthenticated = await auth.reauthenticateGoogle(user);
          if (!reauthenticated) return;
        } else {
          const auth = await import("./firebase");
          await auth.reauthenticateGoogle(user);
        }
      } catch (failure) {
        const auth = usesSupabase
          ? await import("./supabase-auth")
          : await import("./firebase");
        setError(auth.signInErrorMessage(failure));
        return;
      }
      try {
        await api("/account/delete", "POST", { confirm: true }, { user });
      } catch {
        setError("deleteAccountError");
        return;
      }
      onRequested();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        className="destructive-action"
        onClick={() => {
          setError(undefined);
          setOpen(true);
        }}
      >
        {translate("deleteAccount")}
      </Button>
      {open && (
        <Dialog
          title={translate("deleteAccount")}
          description={translate("deleteAccountDetails")}
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <p>{translate("deleteAccountExternal")}</p>
          {error && <p role="alert">{translate(error)}</p>}
          <Button disabled={busy} onClick={confirm}>
            {translate(busy ? "deleteAccountWorking" : "deleteAccountConfirm")}
          </Button>
        </Dialog>
      )}
    </>
  );
}
