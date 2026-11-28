export const emulator = () =>
  process.env.FUNCTIONS_EMULATOR === "true" ||
  (process.env.GCLOUD_PROJECT ?? "").startsWith("demo-");
