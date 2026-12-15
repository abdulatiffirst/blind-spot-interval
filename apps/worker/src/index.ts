import "dotenv/config";
import { closeDatabase } from "../../../packages/database/src/index.ts";
import { runOnce } from "./runOnce.ts";

let stopped = false;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    stopped = true;
  });

while (!stopped) {
  try {
    const result = await runOnce(1);
    if (!result.processed && !result.failed)
      await new Promise((resolve) => setTimeout(resolve, 1000));
  } catch {
    console.error("Worker database operation failed");
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
await closeDatabase();
