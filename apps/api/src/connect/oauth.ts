import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { sql } from "../../../../packages/database/src/index.ts";
import { hash } from "../security.ts";
import {
  connectPlatformForHost,
  connectPlatforms,
  type ConnectPlatform,
  type ConnectApprovalMode,
} from "../../../../packages/shared/src/connect-platforms.ts";

export const scopes = [
  "topics:read",
  "topics:write",
  "reviews:read",
  "reviews:write",
  "reviews:history:read",
] as const;
export type Scope = (typeof scopes)[number];
export const scopeSchema = z.enum(scopes);
export const secret = () => randomBytes(32).toString("base64url");
export const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const clientId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const clientAuthMethods = [
  "none",
  "client_secret_basic",
  "client_secret_post",
] as const;
const clientAuthMethod = z.enum(clientAuthMethods);
const registrationSeconds = 180 * 86400;
const accessSeconds = 600;
const refreshMillis = 30 * 86400_000;
const grantMillis = 90 * 86400_000;
const expiryNoticeMillis = 30 * 86400_000;
const codeMillis = 120_000;
const maxEncodedState = 6000;
const digest = hash;
const expiry = (ms: number) => new Date(Date.now() + ms);
const stateHash = (kind: string, value: string) => digest(kind + ":" + value);
const fresh = (row: any) => !!row && new Date(row.expires_at).getTime() > Date.now();

export function authorizationStateError(state: unknown) {
  if (typeof state !== "string" || !state) return "missing_state";
  if (
    state.length > maxEncodedState ||
    new URLSearchParams({ state }).toString().length - "state=".length >
      maxEncodedState
  )
    return "oversized_state";
}

export type Config = {
  origin: string;
  resource: URL;
  writes: boolean;
  geminiRegistry: boolean;
  geminiPersistentRefresh: boolean;
  clients: z.infer<typeof staticClient>[];
  redirects: string[];
};
export type Principal = {
  uid: string;
  clientId: string;
  grantId: string;
  scopes: Scope[];
};
export type Grant = {
  id: string;
  clientId: string;
  name: string;
  host: string;
  scopes: Scope[];
  connectedAt: string;
  expires: number;
  approvalMode?: ConnectApprovalMode;
};
type PendingGrant = {
  name: string;
  host: string;
  replace?: { id: string; clientId: string };
  resetId?: string;
};

const redirect = z
  .string()
  .max(1024)
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    if (
      !url ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams.keys()].some((key) =>
        ["code", "state", "error", "error_description", "iss"].includes(key),
      )
    )
      return false;
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      !!url.port &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  });
function geminiRedirect(value: string) {
  const url = URL.parse(value);
  return (
    !!url &&
    url.protocol === "https:" &&
    connectPlatformForHost(url.host) === "gemini" &&
    /^\/[ra]\/[A-Za-z0-9_-]+$/.test(url.pathname) &&
    value === url.origin + url.pathname
  );
}
const geminiRedirects = z.array(redirect.refine(geminiRedirect)).max(180);
const staticClient = z.strictObject({
  client_id: clientId,
  client_name: z.string().trim().min(1).max(100),
  redirect_uris: z.array(redirect).min(1).max(5),
});

export function config(): Config | null {
  if (process.env.BLIND_SPOT_CONNECT_ENABLED !== "true") return null;
  const issuer = z.url().parse(process.env.BLIND_SPOT_CONNECT_ORIGIN);
  const url = new URL(issuer);
  const local =
    process.env.NODE_ENV !== "production" &&
    ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid Blind Spot Connect origin");
  return {
    origin: url.origin,
    resource: new URL("/api/mcp", url),
    writes: process.env.BLIND_SPOT_CONNECT_WRITES === "true",
    geminiRegistry: process.env.BLIND_SPOT_CONNECT_GEMINI_REGISTRY === "true",
    geminiPersistentRefresh:
      process.env.BLIND_SPOT_CONNECT_GEMINI_PERSISTENT_REFRESH === "true",
    clients: z
      .array(staticClient)
      .max(50)
      .parse(JSON.parse(process.env.BLIND_SPOT_CONNECT_CLIENTS ?? "[]")),
    redirects: z
      .array(redirect)
      .max(30)
      .parse(
        JSON.parse(
          process.env.BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS ?? "[]",
        ),
      ),
  };
}

