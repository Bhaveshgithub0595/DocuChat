import { Router } from "express";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { COOKIE, requireAuth, signToken, type AuthedRequest } from "../middleware/auth.js";
import { config } from "../config.js";
import { csrfGuard } from "../middleware/csrf.js";

const creds = z.object({
  email: z.string().email().max(254).transform((s) => s.toLowerCase()),
  password: z.string().min(8).max(128),
});

const signupBody = creds.extend({ name: z.string().trim().min(1).max(100).optional() });
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: true, legacyHeaders: false });

const cookieOpts = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: config.cookieSecure,
  // No maxAge/expires: a session cookie, so the browser forgets the login when it is closed.
};

const DUMMY_HASH = await argon2.hash("not-a-real-password");

export const authRouter = Router();

authRouter.post("/signup", csrfGuard, limiter, async (req, res) => {
  const parsed = signupBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Valid email and password (min 8 chars) required" });
  const { email, password, name } = parsed.data;
  const hash = await argon2.hash(password);
  try {
    const { rows } = await pool.query(
      "INSERT INTO users(email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id, email, full_name AS name",
      [email, hash, name ?? null],
    );
    res.cookie(COOKIE, signToken(rows[0].id), cookieOpts).status(201).json(rows[0]);
  } catch (e: any) {
    if (e.code === "23505") return res.status(409).json({ error: "Email already registered" });
    throw e;
  }
});

authRouter.post("/login", csrfGuard, limiter, async (req, res) => {
  const parsed = creds.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid credentials" });
  const { email, password } = parsed.data;
  const { rows } = await pool.query(
    "SELECT id, email, password_hash, full_name AS name, token_version FROM users WHERE email=$1",
    [email],
  );
  const user = rows[0];
  // Always run a hash check so response time doesn't reveal whether the email exists
  const ok = await argon2.verify(user?.password_hash ?? DUMMY_HASH, password);
  if (!user || !ok) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  res.cookie(COOKIE, signToken(user.id, user.token_version), cookieOpts).json({ id: user.id, email: user.email, name: user.name });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Logout revokes the session server-side: bumping users.token_version makes every JWT issued so far for this user fail
// requireAuth (this signs out all of the user's devices, not only this browser). A missing or invalid cookie just clears it.
authRouter.post("/logout", csrfGuard, async (req, res, next) => {
  try {
    const token = req.cookies?.[COOKIE];
    if (token) {
      try {
        const p = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
        // Only a well-formed payload (uuid sub, non-negative integer tv) may touch the database.
        if (typeof p === "object" && p !== null && typeof p.sub === "string" && UUID_RE.test(p.sub) && Number.isSafeInteger(p.tv) && (p.tv as number) >= 0) {
          await pool.query("UPDATE users SET token_version = token_version + 1 WHERE id=$1 AND token_version=$2", [p.sub, p.tv]);
        }
      } catch (e: any) {
        if (e?.name !== "JsonWebTokenError" && e?.name !== "TokenExpiredError" && e?.name !== "NotBeforeError") throw e;
      }
    }
    res.clearCookie(COOKIE, { httpOnly: true, sameSite: "lax", secure: config.cookieSecure }).status(204).end();
  } catch (e) {
    next(e);
  }
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT id, email, full_name AS name FROM users WHERE id=$1", [(req as AuthedRequest).userId]);
  if (!rows[0]) return res.status(401).json({ error: "Not authenticated" });
  res.json(rows[0]);
});
