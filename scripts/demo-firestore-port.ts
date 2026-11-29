export const demoFirestorePort = Number(
  process.env.BLINDSPOT_TEST_FIRESTORE_PORT ?? 8080,
);
if (
  !Number.isInteger(demoFirestorePort) ||
  demoFirestorePort < 1024 ||
  demoFirestorePort > 65535
)
  throw new Error(
    "BLINDSPOT_TEST_FIRESTORE_PORT must be a valid unprivileged port",
  );

export const demoFirestoreHost = `127.0.0.1:${demoFirestorePort}`;
export function isDemoFirestoreHost(value: string | undefined) {
  return (
    value === demoFirestoreHost || value === `localhost:${demoFirestorePort}`
  );
}
