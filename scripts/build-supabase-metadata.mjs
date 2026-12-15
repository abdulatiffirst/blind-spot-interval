import "dotenv/config";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = process.cwd();
if (!process.env.VITE_SUPABASE_URL || !process.env.VITE_SUPABASE_ANON_KEY)
  throw new Error("VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are required for the Supabase build");
const directory = resolve(root, "apps/web/dist/.well-known");
if (process.env.BLIND_SPOT_CONNECT_ENABLED !== "true") {
  rmSync(directory, { recursive: true, force: true });
  process.exit(0);
}

const originValue =
  process.env.BLIND_SPOT_CONNECT_ORIGIN ??
  process.env.APP_ORIGIN ??
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);
if (!originValue) throw new Error("OAuth discovery requires an application origin");

const parsed = new URL(originValue);
if (
  parsed.origin !== originValue.replace(/\/$/, "") ||
  (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1")
) {
  throw new Error("OAuth discovery origin must be an HTTPS origin");
}
const origin = parsed.origin;
const resource = new URL("/api/mcp", origin).href;
const writes = process.env.BLIND_SPOT_CONNECT_WRITES === "true";
const geminiRegistry = process.env.BLIND_SPOT_CONNECT_GEMINI_REGISTRY === "true";
const redirects = JSON.parse(process.env.BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS ?? "[]");
const scopes = [
  "topics:read",
  "reviews:read",
  "reviews:history:read",
  ...(writes ? ["topics:write", "reviews:write"] : []),
];
const authorizationServer = {
  issuer: origin,
  authorization_endpoint: `${origin}/authorize`,
  token_endpoint: `${origin}/token`,
  revocation_endpoint: `${origin}/revoke`,
  ...(redirects.length || geminiRegistry
    ? { registration_endpoint: `${origin}/register` }
    : {}),
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: [
    "none",
    "client_secret_basic",
    "client_secret_post",
  ],
  revocation_endpoint_auth_methods_supported: [
    "none",
    "client_secret_basic",
    "client_secret_post",
  ],
  scopes_supported: scopes,
  authorization_response_iss_parameter_supported: true,
};
const protectedResource = {
  resource,
  authorization_servers: [origin],
  bearer_methods_supported: ["header"],
  scopes_supported: scopes,
  resource_documentation: "https://github.com/abdulatiffirst/blind-spot-interval",
};

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value) + "\n", "utf8");
}
write(resolve(directory, "oauth-authorization-server"), authorizationServer);
write(
  resolve(directory, "oauth-protected-resource/api/mcp"),
  protectedResource,
);