export async function registrationRedirects(settings: Config) {
  if (!settings.geminiRegistry) return settings.redirects;
  const [row] =
    await sql`select config_value from mcp_configuration where config_key='gemini'`;
  const result = geminiRedirects.safeParse(row?.config_value?.redirect_uris ?? []);
  if (!result.success) {
    console.warn("Blind Spot Connect Gemini redirect registry rejected");
    return settings.redirects;
  }
  return [...settings.redirects, ...result.data];
}

export function audit(event: string, uid: string, client?: string) {
  console.info("Blind Spot Connect", {
    event,
    account: digest(uid),
    application: client,
  });
}

export async function limit(key: string, maximum: number) {
  const minute = Math.floor(Date.now() / 60000);
  const bucket = digest("mcp:" + key + ":" + minute);
  const [row] = await sql`
    insert into rate_limits(bucket_key,window_started_at,request_count,expires_at)
    values(${bucket},date_trunc('minute',now()),1,now()+interval '2 minutes')
    on conflict(bucket_key) do update
      set request_count=rate_limits.request_count+1,
          expires_at=excluded.expires_at
    returning request_count
  `;
  if (row.request_count > maximum)
    throw Object.assign(
      new Error("Too many requests. Try again in a minute."),
      { statusCode: 429 },
    );
}

async function ephemeral(
  kind: string,
  value: string,
  tx: any = sql,
) {
  const [row] = await tx`
    select state_hash,kind,user_id,client_id,payload,expires_at,consumed_at
    from mcp_ephemeral
    where state_hash=${stateHash(kind, value)} and kind=${kind}
  `;
  return row as
    | {
        state_hash: string;
        kind: string;
        user_id: string | null;
        client_id: string | null;
        payload: Record<string, any>;
        expires_at: Date;
        consumed_at: Date | null;
      }
    | undefined;
}
async function putEphemeral(
  kind: string,
  value: string,
  payload: Record<string, any>,
  expiresAt: Date,
  tx: any = sql,
) {
  await tx`
    insert into mcp_ephemeral(state_hash,kind,user_id,client_id,payload,expires_at)
    values(
      ${stateHash(kind, value)},
      ${kind},
      ${payload.uid ?? null},
      ${payload.clientId ?? null},
      ${tx.json(payload)},
      ${expiresAt}
    )
  `;
}
async function activeIdentity(uid: string, tx: any = sql) {
  const [row] = await tx`
    select id from users where id=${uid} and deleting=false
  `;
  return !!row;
}
async function requireActiveAccount(uid: string, tx: any = sql) {
  if (!(await activeIdentity(uid, tx)))
    throw Object.assign(new Error("Account is unavailable"), {
      statusCode: 410,
    });
  const [deletion] = await tx`
    select 1 from account_deletions
    where user_id=${uid} and status not in ('completed','failed')
  `;
  if (deletion)
    throw Object.assign(new Error("Account deletion has been requested"), {
      statusCode: 410,
    });
}
function approval(mode: string | null | undefined): ConnectApprovalMode {
  return mode === "always_allow" ? "allow" : "ask";
}
function approvalDb(mode: ConnectApprovalMode) {
  return mode === "allow" ? "always_allow" : "always_ask";
}
function canReplace(
  previous: Pick<Grant, "clientId" | "host">,
  incoming: Pick<Grant, "clientId" | "host">,
) {
  if (previous.clientId === incoming.clientId) return true;
  const platform = connectPlatformForHost(incoming.host);
  return (
    platform !== "other" && connectPlatformForHost(previous.host) === platform
  );
}
async function grantsFor(uid: string, tx: any = sql) {
  const rows = await tx`
    select id,grant_handle,user_id,client_id,client_name,client_host,
           scopes,approval_mode,connected_at,grant_expires_at,revoked_at
    from mcp_grants where user_id=${uid}
  `;
  return rows as any[];
}
function grantFromRow(row: any): Grant {
  return {
    id: row.grant_handle,
    clientId: row.client_id,
    name: row.client_name ?? row.client_host ?? "Application",
    host: row.client_host ?? "",
    scopes: row.scopes as Scope[],
    connectedAt: new Date(row.connected_at).toISOString(),
    expires: new Date(row.grant_expires_at).getTime(),
    approvalMode: approval(row.approval_mode),
  };
}
async function matchingGrant(
  uid: string,
  p: Pick<Principal, "clientId" | "grantId">,
  tx: any = sql,
) {
  const [row] = await tx`
    select id,grant_handle,user_id,client_id,client_name,client_host,
           scopes,approval_mode,connected_at,grant_expires_at
    from mcp_grants
    where user_id=${uid} and client_id=${p.clientId}
      and grant_handle=${p.grantId} and revoked_at is null
      and grant_expires_at>now()
    limit 1
  `;
  return row as any | undefined;
}
async function activeGrant(uid: string, p: Principal, tx: any = sql) {
  return !!(await matchingGrant(uid, p, tx));
}
function clientSecretExpired(client: any) {
  return (
    client.info.client_secret_expires_at !== undefined &&
    client.info.client_secret_expires_at <= Math.floor(Date.now() / 1000)
  );
}

