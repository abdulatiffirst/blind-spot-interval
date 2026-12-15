import "dotenv/config";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildApp } from "../apps/api/src/app.ts";

let appPromise: ReturnType<typeof buildApp> | undefined;

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
) {
  try {
    const url = new URL(request.url ?? "/", "http://vercel.local");
    if (url.pathname.startsWith("/api/oauth/"))
      url.pathname = url.pathname.slice("/api/oauth".length);
    request.url = url.pathname + url.search;
    const app = await (appPromise ??= buildApp());
    await app.ready();
    app.server.emit("request", request, response);
  } catch {
    if (!response.headersSent) {
      response.statusCode = 500;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ error: "API initialization failed" }));
    }
  }
}
