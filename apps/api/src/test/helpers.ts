import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { createApp } from "../app.js";
import { config } from "../config.js";
import { pool } from "../db/pool.js";

export const app = createApp();
export const ORIGIN = () => config.webOrigin;

export function useTempUploadDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docuchat-test-"));
  config.uploadDir = dir;
  return dir;
}

export function listFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

const created: string[] = [];

export async function newUser() {
  const email = `doc${Date.now()}${Math.random().toString(36).slice(2, 8)}@example.com`;
  const agent = request.agent(app);
  const res = await agent.post("/auth/signup").set("Origin", ORIGIN()).set("X-Requested-With", "docuchat").send({ email, password: "password123" }).expect(201);
  created.push(email);
  return { agent, id: res.body.id as string, email };
}
export type TestUser = Awaited<ReturnType<typeof newUser>>;

export const upload = (u: TestUser, content: Buffer | string, filename: string) =>
  u.agent
    .post("/documents")
    .set("Origin", ORIGIN())
    .set("X-Requested-With", "docuchat")
    .attach("file", Buffer.isBuffer(content) ? content : Buffer.from(content), filename);

export const uploadVersion = (u: TestUser, docId: string, content: Buffer | string, filename: string) =>
  u.agent
    .post(`/documents/${docId}/versions`)
    .set("Origin", ORIGIN())
    .set("X-Requested-With", "docuchat")
    .attach("file", Buffer.isBuffer(content) ? content : Buffer.from(content), filename);

export const del = (u: TestUser, id: string) =>
  u.agent.delete(`/documents/${id}`).set("Origin", ORIGIN()).set("X-Requested-With", "docuchat");

export async function dropTestUsers() {
  // deletion_audit is append-only by design, so its rows for test users intentionally remain.
  await pool.query("DELETE FROM storage_pending WHERE user_id IN (SELECT id FROM users WHERE email = ANY($1))", [created]);
  await pool.query("DELETE FROM users WHERE email = ANY($1)", [created]);
}