export function oauth(settings: Config) {
  const resource = settings.resource.href;
  const available = scopes.filter(
    (scope) => settings.writes || !scope.endsWith(":write"),
  );
  const configured = new Map(
    settings.clients.map((client) => [
      client.client_id,
      { ...client, token_endpoint_auth_method: "none" },
    ]),
  );
  const audience = (target?: URL) => {
    if (target && target.href !== resource)
      throw new InvalidTargetError("Unknown resource");
  };
  const registrationEnabled =
    settings.redirects.length > 0 || settings.geminiRegistry;

  async function lookupClient(id: string) {
    if (!clientId.safeParse(id).success) return;
    const provisioned = configured.get(id);
    if (provisioned) {
      // Static clients also need a database row because grants reference
      // mcp_clients.client_id through a foreign key.
      await sql`
        insert into mcp_clients(
          client_id,client_name,redirect_uris,grant_types,response_types,
          token_endpoint_auth_method,metadata,expires_at
        ) values(
          ${provisioned.client_id},
          ${provisioned.client_name},
          ${sql.array(provisioned.redirect_uris, 1009)},
          ${sql.array(["authorization_code", "refresh_token"], 1009)},
          ${sql.array(["code"], 1009)},
          'none',
          ${sql.json({ static: true })},
          null
        )
        on conflict(client_id) do update set
          client_name=excluded.client_name,
          redirect_uris=excluded.redirect_uris,
          grant_types=excluded.grant_types,
          response_types=excluded.response_types,
          token_endpoint_auth_method='none',
          metadata=excluded.metadata,
          expires_at=null
      `;
      return { info: provisioned, secretHash: undefined };
    }
    if (!registrationEnabled) return;
    const [row] = await sql`
      select client_id,client_name,redirect_uris,token_endpoint_auth_method,
             client_secret_hash,metadata,expires_at
      from mcp_clients where client_id=${id}
    `;
    if (!row || !row.expires_at || new Date(row.expires_at).getTime() <= Date.now())
      return;
    const metadata = row.metadata ?? {};
    const info: OAuthClientInformationFull = {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: row.redirect_uris,
      token_endpoint_auth_method: row.token_endpoint_auth_method,
      client_id_issued_at: metadata.client_id_issued_at,
      client_secret_expires_at: metadata.client_secret_expires_at,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
    const approved = await registrationRedirects(settings);
    if (info.redirect_uris.every((uri) => approved.includes(uri)))
      return { info, secretHash: row.client_secret_hash as string | undefined };
  }

  const clientsStore: OAuthServerProvider["clientsStore"] = {
    async getClient(id) {
      return (await lookupClient(id))?.info;
    },
    ...(registrationEnabled
      ? {
          async registerClient(
            input: Omit<OAuthClientInformationFull, "client_id">,
          ) {
            const method = clientAuthMethod.safeParse(
              input.token_endpoint_auth_method ?? "client_secret_basic",
            );
            if (!method.success)
              throw new InvalidClientMetadataError("Unsupported client auth method");
            if (
              !input.redirect_uris.length ||
              input.redirect_uris.length > 6 ||
              !input.redirect_uris.every((uri) => redirect.safeParse(uri).success)
            )
              throw new InvalidClientMetadataError("Invalid redirect URI");
            const approved = await registrationRedirects(settings);
            if (!input.redirect_uris.every((uri) => approved.includes(uri)))
              throw new InvalidClientMetadataError("Unapproved redirect URI");
            if (
              input.grant_types?.some(
                (type) => !["authorization_code", "refresh_token"].includes(type),
              ) ||
              input.response_types?.some((type) => type !== "code")
            )
              throw new InvalidClientMetadataError("Unsupported OAuth grant");
            const confidential = method.data !== "none";
            const clientSecret = confidential ? secret() : undefined;
            const issuedAt = Math.floor(Date.now() / 1000);
            const registered = {
              client_id: "dcr_" + secret(),
              client_name: (
                input.client_name?.trim() ||
                new URL(input.redirect_uris[0]).hostname
              ).slice(0, 100),
              redirect_uris: input.redirect_uris,
              token_endpoint_auth_method: method.data,
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              client_id_issued_at: issuedAt,
              ...(confidential
                ? { client_secret_expires_at: issuedAt + registrationSeconds }
                : {}),
            };
            await sql`
              insert into mcp_clients(
                client_id,client_secret_hash,client_name,redirect_uris,
                grant_types,response_types,token_endpoint_auth_method,metadata,expires_at
              ) values(
                ${registered.client_id},
                ${clientSecret ? digest(clientSecret) : null},
                ${registered.client_name},
                ${sql.array(registered.redirect_uris, 1009)},
                ${sql.array(registered.grant_types, 1009)},
                ${sql.array(registered.response_types, 1009)},
                ${registered.token_endpoint_auth_method},
                ${sql.json({
                  client_id_issued_at: issuedAt,
                  client_secret_expires_at: registered.client_secret_expires_at,
                })},
                ${new Date((issuedAt + registrationSeconds) * 1000)}
              )
            `;
            return {
              ...registered,
              ...(clientSecret ? { client_secret: clientSecret } : {}),
            };
          },
        }
      : {}),
  };

  async function authenticateClient(
    id: string,
    method: string,
    credential?: string,
  ) {
    const client = await lookupClient(id);
    if (!client || method !== client.info.token_endpoint_auth_method)
      return false;
    if (method === "none")
      return !client.secretHash && credential === undefined;
    if (
      !credential ||
      !client.secretHash ||
      !/^[0-9a-f]{64}$/.test(client.secretHash) ||
      !client.info.client_secret_expires_at ||
      clientSecretExpired(client)
    )
      return false;
    return timingSafeEqual(
      Buffer.from(digest(credential), "hex"),
      Buffer.from(client.secretHash, "hex"),
    );
  }

  function persistentFor(client: OAuthClientInformationFull) {
    return (
      settings.geminiPersistentRefresh &&
      (client.token_endpoint_auth_method === "client_secret_post" ||
        client.token_endpoint_auth_method === "client_secret_basic") &&
      client.redirect_uris.every(geminiRedirect)
    );
  }
  function validateCode(row: any, client: string) {
    if (
      !row ||
      new Date(row.expires_at).getTime() <= Date.now() ||
      row.payload.clientId !== client ||
      row.payload.resource !== resource
    )
      throw new InvalidGrantError("Invalid or expired authorization code");
    return row.payload;
  }
  async function issue(
    tx: any,
    principal: Principal,
    persistent: boolean,
    existingRefresh?: { token: string; stateHash: string },
  ) {
    const access = secret();
    const refresh = existingRefresh?.token ?? secret();
    const accessExpires = expiry(accessSeconds * 1000);
    await putEphemeral(
      "access",
      access,
      { ...principal, resource },
      accessExpires,
      tx,
    );
    const refreshExpires = expiry(refreshMillis);
    if (existingRefresh) {
      await tx`
        update mcp_ephemeral
        set payload=payload || ${tx.json({ scopes: principal.scopes })},
            expires_at=${refreshExpires},consumed_at=null
        where state_hash=${existingRefresh.stateHash}
      `;
    } else {
      await putEphemeral(
        "refresh",
        refresh,
        { ...principal, resource, persistent },
        refreshExpires,
        tx,
      );
    }
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: accessSeconds,
      scope: principal.scopes.join(" "),
    };
  }

  const provider: OAuthServerProvider = {
    clientsStore,
    async authorize(client, params: AuthorizationParams, res) {
      audience(params.resource);
      if (
        !client.redirect_uris.includes(params.redirectUri) ||
        !handle.safeParse(params.codeChallenge).success ||
        authorizationStateError(params.state)
      )
        throw new InvalidRequestError(
          "A registered redirect URI, S256 challenge and state are required",
        );
      const requested = [
        ...new Set(
          params.scopes?.length
            ? params.scopes
            : ["topics:read", "reviews:read"],
        ),
      ] as Scope[];
      if (!requested.every((scope) => available.includes(scope)))
        throw new InvalidScopeError("Unknown or disabled scope");
      const id = secret();
      const browser = secret();
      await putEphemeral(
        "consent",
        id,
        {
          clientId: client.client_id,
          name: client.client_name || new URL(params.redirectUri).hostname,
          redirectUri: params.redirectUri,
          scopes: requested,
          challenge: params.codeChallenge,
          state: params.state,
          browser: digest(browser),
          resource,
        },
        expiry(600_000),
      );
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.cookie("__session", browser, {
        path: "/api/v1/connect",
        httpOnly: true,
        sameSite: "lax",
        secure: settings.origin.startsWith("https:"),
        maxAge: 600_000,
      });
      res.redirect(302, settings.origin + "/connect/authorize#" + id);
    },
    async challengeForAuthorizationCode(client, code) {
      if (!handle.safeParse(code).success)
        throw new InvalidGrantError("Invalid authorization code");
      return validateCode(await ephemeral("code", code), client.client_id)
        .challenge;
    },
    async exchangeAuthorizationCode(
      client,
      code,
      _verifier,
      redirectUri,
      target,
    ) {
      audience(target);
      return sql.begin(async (tx) => {
        const row = validateCode(await ephemeral("code", code, tx), client.client_id);
        if (row.redirectUri !== redirectUri)
          throw new InvalidGrantError("Invalid authorization grant or redirect URI");
        if (!(await activeIdentity(row.uid, tx)))
          throw new InvalidGrantError("Account is unavailable");
        const [account] = await tx`
          select authorization_reset from mcp_accounts where user_id=${row.uid} for update
        `;
        const pending = row.pendingGrant as PendingGrant | undefined;
        if (pending) {
          const all = await grantsFor(row.uid, tx);
          await tx`
            update mcp_grants set revoked_at=now(),updated_at=now()
            where user_id=${row.uid} and revoked_at is null
              and grant_expires_at<=now()
          `;
          const active = all.filter(
            (g) =>
              !g.revoked_at &&
              new Date(g.grant_expires_at).getTime() > Date.now(),
          );
          const reset = account?.authorization_reset;
          if (reset && reset.until > Date.now() && reset.id !== pending.resetId)
            throw new InvalidGrantError("Authorization was reset. Start again");
          if (pending.replace) {
            const previous = active.find(
              (g) =>
                g.grant_handle === pending.replace!.id &&
                g.client_id === pending.replace!.clientId,
            );
            if (
              !previous ||
              !canReplace(
                { clientId: previous.client_id, host: previous.client_host },
                { clientId: row.clientId, host: pending.host },
              )
            )
              throw new InvalidGrantError("The connection selected for replacement has changed");
            await tx`
              update mcp_grants set revoked_at=now(),access_token_hash=null,
                refresh_token_hash=null,updated_at=now()
              where id=${previous.id}
            `;
          }
          if (
            active.some((g) => g.client_id === row.clientId && g.grant_handle !== pending.replace?.id) ||
            (!pending.replace && active.length >= 25)
          )
            throw new InvalidGrantError("The connections have changed. Start authorization again");
          await tx`
            insert into mcp_grants(
              grant_handle,user_id,client_id,client_name,client_host,scopes,
              approval_mode,connected_at,grant_expires_at
            ) values(
              ${row.grantId},${row.uid},${row.clientId},${pending.name},
              ${pending.host},${tx.array(row.scopes,1009)},
              'always_ask',now(),now()+interval '90 days'
            )
          `;
          await tx`
            update mcp_accounts set authorization_reset=null,updated_at=now()
            where user_id=${row.uid}
          `;
        } else if (
          !(await activeGrant(row.uid, row as Principal, tx))
        ) {
          throw new InvalidGrantError("Invalid authorization grant or redirect URI");
        }
        await tx`
          delete from mcp_ephemeral
          where state_hash=${stateHash("code", code)}
        `;
        return issue(
          tx,
          {
            uid: row.uid,
            clientId: row.clientId,
            grantId: row.grantId,
            scopes: row.scopes,
          },
          persistentFor(client),
        );
      });
    },
    async exchangeRefreshToken(client, token, requested, target) {
      audience(target);
      if (!handle.safeParse(token).success)
        throw new InvalidGrantError("Invalid refresh token");
      const result = await sql.begin(async (tx) => {
        const row = await ephemeral("refresh", token, tx);
        if (
          !row ||
          !fresh(row) ||
          row.payload.clientId !== client.client_id ||
          row.payload.resource !== resource
        )
          throw new InvalidGrantError("Invalid or expired refresh token");
        const grant = await matchingGrant(row.payload.uid, row.payload as Principal, tx);
        if (!grant) throw new InvalidGrantError("Grant revoked");
        if (row.consumed_at) {
          await tx`
            update mcp_grants set revoked_at=now(),access_token_hash=null,
              refresh_token_hash=null,updated_at=now()
            where id=${grant.id}
          `;
          return { replayUid: row.payload.uid } as const;
        }
        const selected = requested ? [...new Set(requested)] : row.payload.scopes;
        if (!selected.every((scope: Scope) => row.payload.scopes.includes(scope)))
          throw new InvalidScopeError("Cannot expand the original scopes");
        const persistent =
          row.payload.persistent === true && persistentFor(client);
        if (!persistent)
          await tx`
            update mcp_ephemeral set consumed_at=now()
            where state_hash=${row.state_hash}
          `;
        return {
          tokens: await issue(
            tx,
            {
              uid: row.payload.uid,
              clientId: row.payload.clientId,
              grantId: row.payload.grantId,
              scopes: selected,
            },
            persistent,
            persistent
              ? { token, stateHash: row.state_hash }
              : undefined,
          ),
        };
      });
      if (result.tokens) return result.tokens;
      audit("refresh_replay", result.replayUid, client.client_id);
      throw new InvalidGrantError("Refresh token already used");
    },
    async verifyAccessToken(token) {
      if (!handle.safeParse(token).success)
        throw new InvalidTokenError("Invalid access token");
      const row = await ephemeral("access", token);
      if (
        !row ||
        !fresh(row) ||
        row.payload.resource !== resource ||
        !(await activeGrant(row.payload.uid, row.payload as Principal))
      )
        throw new InvalidTokenError("Invalid, expired or revoked token");
      if (!(await activeIdentity(row.payload.uid)))
        throw new InvalidTokenError("Account is unavailable");
      const granted = row.payload.scopes.filter((scope: Scope) =>
        available.includes(scope),
      );
      const principal: Principal = {
        uid: row.payload.uid,
        clientId: row.payload.clientId,
        grantId: row.payload.grantId,
        scopes: granted,
      };
      return {
        token,
        clientId: row.payload.clientId,
        scopes: granted,
        expiresAt: Math.floor(new Date(row.expires_at).getTime() / 1000),
        resource: settings.resource,
        extra: { principal },
      };
    },
    async revokeToken(client, { token }) {
      if (!handle.safeParse(token).success) return;
      const access = await ephemeral("access", token);
      const refresh = access ? undefined : await ephemeral("refresh", token);
      const row = access ?? refresh;
      if (row?.payload.clientId === client.client_id)
        await revoke(row.payload.uid, row.payload.clientId, row.payload.grantId);
    },
  };
  return { provider, available, authenticateClient };
}

