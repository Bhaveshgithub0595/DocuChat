import path from "node:path";
import type { NextConfig } from "next";

// Docker builds set NEXT_PUBLIC_API_URL=/api so the browser only talks to this origin (cookies, CSRF origin
// check) and Next proxies /api/* to the API container. Local `npm run dev:web` is unchanged (direct to :4000).
const proxyApi = process.env.NEXT_PUBLIC_API_URL === "/api";
const apiTarget = process.env.API_INTERNAL_URL ?? "http://api:4000";

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  async rewrites() {
    return proxyApi ? [{ source: "/api/:path*", destination: `${apiTarget}/:path*` }] : [];
  },
  // Next buffers proxied request bodies and silently truncates them at 10 MB, which breaks uploads (the API allows 50 MB
  // plus multipart overhead). Keep this above MAX_FILE_BYTES.
  experimental: { middlewareClientMaxBodySize: "55mb" },
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
