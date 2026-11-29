import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import {
  onDocumentCreated,
  onDocumentWritten,
} from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import type { Express } from "express";
import { emulator } from "./environment.ts";
setGlobalOptions({ region: "europe-west1", maxInstances: 10 });
const secrets = emulator()
  ? []
  : ["GOOGLE_CLIENT_SECRET", "TOKEN_ENCRYPTION_KEY"];
const pushSecrets = emulator() ? [] : ["WEB_PUSH_VAPID"];
let apiApp: Promise<Express> | undefined;
function loadApi() {
  return (apiApp ??= import("./http.ts")
    .then(({ createApp }) => createApp())
    .catch((error) => {
      apiApp = undefined;
      throw error;
    }));
}
export const api = onRequest(
  {
    timeoutSeconds: 120,
    memory: "512MiB",
    secrets: [...secrets, ...pushSecrets],
  },
  async (req, res) => {
    try {
      (await loadApi())(req, res);
    } catch (error) {
      console.error("Firebase API initialization failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
      res
        .status(503)
        .set("Cache-Control", "no-store")
        .json({ error: "Service unavailable" });
    }
  },
);
export const syncJob = onDocumentCreated(
  {
    document: "syncJobs/{jobId}",
    retry: true,
    concurrency: 4,
    timeoutSeconds: 540,
    memory: "512MiB",
    secrets,
  },
  async (event) => {
    const { processJob } = await import("./jobs.ts");
    await processJob(event.params.jobId);
  },
);
export const reconcileCalendar = onSchedule(
  {
    schedule: "* * * * *",
    timeoutSeconds: 540,
    memory: "512MiB",
    secrets: [...secrets, ...pushSecrets],
  },
  async () => {
    const { runScheduledMaintenance } = await import("./jobs.ts");
    await runScheduledMaintenance();
  },
);

export const projectReviewPush =
  emulator() && !process.env.WEB_PUSH_VAPID
    ? undefined
    : onDocumentWritten(
        {
          document: "users/{uid}/reviewSchedules/{review}",
          secrets: pushSecrets,
          retry: true,
        },
        async (event) => {
          if (!process.env.WEB_PUSH_VAPID) return;
          const before = event.data?.before;
          const after = event.data?.after;
          if (
            after?.data()?.status !== "pending" ||
            !after.get("scheduled_at") ||
            (before?.get("status") === "pending" &&
              before.get("scheduled_at") === after.get("scheduled_at"))
          )
            return;
          const { projectReview } = await import("./push.ts");
          await projectReview(event.params.uid, event.params.review);
        },
      );