function consentValid(row: any, browser?: string) {
  if (
    !row ||
    !fresh(row) ||
    !browser ||
    row.payload.browser !== digest(browser)
  )
    throw Object.assign(
      new Error("This authorization request has expired or was opened in another browser"),
      { statusCode: 404 },
    );
  return row.payload;
}

export async function inspectConsent(
  uid: string,
  id: string,
  browser?: string,
) {
  const row = consentValid(await ephemeral("consent", id), browser);
  if (row.uid && row.uid !== uid)
    throw Object.assign(new Error("Authorization belongs to another account"), { statusCode: 404 });
  const host = new URL(row.redirectUri).host;
  const all = await grantsFor(uid);
  const active = all.filter(
    (g) => !g.revoked_at && new Date(g.grant_expires_at).getTime() > Date.now(),
  );
  const existing = active.find((g) => g.client_id === row.clientId);
  const replacements = (existing ? [existing] : active)
    .filter((grant) =>
      canReplace(
        { clientId: grant.client_id, host: grant.client_host },
        { clientId: row.clientId, host },
      ),
    )
    .map((grant) => ({
      grantId: grant.grant_handle,
      name: grant.client_name,
      host: grant.client_host,
      connectedAt: new Date(grant.connected_at).toISOString(),
    }));
  return {
    name: row.name,
    host,
    scopes: row.scopes,
    replacementRequired: !!existing,
    replacements,
  };
}

