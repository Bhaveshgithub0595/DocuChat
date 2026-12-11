import type { NextFunction, Request, Response } from "express";
import { config } from "../config.js";
import { HttpError } from "../errors.js";

// Cookie auth is SameSite=Lax, but state-changing document routes also require a same-origin request
// and a custom header, which a cross-site form can't send.
export function csrfGuard(req: Request, _res: Response, next: NextFunction) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  const source = req.get("origin") ?? safeOrigin(req.get("referer"));
  if (source !== config.webOrigin) return next(new HttpError(403, "csrf", "Request origin not allowed."));
  if (req.get("x-requested-with") !== "docuchat") return next(new HttpError(403, "csrf", "Missing required header."));
  next();
}

function safeOrigin(url?: string) {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}
