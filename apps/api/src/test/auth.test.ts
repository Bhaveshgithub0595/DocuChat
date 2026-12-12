import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { config, cookieSecureFor } from "../config.js";

const app = createApp();
const email = `t${Date.now()}@example.com`;
// A legitimate same-origin browser request, as the web app sends it.
const same = (t: request.Test) => t.set("Origin", config.webOrigin).set("X-Requested-With", "docuchat");

afterAll(async () => {
  await pool.query("DELETE FROM users WHERE email=$1", [email]);
  await pool.end();
});

describe("auth", () => {
  it("signs up, reads /me via cookie, rejects wrong password, rejects duplicates", async () => {
    const agent = request.agent(app);
    const res = await same(agent.post("/auth/signup")).send({ email, password: "password123" }).expect(201);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    await agent.get("/auth/me").expect(200);
    await request(app).get("/auth/me").expect(401);
    await same(request(app).post("/auth/login")).send({ email, password: "wrongpass1" }).expect(401);
    await same(request(app).post("/auth/signup")).send({ email, password: "password123" }).expect(409);
  });

  it("logout ends the session", async () => {
    const agent = request.agent(app);
    await same(agent.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await agent.get("/auth/me").expect(200);
    await same(agent.post("/auth/logout")).expect(204);
    await agent.get("/auth/me").expect(401);
  });

  it("logout revokes the issued JWT server-side, not just the browser cookie", async () => {
    const agent = request.agent(app);
    const login = await same(agent.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    const saved = String(login.headers["set-cookie"]).split(";")[0]; // the token a thief could have copied
    await request(app).get("/auth/me").set("Cookie", saved).expect(200);
    await same(agent.post("/auth/logout")).expect(204);
    await request(app).get("/auth/me").set("Cookie", saved).expect(401);
    const fresh = request.agent(app);
    await same(fresh.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await fresh.get("/auth/me").expect(200);
  });

  it("logout signs out the user's other sessions too, and without a valid cookie it only clears it", async () => {
    const a = request.agent(app);
    const b = request.agent(app);
    await same(a.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await same(b.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await same(a.post("/auth/logout")).expect(204);
    await b.get("/auth/me").expect(401);
    const before = (await pool.query("SELECT token_version FROM users WHERE email=$1", [email])).rows[0].token_version;
    await same(request(app).post("/auth/logout")).expect(204);
    await same(request(app).post("/auth/logout")).set("Cookie", "cwyd_token=abc.def.ghi").expect(204);
    expect((await pool.query("SELECT token_version FROM users WHERE email=$1", [email])).rows[0].token_version).toBe(before);
  });

  it("logout with validly signed but malformed claims clears the cookie and changes nothing", async () => {
    const { rows } = await pool.query("SELECT id, token_version FROM users WHERE email=$1", [email]);
    const { id, token_version } = rows[0];
    const sign = (claims: object) => jwt.sign(claims, config.jwtSecret, { algorithm: "HS256", expiresIn: "1h" });
    const bad = [
      { sub: id }, // tv missing
      { sub: id, tv: -1 },
      { sub: id, tv: 1.5 },
      { sub: id, tv: "0" },
      { tv: token_version }, // sub missing
      { sub: "", tv: token_version },
      { sub: 123, tv: token_version },
      { sub: "not-a-uuid", tv: token_version },
    ];
    for (const claims of bad) {
      const res = await same(request(app).post("/auth/logout")).set("Cookie", `cwyd_token=${sign(claims)}`).expect(204);
      expect(String(res.headers["set-cookie"])).toMatch(/cwyd_token=;/);
    }
    expect((await pool.query("SELECT token_version FROM users WHERE id=$1", [id])).rows[0].token_version).toBe(token_version);
    const expired = jwt.sign({ sub: id, tv: token_version }, config.jwtSecret, { algorithm: "HS256", expiresIn: -10 });
    await same(request(app).post("/auth/logout")).set("Cookie", `cwyd_token=${expired}`).expect(204);
    expect((await pool.query("SELECT token_version FROM users WHERE id=$1", [id])).rows[0].token_version).toBe(token_version);
  });

  it("gives the same error for unknown email and wrong password", async () => {
    const a = await same(request(app).post("/auth/login")).send({ email, password: "wrongpass1" });
    const b = await same(request(app).post("/auth/login")).send({ email: "nobody@example.com", password: "wrongpass1" });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body).toEqual(b.body);
  });

  it("stores an argon2 hash, never the plain password", async () => {
    const { rows } = await pool.query("SELECT password_hash FROM users WHERE email=$1", [email]);
    expect(rows[0].password_hash).toMatch(/^\$argon2/);
    expect(rows[0].password_hash).not.toContain("password123");
  });

  it("rejects bad input with 400 (short password, malformed JSON) and forged tokens with 401", async () => {
    await same(request(app).post("/auth/signup")).send({ email: "a@b.com", password: "123" }).expect(400);
    await same(request(app).post("/auth/login")).set("Content-Type", "application/json").send("{bad json").expect(400);
    await request(app).get("/auth/me").set("Cookie", "cwyd_token=abc.def.ghi").expect(401);
  });

  it("stores the optional full name and returns it from signup, login and /me", async () => {
    const named = `n${Date.now()}@example.com`;
    const agent = request.agent(app);
    const s = await same(agent.post("/auth/signup")).send({ email: named, password: "password123", name: "Ada Lovelace" }).expect(201);
    expect(s.body.name).toBe("Ada Lovelace");
    expect((await agent.get("/auth/me").expect(200)).body.name).toBe("Ada Lovelace");
    expect((await same(request(app).post("/auth/login")).send({ email: named, password: "password123" }).expect(200)).body.name).toBe("Ada Lovelace");
    await pool.query("DELETE FROM users WHERE email=$1", [named]);
  });

  it("signs out all existing sessions when token_version changes, while a fresh login works", async () => {
    const old = request.agent(app);
    await same(old.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await old.get("/auth/me").expect(200);
    await pool.query("UPDATE users SET token_version=token_version+1 WHERE email=$1", [email]);
    await old.get("/auth/me").expect(401);
    const fresh = request.agent(app);
    await same(fresh.post("/auth/login")).send({ email, password: "password123" }).expect(200);
    await fresh.get("/auth/me").expect(200);
  });

  it("has no Google sign-in routes", async () => {
    await request(app).get("/auth/google").expect(404);
    await request(app).get("/auth/google/callback").expect(404);
  });

  describe("cookie Secure flag (cookieSecureFor)", () => {
    const prod = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    it("outside production it follows COOKIE_SECURE and defaults to false", () => {
      expect(cookieSecureFor({} as NodeJS.ProcessEnv)).toBe(false);
      expect(cookieSecureFor({ NODE_ENV: "development", COOKIE_SECURE: "true" } as NodeJS.ProcessEnv)).toBe(true);
    });
    it("in production it is Secure by default, also for an https origin", () => {
      expect(cookieSecureFor(prod)).toBe(true);
      expect(cookieSecureFor({ ...prod, WEB_ORIGIN: "https://docs.example.com" })).toBe(true);
      expect(cookieSecureFor({ ...prod, COOKIE_SECURE: "true", WEB_ORIGIN: "https://docs.example.com" })).toBe(true);
    });
    it("in production COOKIE_SECURE=false is allowed only for plain-http localhost (local Docker)", () => {
      expect(cookieSecureFor({ ...prod, COOKIE_SECURE: "false" })).toBe(false);
      expect(cookieSecureFor({ ...prod, COOKIE_SECURE: "false", WEB_ORIGIN: "http://localhost:3000" })).toBe(false);
      expect(cookieSecureFor({ ...prod, COOKIE_SECURE: "false", WEB_ORIGIN: "http://127.0.0.1:3000" })).toBe(false);
    });
    it("in production an insecure cookie for any other origin, or a bad value, stops startup", () => {
      expect(() => cookieSecureFor({ ...prod, COOKIE_SECURE: "false", WEB_ORIGIN: "https://docs.example.com" })).toThrow(/COOKIE_SECURE=false/);
      expect(() => cookieSecureFor({ ...prod, COOKIE_SECURE: "false", WEB_ORIGIN: "http://docs.example.com" })).toThrow(/COOKIE_SECURE=false/);
      expect(() => cookieSecureFor({ ...prod, COOKIE_SECURE: "false", WEB_ORIGIN: "http://localhost.evil.example" })).toThrow();
      expect(() => cookieSecureFor({ ...prod, COOKIE_SECURE: "0" })).toThrow(/true.*false/);
    });
  });

  describe("CSRF guard on login, signup and logout", () => {
    const body = { email, password: "password123" };
    const routes = ["/auth/login", "/auth/signup", "/auth/logout"];

    it.each(routes)("%s rejects a cross-origin request, even with the custom header", async (route) => {
      const res = await request(app).post(route).set("Origin", "http://evil.example").set("X-Requested-With", "docuchat").send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("csrf");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it.each(routes)("%s rejects a request with no Origin or Referer", async (route) => {
      await request(app).post(route).set("X-Requested-With", "docuchat").send(body).expect(403);
    });

    it.each(routes)("%s rejects the right origin without the X-Requested-With header", async (route) => {
      await request(app).post(route).set("Origin", config.webOrigin).send(body).expect(403);
    });

    it.each(routes)("%s rejects a wrong X-Requested-With value", async (route) => {
      await request(app).post(route).set("Origin", config.webOrigin).set("X-Requested-With", "other").send(body).expect(403);
    });

    it("rejects a cross-site form-style login and does not create a session", async () => {
      const agent = request.agent(app);
      const res = await agent.post("/auth/login").set("Origin", "http://evil.example").type("form").send(body);
      expect(res.status).toBe(403);
      await agent.get("/auth/me").expect(401);
    });

    it("accepts a same-origin Referer in place of Origin", async () => {
      await request(app).post("/auth/login").set("Referer", `${config.webOrigin}/login`).set("X-Requested-With", "docuchat").send(body).expect(200);
    });

    it("a blocked logout leaves the session intact", async () => {
      const agent = request.agent(app);
      await same(agent.post("/auth/login")).send(body).expect(200);
      await agent.post("/auth/logout").set("Origin", "http://evil.example").set("X-Requested-With", "docuchat").expect(403);
      await agent.get("/auth/me").expect(200);
    });
  });
});
