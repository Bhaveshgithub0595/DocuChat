import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import { pool } from "./db/pool.js";

// Local-disk storage behind a tiny interface so S3 (or similar) can replace it later.
// Keys look like users/<userId>/<docId>/v<n>/<versionId>; user-supplied names are never used in paths.
const root = () => config.uploadDir;

function resolveKey(key: string) {
  const full = path.resolve(root(), key);
  if (!full.startsWith(path.resolve(root()) + path.sep)) throw new Error("Invalid storage key");
  return full;
}

export const storage = {
  pathFor(key: string) {
    return resolveKey(key);
  },

  newTmpPath() {
    return path.join(root(), "tmp", crypto.randomUUID());
  },

  async prepareTmp() {
    await fsp.mkdir(path.join(root(), "tmp"), { recursive: true });
  },

  // The bytes are stored in Postgres first (the source of truth shared by every machine), then moved into the local cache.
  async commit(tmpPath: string, key: string) {
    const dest = resolveKey(key);
    await pool.query(
      "INSERT INTO file_blobs(storage_key, data) VALUES ($1, $2) ON CONFLICT (storage_key) DO UPDATE SET data = EXCLUDED.data",
      [key, await fsp.readFile(tmpPath)],
    );
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(tmpPath, dest);
  },

  // Restores the local cache copy from Postgres when this machine does not have the file yet.
  async ensureLocal(key: string) {
    const dest = resolveKey(key);
    try {
      await fsp.access(dest);
      return;
    } catch {
      /* not cached here */
    }
    const { rows } = await pool.query("SELECT data FROM file_blobs WHERE storage_key=$1", [key]);
    if (rows.length === 0) throw Object.assign(new Error("File not found"), { code: "ENOENT" });
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${crypto.randomUUID()}.part`;
    await fsp.writeFile(tmp, rows[0].data);
    await fsp.rename(tmp, dest);
  },

  async remove(key: string) {
    await pool.query("DELETE FROM file_blobs WHERE storage_key=$1", [key]);
    await fsp.rm(resolveKey(key), { force: true });
  },

  async removePath(p: string) {
    await fsp.rm(p, { force: true });
  },

  async stat(key: string) {
    await this.ensureLocal(key);
    return fsp.stat(resolveKey(key));
  },

  async read(key: string) {
    await this.ensureLocal(key);
    return fsp.readFile(resolveKey(key));
  },

  // Callers must await ensureLocal(key) first.
  openRead(key: string, range?: { start: number; end: number }) {
    return fs.createReadStream(resolveKey(key), range);
  },

  // Files in the final area, for the orphan scan.
  async listObjects(): Promise<{ key: string; mtimeMs: number }[]> {
    const out: { key: string; mtimeMs: number }[] = [];
    const base = path.resolve(root(), "users");
    async function walk(dir: string) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e: any) {
        if (e.code === "ENOENT") return;
        throw e;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else out.push({ key: path.relative(root(), p).split(path.sep).join("/"), mtimeMs: (await fsp.stat(p)).mtimeMs });
      }
    }
    await walk(base);
    // Blobs with no local copy (uploaded from another machine) are listed too, so orphaned rows get cleaned up.
    const seen = new Set(out.map((o) => o.key));
    const { rows } = await pool.query("SELECT storage_key, created_at FROM file_blobs");
    for (const r of rows) if (!seen.has(r.storage_key)) out.push({ key: r.storage_key, mtimeMs: new Date(r.created_at).getTime() });
    return out;
  },

  async listTmp(): Promise<{ path: string; mtimeMs: number }[]> {
    const dir = path.join(root(), "tmp");
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch (e: any) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    const out = [];
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        out.push({ path: p, mtimeMs: (await fsp.stat(p)).mtimeMs });
      } catch {
        /* removed concurrently */
      }
    }
    return out;
  },
};
