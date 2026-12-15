import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { verifyOwnerAccessToken } from "../apps/api/src/supabase-auth.ts";

describe("Supabase single-owner API authentication", () => {
  let server: Server;
  let baseUrl = "";
  let privateKey: CryptoKey;
  let previousUrl: string | undefined;
  let previousEmail: string | undefined;

  beforeAll(async () => {
    previousUrl = process.env.SUPABASE_URL;
    previousEmail = process.env.OWNER_EMAIL;
    const pair = await generateKeyPair("ES256");
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    const keys = [{ ...jwk, kid: "bsi-auth-test", alg: "ES256", use: "sig" }];
    server = createServer((req, res) => {
      if (req.url !== "/auth/v1/.well-known/jwks.json") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Test JWKS server did not bind to a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    process.env.SUPABASE_URL = baseUrl;
    process.env.OWNER_EMAIL = "owner@example.test";
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousEmail === undefined) delete process.env.OWNER_EMAIL;
    else process.env.OWNER_EMAIL = previousEmail;
  });

  async function bearer(
    email: string,
    claims: Record<string, unknown> = {},
  ) {
    const token = await new SignJWT({
      email,
      role: "authenticated",
      is_anonymous: false,
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", kid: "bsi-auth-test" })
      .setIssuer(`${baseUrl}/auth/v1`)
      .setAudience("authenticated")
      .setSubject("d2b4c1c0-6d7d-4c0a-a8d2-6b32f1c6c9d1")
      .setExpirationTime("5m")
      .sign(privateKey);
    return `Bearer ${token}`;
  }

  it("rejects requests without a bearer token", async () => {
    await expect(verifyOwnerAccessToken(undefined)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it("rejects a different Google account", async () => {
    await expect(
      verifyOwnerAccessToken(await bearer("other@example.test")),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects anonymous JWTs", async () => {
    await expect(
      verifyOwnerAccessToken(
        await bearer("owner@example.test", { is_anonymous: true }),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("accepts only the configured owner identity", async () => {
    await expect(
      verifyOwnerAccessToken(await bearer("OWNER@example.test")),
    ).resolves.toEqual({
      userId: "d2b4c1c0-6d7d-4c0a-a8d2-6b32f1c6c9d1",
      email: "owner@example.test",
    });
  });
});