export async function respondToConsent(
  uid: string,
  id: string,
  browser: string | undefined,
  selected: Scope[],
  replacementGrantId?: string,
) {
  const code = secret();
  const result = await sql.begin(async (tx) => {
    await requireActiveAccount(uid, tx);
    const row = consentValid(await ephemeral("consent", id, tx), browser);
    if (
      new Set(selected).size !== selected.length ||
      !selected.every((scope) => row.scopes.includes(scope))
    )
      throw Object.assign(new Error("Select only requested permissions"), { statusCode: 400 });
    const url = new URL(row.redirectUri);
    url.searchParams.set("state", row.state);
    if (selected.length) {
      const all = await grantsFor(uid, tx);
      const active = all.filter(
        (g) => !g.revoked_at && new Date(g.grant_expires_at).getTime() > Date.now(),
      );
      const existing = active.find((g) => g.client_id === row.clientId);
      const replacement = replacementGrantId
        ? active.find((g) => g.grant_handle === replacementGrantId)
        : undefined;
      if (
        (replacementGrantId &&
          (!replacement ||
            !canReplace(
              { clientId: replacement.client_id, host: replacement.client_host },
              { clientId: row.clientId, host: url.host },
            ))) ||
        (existing && existing.grant_handle !== replacement?.grant_handle)
      )
        throw Object.assign(new Error("Choose a current connection to replace"), { statusCode: 409 });
      if (!replacement && active.length >= 25)
        throw Object.assign(new Error("Disconnect an application before adding another"), { statusCode: 409 });
      const [account] = await tx`
        select authorization_reset from mcp_accounts where user_id=${uid} for update
      `;
      const reset = account?.authorization_reset;
      const pendingGrant: PendingGrant = {
        name: row.name,
        host: url.host,
        ...(reset && reset.until > Date.now() ? { resetId: reset.id } : {}),
        ...(replacement
          ? {
              replace: {
                id: replacement.grant_handle,
                clientId: replacement.client_id,
              },
            }
          : {}),
      };
      await putEphemeral(
        "code",
        code,
        {
          uid,
          clientId: row.clientId,
          grantId: secret(),
          scopes: selected,
          pendingGrant,
          resource: row.resource,
          challenge: row.challenge,
          redirectUri: row.redirectUri,
        },
        expiry(codeMillis),
        tx,
      );
      url.searchParams.set("code", code);
    } else {
      url.searchParams.set("error", "access_denied");
    }
    await tx`
      delete from mcp_ephemeral where state_hash=${stateHash("consent", id)}
    `;
    return { url: url.href, client: row.clientId };
  });
  audit(selected.length ? "consent_granted" : "consent_denied", uid, result.client);
  return { url: result.url };
}

