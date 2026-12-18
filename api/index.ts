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
    const originalPaths = url.searchParams.getAll("__bsi_path");
    if (url.pathname === "/api/index" && originalPaths.length !== 1) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "Invalid route" }));
      return;
    }
    if (originalPaths.length > 1) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "Invalid route" }));
      return;
    }
    if (url.pathname === "/api/index" && originalPaths.length === 1) {
      const originalPath = originalPaths[0];
      if (!originalPath.startsWith("/") || originalPath.startsWith("//")) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: "Invalid route" }));
        return;
      }
      url.searchParams.delete("__bsi_path");
      request.url = originalPath + (url.search ? url.search : "");
    } else if (originalPaths.length === 1) {
      url.searchParams.delete("__bsi_path");
      request.url = url.pathname + (url.search ? url.search : "");
    }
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
