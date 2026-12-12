import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";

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

  // Atomic: tmp and final live under the same root, so this is a rename on one filesystem.
  async commit(tmpPath: string, key: string) {
    const dest = resolveKey(key);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(tmpPath, dest);
  },

  async remove(key: string) {
    await fsp.rm(resolveKey(key), { force: true });
  },

  async removePath(p: string) {
    await fsp.rm(p, { force: true });
  },

  async stat(key: string) {
    return fsp.stat(resolveKey(key));
  },

  async read(key: string) {
    return fsp.readFile(resolveKey(key));
  },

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
