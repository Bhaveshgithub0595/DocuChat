import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import multer from "multer";
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { authRouter } from "./routes/auth.js";
import { documentsRouter } from "./routes/documents.js";
import { aiRouter } from "./routes/ai.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy > 0) app.set("trust proxy", config.trustProxy);
  app.use(helmet());
  app.use(cors({ origin: config.webOrigin, credentials: true }));
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use("/auth", authRouter);
  app.use("/documents", documentsRouter);
  app.use("/ai", aiRouter);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        const mb = Math.round(config.maxFileBytes / (1024 * 1024));
        return res.status(413).json({ error: `File is too large. The maximum size is ${mb} MB.`, code: "file_too_large" });
      }
      return res.status(400).json({ error: "Invalid upload. Send a single file in the 'file' field.", code: "bad_upload" });
    }
    const status = err?.status ?? err?.statusCode;
    if (status >= 400 && status < 500) return res.status(status).json({ error: "Bad request" });
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}
