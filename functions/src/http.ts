import { requestDeletion } from "./account-deletion.ts";
import { mountPush, syncPushTimezone } from "./push.ts";
import { previewInput } from "../../packages/shared/src/index.ts";
import express from "express";
import { z } from "zod";
import { auth, db, all, fail, collection, mutate } from "./store.ts";
import * as domain from "./domain.ts";
import * as calendar from "./calendar.ts";
import { clientAuthMethods, config, type Config } from "./connect/oauth.ts";
declare const __BLIND_SPOT_COMMIT__: string | null;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const isPublicConnect = (path: string) =>
  path === "/api/mcp" ||
  path === "/api/mcp/" ||
  ["/authorize", "/token", "/revoke", "/register"].includes(
    path.replace(/\/$/, ""),
  ) ||
  path.startsWith("/.well-known/oauth-");
const isAccountConnect = (path: string) =>
  path === "/api/v1/connect" || path.startsWith("/api/v1/connect/");
const cookie = (text: string | undefined, name: string) =>
  text
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
function safe(fn: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
export function createApp() {
  const app = express();
  let connect: Config | null = null;
  try {
    connect = config();
  } catch {
    console.error(
      "Blind Spot Connect disabled because its configuration is invalid",
    );
  }
  const settings = connect;
  let connectRoutes: Promise<express.Express> | undefined;
  const forwardConnect: express.RequestHandler = safe(
    async (req, res, next) => {
      connectRoutes ??= import("./connect/server.ts")
        .then(({ mountAccount, mountPublic }) => {
          const routes = express();
          routes.disable("x-powered-by");
          mountPublic(routes, settings);
          mountAccount(routes, settings);
          return routes;
        })
        .catch((error) => {
          connectRoutes = undefined;
          throw error;
        });
      (await connectRoutes)(req, res, next);
    },
  );
  app.disable("x-powered-by");
  if (connect) {
    app.post("/register", (req, res, next) => {
      res.on("finish", () => {
        if (res.statusCode < 400) return;
        const method = req.body?.token_endpoint_auth_method;
        console.warn("Blind Spot Connect registration failed", {
          status: res.statusCode,
          method:
            method === undefined
              ? "omitted"
              : (clientAuthMethods.find((allowed) => allowed === method) ??
                "unsupported"),
          redirects: Array.isArray(req.body?.redirect_uris)
            ? Math.min(req.body.redirect_uris.length, 7)
            : null,
        });
      });
      next();
    });
  }
  app.use(express.json({ limit: "300kb" }));
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    const origin = req.headers.origin;
    const path = req.path.toLowerCase();
    const connectRequest = isPublicConnect(path) || isAccountConnect(path);
    const firstParty = connectRequest ? connect?.origin : undefined;
    if (origin && origin !== (firstParty ?? calendar.origin()))
      return res.status(403).json({ error: "Origin not allowed" });
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization,Content-Type,Idempotency-Key,Mcp-Protocol-Version,Mcp-Method,Mcp-Name,Mcp-Session-Id,Last-Event-ID",
      );
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET,POST,PATCH,PUT,OPTIONS",
      );
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  app.use((req, res, next) => {
    const mcp = req.path === "/api/mcp";
    const start = performance.now();
    if (Math.random() < 0.01)
      res.once("finish", () => {
        console.info("Blind Spot request sample", {
          surface: mcp ? "mcp" : "api",
          status: res.statusCode,
          elapsedMs: Math.round(performance.now() - start),
        });
      });
    next();
  });
  if (connect)
    app.use((req, res, next) =>
      isPublicConnect(req.path.toLowerCase())
        ? forwardConnect(req, res, next)
        : next(),
    );
  app.get(
    "/health",
    safe(async (_req, res) => {
      await db.collection("_health").limit(1).get();
      res.json({
        status: "ok",
        backend: "firebase",
        commit:
          typeof __BLIND_SPOT_COMMIT__ === "undefined"
            ? null
            : __BLIND_SPOT_COMMIT__,
      });
    }),
  );
  app.get(
    "/api/v1/calendar/callback",
    safe(async (req, res) => {
      const q = z
        .object({ code: z.string().max(10000), state: z.string().max(200) })
        .parse(req.query);
      await calendar.finish(
        q.code,
        q.state,
        cookie(req.headers.cookie, "__session"),
      );
      res.clearCookie("__session", { path: "/api/v1" });
      res.redirect(calendar.origin() + "/?section=Calendar");
    }),
  );
  app.post(
    "/api/v1/webhooks/google-calendar",
    safe(async (req, res) => {
      await calendar.webhook(req.headers);
      res.sendStatus(204);
    }),
  );
  app.use(
    "/api/v1",
    safe(async (req, res, next) => {
      try {
        const header = req.headers.authorization;
        if (!header?.startsWith("Bearer "))
          return res.status(401).json({ error: "Sign in to continue" });
        let decoded;
        try {
          decoded = await auth.verifyIdToken(header.slice(7), true);
        } catch {
          return res.status(401).json({ error: "Session expired or invalid" });
        }
        if (decoded.firebase?.sign_in_provider !== "google.com")
          return res.status(403).json({ error: "Use Google Sign-In" });
        if (req.method === "POST" && req.path === "/account/delete") {
          z.strictObject({ confirm: z.literal(true) }).parse(req.body);
          await requestDeletion(decoded.uid, decoded.auth_time);
          res.status(202).json({ state: "deletion_requested" });
          return;
        }
        res.locals.uid = decoded.uid;
        res.locals.user = await domain.ensureUser(decoded.uid, {
          email: decoded.email,
          name: decoded.name,
        });
        const bucket = db
          .collection("rateLimits")
          .doc(
            domain.digest(decoded.uid + ":" + Math.floor(Date.now() / 60000)),
          );
        await db.runTransaction(async (tx) => {
          const s = await tx.get(bucket);
          if ((s.data()?.count ?? 0) >= 180)
            fail(429, "Too many requests; retry shortly");
          tx.set(bucket, {
            count: (s.data()?.count ?? 0) + 1,
            expiresAt: new Date(Date.now() + 120000),
          });
        });
        next();
      } catch (e) {
        next(e);
      }
    }),
  );
  app.use((req, res, next) =>
    isAccountConnect(req.path.toLowerCase())
      ? forwardConnect(req, res, next)
      : next(),
  );
  mountPush(app, safe);
  app.get(
    "/api/v1/me",
    safe(async (req, res) => {
      const { topicIndexVersion: _index, ...user } = res.locals.user;
      res.json({
        user,
        csrf: "",
        ...(req.query.include === "preferences"
          ? { preferences: await domain.preferences(res.locals.uid) }
          : {}),
      });
    }),
  );
  app.post("/api/v1/auth/logout", (_req, res) => res.json({ ok: true }));
  app.get(
    "/api/v1/preferences",
    safe(async (_req, res) =>
      res.json(await domain.preferences(res.locals.uid)),
    ),
  );
  app.patch(
    "/api/v1/preferences/language",
    safe(async (req, res) => {
      const { language } = z
        .object({ language: z.enum(["en", "ru"]) })
        .parse(req.body);
      const uid = res.locals.uid;
      await mutate(uid, async (tx) => {
        tx.set(
          collection(uid, "preferences").doc("default"),
          { language },
          { merge: true },
        );
      });
      res.json({ language });
    }),
  );
  app.patch(
    "/api/v1/preferences",
    safe(async (req, res) => {
      const prior = process.env.WEB_PUSH_VAPID
        ? await domain.preferences(res.locals.uid)
        : null;
      const saved = await domain.savePreferences(res.locals.uid, req.body);
      if (prior && prior.timezone !== saved.timezone)
        await syncPushTimezone(res.locals.uid).catch(() =>
          console.warn("Notification timezone refresh failed"),
        );
      res.json(saved);
    }),
  );
  app.get(
    "/api/v1/topics",
    safe(async (req, res) => {
      const q = z
        .object({
          archived: z.enum(["true", "false"]).optional(),
          q: z.string().max(200).optional(),
          tag: z.string().max(40).optional(),
          sort: z.enum(["date", "title", "importance"]).default("date"),
          offset: z.coerce.number().int().min(0).default(0),
          cursor: z.string().min(1).max(2048).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        })
        .parse(req.query);
      res.json(
        await domain.listTopics(
          res.locals.uid,
          q,
          process.env.TOPIC_INDEX_ENABLED !== "false" &&
            res.locals.user.topicIndexVersion === 1,
        ),
      );
    }),
  );
  app.post(
    "/api/v1/topics",
    safe(async (req, res) =>
      res
        .status(201)
        .json(
          await domain.createTopic(
            res.locals.uid,
            req.body,
            z
              .string()
              .min(1)
              .max(100)
              .optional()
              .parse(req.headers["idempotency-key"]),
            (manual, duration) =>
              new calendar.CalendarSync(res.locals.uid).availability(
                manual,
                duration,
              ),
          ),
        ),
    ),
  );
  app.get(
    "/api/v1/topics/:id",
    safe(async (req, res) =>
      res.json(await domain.details(res.locals.uid, id.parse(req.params.id))),
    ),
  );
  app.patch(
    "/api/v1/topics/:id",
    safe(async (req, res) =>
      res.json(
        await domain.editTopic(
          res.locals.uid,
          id.parse(req.params.id),
          req.body,
        ),
      ),
    ),
  );
  app.put(
    "/api/v1/topics/:id/materials",
    safe(async (req, res) => {
      const body = z
        .object({ materials: z.array(z.string().max(2000)).max(100) })
        .parse(req.body);
      res.json(
        await domain.editTopic(res.locals.uid, id.parse(req.params.id), body),
      );
    }),
  );
  app.post(
    "/api/v1/topics/:id/archive",
    safe(async (req, res) =>
      res.json(await domain.archive(res.locals.uid, id.parse(req.params.id))),
    ),
  );
  app.post(
    "/api/v1/topics/:id/restore",
    safe(async (req, res) =>
      res.json(
        await domain.archive(res.locals.uid, id.parse(req.params.id), true),
      ),
    ),
  );
  app.get(
    "/api/v1/topics/:id/history",
    safe(async (req, res) => {
      const page =
        req.query.limit || req.query.cursor
          ? z
              .object({
                limit: z.coerce.number().int().min(1).max(100).default(25),
                cursor: z.string().min(1).max(2048).optional(),
              })
              .parse(req.query)
          : undefined;
      res.json(
        await domain.topicHistory(
          res.locals.uid,
          id.parse(req.params.id),
          page,
        ),
      );
    }),
  );
  app.get(
    "/api/v1/tags",
    safe(async (_req, res) =>
      res.json(
        (await all(res.locals.uid, "tags"))
          .map((t) => ({ name: t.name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ),
    ),
  );
  app.get(
    "/api/v1/reviews/today",
    safe(async (_req, res) =>
      res.json(await domain.reviews(res.locals.uid, true)),
    ),
  );
  app.get(
    "/api/v1/reviews/upcoming",
    safe(async (_req, res) => res.json(await domain.reviews(res.locals.uid))),
  );
  app.get(
    "/api/v1/reviews/progress",
    safe(async (_req, res) => {
      const p = await domain.preferences(res.locals.uid);
      res.json(await domain.progress(res.locals.uid, p.timezone));
    }),
  );
  app.get(
    "/api/v1/dashboard",
    safe(async (_req, res) => {
      const prefs = await domain.preferences(res.locals.uid);
      const [today, status] = await Promise.all([
        domain.todaySummary(res.locals.uid, prefs.timezone),
        calendarStatus(res.locals.uid),
      ]);
      res.json({ ...today, prefs, calendar: status });
    }),
  );
  app.post(
    "/api/v1/reviews/:id/complete",
    safe(async (req, res) =>
      res.json(
        await domain.complete(
          res.locals.uid,
          id.parse(req.params.id),
          z.object({ rating: z.number().int().min(1).max(5) }).parse(req.body)
            .rating,
        ),
      ),
    ),
  );
  app.post(
    "/api/v1/reviews/:id/correct",
    safe(async (req, res) =>
      res.json(
        await domain.complete(
          res.locals.uid,
          id.parse(req.params.id),
          z.object({ rating: z.number().int().min(1).max(5) }).parse(req.body)
            .rating,
          true,
        ),
      ),
    ),
  );
  app.patch(
    "/api/v1/reviews/:id/schedule",
    safe(async (req, res) => {
      const body = z
        .object({ scheduledAt: z.iso.datetime({ offset: true }) })
        .parse(req.body);
      res.json(
        await domain.reschedule(
          res.locals.uid,
          id.parse(req.params.id),
          new Date(body.scheduledAt),
        ),
      );
    }),
  );
  app.post(
    "/api/v1/reviews/:id/reset-auto",
    safe(async (req, res) =>
      res.json(
        await domain.reschedule(res.locals.uid, id.parse(req.params.id)),
      ),
    ),
  );
  app.get(
    "/api/v1/schedule/preview",
    safe(async (req, res) => {
      const input = previewInput.parse(req.query);
      const external = await new calendar.CalendarSync(
        res.locals.uid,
      ).availability(input.scheduledAt, input.duration);
      res.json(await domain.preview(res.locals.uid, input, external));
    }),
  );
  app.get(
    "/api/v1/calendar/connect",
    safe(async (_req, res) => {
      const grant = await calendar.authorize(res.locals.uid);
      res.cookie("__session", grant.state, {
        path: "/api/v1",
        httpOnly: true,
        sameSite: "lax",
        secure: calendar.origin().startsWith("https:"),
        maxAge: 600000,
      });
      res.json({ url: grant.url });
    }),
  );
  app.get(
    "/api/v1/calendar/status",
    safe(async (_req, res) => res.json(await calendarStatus(res.locals.uid))),
  );
  app.post(
    "/api/v1/calendar/disconnect",
    safe(async (_req, res) =>
      res.json(await calendar.disconnect(res.locals.uid)),
    ),
  );
  app.post(
    "/api/v1/calendar/resync",
    safe(async (_req, res) => res.json(await calendar.resync(res.locals.uid))),
  );
  app.use((_req, res) => res.status(404).json({ error: "Endpoint not found" }));
  app.use(
    (
      error: any,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const code =
        error instanceof z.ZodError
          ? 400
          : (error.statusCode ??
            (error.type === "entity.parse.failed" ? 400 : 500));
      res.status(code).json({
        error:
          code === 500
            ? "Internal server error"
            : error instanceof z.ZodError
              ? "Invalid input"
              : error.message,
        ...(error instanceof z.ZodError ? { details: error.issues } : {}),
      });
      if (code === 500)
        console.error("Firebase API failure", {
          name: error.name,
          code: error.code,
        });
    },
  );
  return app;
}

async function calendarStatus(uid: string) {
  const c = (await db.collection("calendarConnections").doc(uid).get()).data();
  return c
    ? {
        connected: c.connected,
        calendar_id: c.calendar_id ?? null,
        last_sync_at: c.last_sync_at ?? null,
        error: c.error ?? null,
      }
    : { connected: false };
}
