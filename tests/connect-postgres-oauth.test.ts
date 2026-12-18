import { afterEach, describe, expect, it } from "vitest";
import {
  authorizationStateError,
  config,
  handle,
  scopes,
} from "../apps/api/src/connect/oauth.ts";

const keys = [
  "BLIND_SPOT_CONNECT_ENABLED",
  "BLIND_SPOT_CONNECT_ORIGIN",
  "BLIND_SPOT_CONNECT_WRITES",
  "BLIND_SPOT_CONNECT_GEMINI_REGISTRY",
  "BLIND_SPOT_CONNECT_GEMINI_PERSISTENT_REFRESH",
  "BLIND_SPOT_CONNECT_CLIENTS",
  "BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS",
  "NODE_ENV",
] as const;
const previous = new Map(keys.map((key) => [key, process.env[key]]));
afterEach(() => {
  for (const key of keys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("PostgreSQL MCP OAuth configuration", () => {
  it("remains disabled unless explicitly enabled", () => {
    delete process.env.BLIND_SPOT_CONNECT_ENABLED;
    expect(config()).toBeNull();
  });

  it("rejects an insecure production origin", () => {
    process.env.BLIND_SPOT_CONNECT_ENABLED = "true";
    process.env.NODE_ENV = "production";
    process.env.BLIND_SPOT_CONNECT_ORIGIN = "http://localhost:3001";
    process.env.BLIND_SPOT_CONNECT_CLIENTS = "[]";
    process.env.BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS = "[]";
    expect(() => config()).toThrow("Invalid Blind Spot Connect origin");
  });

  it("accepts the local stateless MCP origin without enabling writes", () => {
    process.env.BLIND_SPOT_CONNECT_ENABLED = "true";
    process.env.NODE_ENV = "development";
    process.env.BLIND_SPOT_CONNECT_ORIGIN = "http://localhost:3001";
    process.env.BLIND_SPOT_CONNECT_CLIENTS = "[]";
    process.env.BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS = "[]";
    const value = config();
    expect(value?.resource.href).toBe("http://localhost:3001/api/mcp");
    expect(value?.writes).toBe(false);
  });

  it("validates OAuth handles and bounded state", () => {
    expect(handle.safeParse("a".repeat(43)).success).toBe(true);
    expect(handle.safeParse("short").success).toBe(false);
    expect(authorizationStateError(undefined)).toBe("missing_state");
    expect(authorizationStateError("x".repeat(6001))).toBe("oversized_state");
    expect(authorizationStateError("valid-state")).toBeUndefined();
  });

  it("exposes only the existing least-privilege scope set", () => {
    expect(scopes).toEqual([
      "topics:read",
      "topics:write",
      "reviews:read",
      "reviews:write",
      "reviews:history:read",
    ]);
  });
});
