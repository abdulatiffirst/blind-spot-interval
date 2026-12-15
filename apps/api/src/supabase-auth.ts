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
  if (
    typeof payload.sub !== "string" ||
    payload.role !== "authenticated" ||
    payload.is_anonymous === true ||
    !email ||
    email !== ownerEmail
  )
    throw Object.assign(new Error("This account is not authorized"), {
      statusCode: 403,
    });
  const [profile] = await sql`
    select id from public.users
    where id=${payload.sub}::uuid and deleting=false
    limit 1
  `;
  if (!profile)
    throw Object.assign(new Error("This account is not active"), {
      statusCode: 403,
    });
  return {
    userId: payload.sub,
    email,
    authTime:
      typeof payload.auth_time === "number" && Number.isFinite(payload.auth_time)
        ? payload.auth_time
        : 0,
  };
}
