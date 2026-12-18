export const usesLegacy = import.meta.env.VITE_BACKEND === "legacy";
export const usesSupabase = import.meta.env.VITE_BACKEND === "supabase";
export const usesFirebase = !usesLegacy && !usesSupabase;
export const usesEmulators =
  import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true" ||
  (import.meta.env.DEV &&
    import.meta.env.VITE_USE_FIREBASE_EMULATORS !== "false");

export const connectFlow =
  location.pathname === "/connect/authorize"
    ? "authorize"
    : location.pathname === "/connect/confirm"
      ? "confirm"
      : null;
