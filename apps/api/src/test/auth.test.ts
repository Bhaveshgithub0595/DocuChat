import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { config } from "../config.js";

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
