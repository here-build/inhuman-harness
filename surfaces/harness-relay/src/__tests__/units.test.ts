import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import { isAllowedEmail } from "../allowlist.js";
import { CLIENT_ID, makeIssuer, ORIGIN, testEnv, uniqueSub } from "./helpers.js";
import { buildDevCredential, parseDevCredential, verifyDevSecret } from "../auth/dev.js";
import { compileWhere, createDoAdapter, quoteIdent } from "../auth/do-adapter.js";
import { isSameOriginMutation, isSameOriginPost } from "../auth/index.js";
import { verifyAccessToken } from "../auth/jwt.js";
import { isMachineId } from "../machine-id.js";

describe("allowlist", () => {
  it("matches case-insensitively and trims", () => {
    expect(isAllowedEmail("A@x.com", " a@x.com , b@x.com")).toBe(true);
    expect(isAllowedEmail("c@x.com", "a@x.com,b@x.com")).toBe(false);
  });
  it("empty list or missing email admits nobody", () => {
    expect(isAllowedEmail("a@x.com", "")).toBe(false);
    expect(isAllowedEmail("a@x.com", " , ")).toBe(false);
    expect(isAllowedEmail(undefined, "a@x.com")).toBe(false);
  });
});

describe("machine id", () => {
  it("accepts url-safe bounded ids", () => {
    expect(isMachineId("m-1_A")).toBe(true);
    expect(isMachineId("a".repeat(64))).toBe(true);
  });
  it("rejects empty, long and unsafe ids", () => {
    for (const bad of ["", "a".repeat(65), "a/b", "a b", "a.b", "..", "a%2Fb"]) expect(isMachineId(bad)).toBe(false);
  });
});

describe("do-adapter", () => {
  it("rejects SQL-injection identifiers cleanly", () => {
    expect(quoteIdent("deviceCode")).toBe('"deviceCode"');
    for (const bad of ["", "1bad", 'user"; DROP TABLE session;--', "a-b", "a.b"]) {
      expect(() => quoteIdent(bad)).toThrow(/Invalid SQL identifier/);
    }
  });

  it("compiles parameterized WHERE clauses across operators and connectors", () => {
    const empty = compileWhere([]);
    expect(empty).toEqual({ clause: "", params: [] });

    const compiled = compileWhere([
      { field: "email", operator: "eq", value: "User@Example.COM", connector: "AND", mode: "insensitive" },
      { field: "emailVerified", operator: "ne", value: null, connector: "OR", mode: "sensitive" },
      { field: "name", operator: "contains", value: "100%_test", connector: "AND", mode: "insensitive" },
    ]);
    expect(compiled.clause).toBe(
      ' WHERE ((LOWER("email") = LOWER(?) OR "emailVerified" IS NOT NULL) AND INSTR(LOWER("name"), LOWER(?)) > 0)',
    );
    expect(compiled.params).toEqual(["User@Example.COM", "100%_test"]);
  });

  it("performs CRUD, sort, limit/offset, count, updateMany, and deleteMany against UserDO SQLite", async () => {
    const env = testEnv();
    const adapter = createDoAdapter(env)({} as never);
    const id1 = uniqueSub();
    const id2 = uniqueSub();
    const email1 = `${id1}@example.com`;
    const email2 = `${id2}@example.com`;
    const now = new Date("2026-11-24T12:00:00Z");

    type TestUserRow = {
      id: string;
      email: string;
      name: string;
      emailVerified: boolean;
      createdAt: Date;
      updatedAt: Date;
    };
    const u1 = await adapter.create<Record<string, unknown>, TestUserRow>({
      model: "user",
      forceAllowId: true,
      data: { id: id1, email: email1, name: "Alpha", emailVerified: true, createdAt: now, updatedAt: now },
    });
    const u2 = await adapter.create<Record<string, unknown>, TestUserRow>({
      model: "user",
      forceAllowId: true,
      data: { id: id2, email: email2, name: "Beta", emailVerified: false, createdAt: now, updatedAt: now },
    });
    expect(u1.id).toBe(id1);
    expect(u1.emailVerified).toBe(true);
    expect(u2.emailVerified).toBe(false);

    const fetched = await adapter.findOne<{ id: string; email: string; name: string }>({
      model: "user",
      where: [{ field: "email", operator: "eq", value: email1.toUpperCase(), mode: "insensitive" }],
    });
    expect(fetched).toMatchObject({ id: id1, name: "Alpha" });

    const many = await adapter.findMany<{ id: string; name: string }>({
      model: "user",
      where: [{ field: "id", operator: "in", value: [id1, id2] }],
      sortBy: { field: "name", direction: "desc" },
      limit: 1,
      offset: 1,
    });
    expect(many.map((row) => row.id)).toEqual([id1]);

    expect(
      await adapter.count({
        model: "user",
        where: [{ field: "id", operator: "in", value: [id1, id2] }],
      }),
    ).toBe(2);

    const updated = await adapter.update<{ id: string; name: string }>({
      model: "user",
      where: [{ field: "id", value: id1 }],
      update: { name: "Alpha Updated" },
    });
    expect(updated).toMatchObject({ id: id1, name: "Alpha Updated" });

    const updatedCount = await adapter.updateMany({
      model: "user",
      where: [{ field: "id", operator: "in", value: [id1, id2] }],
      update: { emailVerified: true },
    });
    expect(updatedCount).toBe(2);

    await adapter.delete({ model: "user", where: [{ field: "id", value: id1 }] });
    expect(await adapter.findOne({ model: "user", where: [{ field: "id", value: id1 }] })).toBeNull();

    const deletedCount = await adapter.deleteMany({
      model: "user",
      where: [{ field: "id", value: id2 }],
    });
    expect(deletedCount).toBe(1);
    expect(await adapter.count({ model: "user", where: [{ field: "id", operator: "in", value: [id1, id2] }] })).toBe(0);
  });
});

