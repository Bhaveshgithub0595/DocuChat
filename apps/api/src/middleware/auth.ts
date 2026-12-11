import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { pool } from "../db/pool.js";

export interface AuthedRequest extends Request {
  userId: string;
}

export const COOKIE = "cwyd_token";

// `tv` must match users.token_version, so bumping the version signs out all older sessions.
export function signToken(userId: string, tokenVersion = 0) {
  return jwt.sign({ sub: userId, tv: tokenVersion }, config.jwtSecret, { algorithm: "HS256", expiresIn: "7d" });
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  let payload: { sub: string; tv?: number };
  try {
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as typeof payload;
  } catch {
    return res.status(401).json({ error: "Invalid session" });
  }
  try {
    const { rows } = await pool.query("SELECT token_version FROM users WHERE id=$1", [payload.sub]);
    if (!rows[0] || rows[0].token_version !== (payload.tv ?? 0)) {
      return res.status(401).json({ error: "Invalid session" });
    }
    (req as AuthedRequest).userId = payload.sub;
    next();
  } catch (e) {
    next(e);
  }
}
