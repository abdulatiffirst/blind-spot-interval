import "dotenv/config";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runOnce } from "../apps/worker/src/runOnce.ts";

function authorized(header: string | undefined, expected: string) {
  if (!header?.startsWith("Bearer ")) return false;
  const received = Buffer.from(header.slice(7));
  const secret = Buffer.from(expected);
  return received.length === secret.length && timingSafeEqual(received, secret);
}

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
) {
  response.setHeader("cache-control", "no-store");
  if (request.method !== "POST") {
    response.statusCode = 405;
    response.setHeader("allow", "POST");
    response.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }
  const secret = process.env.WORKER_SECRET;
  if (!secret) {
    response.statusCode = 503;
    response.end(JSON.stringify({ error: "Worker is not configured" }));
    return;
  }
  if (!authorized(request.headers.authorization, secret)) {
    response.statusCode = 401;
    response.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  try {
    const result = await runOnce(3);
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, ...result }));
  } catch {
    console.error("Scheduled worker batch failed");
    response.statusCode = 500;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ error: "Worker batch failed" }));
  }
}