export async function listConnections(uid: string) {
  const all = await grantsFor(uid);
  const now = Date.now();
  const active = all.filter(
    (g) => !g.revoked_at && new Date(g.grant_expires_at).getTime() > now,
  );
  const [account] = await sql`
    select recent_expiries from mcp_accounts where user_id=${uid}
  `;
  const expired: Partial<Record<ConnectPlatform, number>> = {
    ...(account?.recent_expiries ?? {}),
  };
  for (const grant of all) {
    if (!grant.revoked_at && new Date(grant.grant_expires_at).getTime() <= now) {
      const platform = connectPlatformForHost(grant.client_host);
      expired[platform] = Math.max(
        expired[platform] ?? 0,
        new Date(grant.grant_expires_at).getTime(),
      );
    }
  }
  const connectedPlatforms = new Set(
    active.map((g) => connectPlatformForHost(g.client_host)),
  );
  return {
    applications: active.map((g) => ({
      grantId: g.grant_handle,
      approvalMode: approval(g.approval_mode),
      clientId: g.client_id,
      name: g.client_name,
      host: g.client_host,
      scopes: g.scopes,
      connectedAt: new Date(g.connected_at).toISOString(),
    })),
    expiredPlatforms: connectPlatforms.filter(
      (platform) =>
        expired[platform] !== undefined &&
        !connectedPlatforms.has(platform) &&
        expired[platform]! + expiryNoticeMillis > now,
    ),
  };
}

