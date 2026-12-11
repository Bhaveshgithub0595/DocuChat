import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";

const app = createApp();
const email = `t${Date.now()}@example.com`;

afterAll(async () => {
  await pool.query("DELETE FROM users WHERE email=$1", [email]);
  await pool.end();
});

describe("auth", () => {
  it("signs up, reads /me via cookie, rejects wrong password, rejects duplicates", async () => {
    const agent = request.agent(app);
    const res = await agent.post("/auth/signup").send({ email, password: "password123" }).expect(201);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    await agent.get("/auth/me").expect(200);
    await request(app).get("/auth/me").expect(401);
    await request(app).post("/auth/login").send({ email, password: "wrongpass1" }).expect(401);
    await request(app).post("/auth/signup").send({ email, password: "password123" }).expect(409);
  });

  it("logout ends the session", async () => {
    const agent = request.agent(app);
    await agent.post("/auth/login").send({ email, password: "password123" }).expect(200);
    await agent.get("/auth/me").expect(200);
    await agent.post("/auth/logout").expect(204);
    await agent.get("/auth/me").expect(401);
  });

  it("gives the same error for unknown email and wrong password", async () => {
    const a = await request(app).post("/auth/login").send({ email, password: "wrongpass1" });
    const b = await request(app).post("/auth/login").send({ email: "nobody@example.com", password: "wrongpass1" });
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
    await request(app).post("/auth/signup").send({ email: "a@b.com", password: "123" }).expect(400);
    await request(app).post("/auth/login").set("Content-Type", "application/json").send("{bad json").expect(400);
    await request(app).get("/auth/me").set("Cookie", "cwyd_token=abc.def.ghi").expect(401);
  });
});