describe("isSameOriginPost", () => {
  const url = new URL(`${ORIGIN}/auth/logout`);
  it("allows same-origin or non-browser requests and rejects cross-site Origin / Sec-Fetch-Site / Referer", () => {
    expect(isSameOriginPost(new Request(url, { method: "POST", headers: { origin: ORIGIN } }), url)).toBe(true);
    expect(
      isSameOriginPost(new Request(url, { method: "POST", headers: { "sec-fetch-site": "same-origin" } }), url),
    ).toBe(true);
    expect(isSameOriginPost(new Request(url, { method: "POST" }), url)).toBe(true);
    expect(
      isSameOriginPost(new Request(url, { method: "POST", headers: { origin: "https://evil.example" } }), url),
    ).toBe(false);
    expect(isSameOriginPost(new Request(url, { method: "POST", headers: { origin: "null" } }), url)).toBe(false);
    expect(
      isSameOriginPost(new Request(url, { method: "POST", headers: { "sec-fetch-site": "cross-site" } }), url),
    ).toBe(false);
    expect(
      isSameOriginPost(new Request(url, { method: "POST", headers: { referer: "https://evil.example/p" } }), url),
    ).toBe(false);
  });
});

describe("isSameOriginMutation", () => {
  const url = new URL(`${ORIGIN}/m/m1/rpc/runtime/sessions`);
  it("requires explicit same-origin Origin and rejects missing, opaque, cross-origin, or cross-site requests", () => {
    expect(isSameOriginMutation(new Request(url, { method: "POST", headers: { origin: ORIGIN } }), url)).toBe(true);
    expect(
      isSameOriginMutation(
        new Request(url, { method: "PUT", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } }),
        url,
      ),
    ).toBe(true);
    expect(isSameOriginMutation(new Request(url, { method: "POST" }), url)).toBe(false);
    expect(isSameOriginMutation(new Request(url, { method: "POST", headers: { origin: "null" } }), url)).toBe(false);
    expect(
      isSameOriginMutation(new Request(url, { method: "DELETE", headers: { origin: "https://evil.example" } }), url),
    ).toBe(false);
    expect(
      isSameOriginMutation(
        new Request(url, { method: "PATCH", headers: { origin: ORIGIN, "sec-fetch-site": "cross-site" } }),
        url,
      ),
    ).toBe(false);
  });
});

describe("dev credential", () => {
  it("parses sub and a dotted email and verifies secrets constant-time", async () => {
    const c = buildDevCredential("s3", "u1", "a.b@x.com");
    expect(await parseDevCredential(c, "s3")).toEqual({ sub: "u1", email: "a.b@x.com" });
    expect(await verifyDevSecret("s3", "s3")).toBe(true);
    expect(await verifyDevSecret("other", "s3")).toBe(false);
    expect(await verifyDevSecret("", "s3")).toBe(false);
    expect(await verifyDevSecret("s3", undefined)).toBe(false);
  });
  it("is unreachable without the secret or with a wrong or different-length one", async () => {
    const c = buildDevCredential("s3", "u1", "a@x.com");
    expect(await parseDevCredential(c, undefined)).toBeUndefined();
    expect(await parseDevCredential(c, "")).toBeUndefined();
    expect(await parseDevCredential(c, "other")).toBeUndefined();
    expect(await parseDevCredential(c, "s")).toBeUndefined();
    expect(await parseDevCredential(c, "s3-longer")).toBeUndefined();
    expect(await parseDevCredential("dev.s3.u1", "s3")).toBeUndefined();
    expect(await parseDevCredential("dev.s3.u1.", "s3")).toBeUndefined();
  });
});

describe("verifyAccessToken", () => {
  it("accepts a valid token and returns sub", async () => {
    const { jwks, sign } = await makeIssuer();
    expect(await verifyAccessToken(await sign("u1"), CLIENT_ID, jwks)).toEqual({ ok: true, sub: "u1" });
  });
  it("flags expiry", async () => {
    const { jwks, sign } = await makeIssuer();
    const t = await sign("u1", { expiresIn: Math.floor(Date.now() / 1000) - 60 });
    expect(await verifyAccessToken(t, CLIENT_ID, jwks)).toEqual({ ok: false, expired: true });
  });
  it("rejects wrong issuer, foreign key and junk", async () => {
    const a = await makeIssuer();
    const b = await makeIssuer();
    expect(await verifyAccessToken(await a.sign("u1", { issuer: "https://evil" }), CLIENT_ID, a.jwks)).toEqual({
      ok: false,
      expired: false,
    });
    expect(await verifyAccessToken(await b.sign("u1"), CLIENT_ID, a.jwks)).toEqual({ ok: false, expired: false });
    expect(await verifyAccessToken("junk", CLIENT_ID, a.jwks)).toEqual({ ok: false, expired: false });
  });
  it("rejects alg none", async () => {
    const { jwks } = await makeIssuer();
    const t = new SignJWT({}).setProtectedHeader({ alg: "none" }).setSubject("u1").toString();
    expect((await verifyAccessToken(String(t), CLIENT_ID, jwks)).ok).toBe(false);
  });
});