export async function setApprovalMode(
  uid: string,
  clientId: string,
  grantId: string,
  approvalMode: ConnectApprovalMode,
) {
  const grant = await matchingGrant(uid, { clientId, grantId });
  if (!grant)
    throw Object.assign(new Error("Application grant is unavailable"), { statusCode: 404 });
  if (
    approvalMode === "allow" &&
    !(grant.scopes as Scope[]).some((scope) => scope.endsWith(":write"))
  )
    throw Object.assign(new Error("Write permissions are required"), { statusCode: 403 });
  await sql`
    update mcp_grants set approval_mode=${approvalDb(approvalMode)},updated_at=now()
    where id=${grant.id}
  `;
  audit("approval_mode_" + approvalMode, uid, clientId);
  return { approvalMode };
}

export async function revoke(uid: string, client?: string, expected?: string) {
  if (!client) {
    await requireActiveAccount(uid);
    await sql.begin(async (tx) => {
      await tx`
        update mcp_grants set revoked_at=now(),access_token_hash=null,
          refresh_token_hash=null,updated_at=now()
        where user_id=${uid} and revoked_at is null
      `;
      await tx`
        insert into mcp_accounts(user_id,authorization_reset,updated_at)
        values(${uid},${tx.json({ id: secret(), until: Date.now() + codeMillis })},now())
        on conflict(user_id) do update set
          authorization_reset=excluded.authorization_reset,updated_at=now()
      `;
    });
  } else {
    const [grant] = await sql`
      select id from mcp_grants
      where user_id=${uid} and client_id=${client} and revoked_at is null
        and (${expected ?? null}::text is null or grant_handle=${expected ?? null})
      order by created_at desc limit 1
    `;
    if (grant) {
      await sql`
        update mcp_grants set revoked_at=now(),access_token_hash=null,
          refresh_token_hash=null,updated_at=now()
        where id=${grant.id}
      `;
    }
  }
  audit(client ? "application_revoked" : "all_applications_revoked", uid, client);
}
