import { createRemoteJWKSet, jwtVerify } from "jose";
import { sql } from "../../../packages/database/src/index.ts";

let cached:
  | { issuer: string; jwks: ReturnType<typeof createRemoteJWKSet> }
  | undefined;

function verifier() {
  const base = process.env.SUPABASE_URL?.replace(/\/$/, "");
  if (!base)
    throw Object.assign(new Error("SUPABASE_URL is not configured"), {
      statusCode: 503,
    });
  const issuer = `${base}/auth/v1`;
  if (!cached || cached.issuer !== issuer) {
    cached = {
      issuer,
      jwks: createRemoteJWKSet(
        new URL(`${issuer}/.well-known/jwks.json`),
      ),
    };
  }
  return cached;
}

function authenticationTime(payload: Record<string, unknown>) {
  if (
    typeof payload.auth_time === "number" &&
    Number.isFinite(payload.auth_time)
  )
    return payload.auth_time;
  const timestamps = Array.isArray(payload.amr)
    ? payload.amr
        .filter(
          (entry: unknown) =>
            !!entry &&
            typeof entry === "object" &&
            (entry as { method?: unknown }).method !== "token_refresh",
        )
        .map((entry: { timestamp?: unknown }) => entry.timestamp)
        .filter(
          (value: unknown): value is number =>
            typeof value === "number" && Number.isFinite(value),
        )
    : [];
  return timestamps.length ? Math.max(...timestamps) : 0;
}

export async function verifyOwnerAccessToken(header: string | undefined) {
  if (!header?.startsWith("Bearer "))
    throw Object.assign(new Error("Authentication required"), {
      statusCode: 401,
    });
  const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail)
    throw Object.assign(new Error("OWNER_EMAIL is not configured"), {
      statusCode: 503,
    });

  const { issuer, jwks } = verifier();
  const { payload } = await jwtVerify(header.slice(7), jwks, {
    issuer,
    audience: "authenticated",
  });
  const email =
    typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const sessionId =
    typeof payload.session_id === "string" ? payload.session_id : "";
  if (
    typeof payload.sub !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.sub) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId) ||
    payload.role !== "authenticated" ||
    payload.is_anonymous === true ||
    !email ||
    email !== ownerEmail
  )
    throw Object.assign(new Error("This account is not authorized"), {
      statusCode: 403,
    });
  const [profile] = await sql`
    select u.id
    from public.users u
    join auth.sessions s
      on s.id=${sessionId}::uuid and s.user_id=u.id
    where u.id=${payload.sub}::uuid and u.deleting=false
    limit 1
  `;
  if (!profile)
    throw Object.assign(new Error("This account is not active"), {
      statusCode: 403,
    });
  return {
    userId: payload.sub,
    email,
    authTime: authenticationTime(payload as Record<string, unknown>),
  };
}
