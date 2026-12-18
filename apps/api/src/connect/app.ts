import express from "express";
import { config } from "./oauth.ts";
import { mountAccount, mountPublic } from "./server.ts";

let instance: express.Express | undefined;

export function connectApp() {
  if (instance) return instance;
  const app = express();
  const settings = config();
  app.use(express.json({ limit: "128kb" }));
  app.use(express.urlencoded({ extended: false, limit: "128kb" }));
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/v1/connect")) {
      const uid = (req as express.Request & { bsiUserId?: string }).bsiUserId;
      if (!uid) return res.status(401).json({ error: "Sign in to continue" });
      res.locals.uid = uid;
    }
    next();
  });
  mountPublic(app, settings);
  mountAccount(app, settings);
  app.use((
    error: { statusCode?: number; message?: string; name?: string },
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (res.headersSent) return next(error);
    const status = error.statusCode ?? (error.name === "ZodError" ? 400 : 500);
    res.status(status).json({
      error: status >= 500 ? "Internal server error" : error.message ?? "Request failed",
    });
  });
  instance = app;
  return app;
}
