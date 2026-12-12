FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci -w apps/web --include-workspace-root=false
# The lockfile was written on Windows and lists only win32 native binaries for Tailwind/lightningcss (an
# npm optional-dependency bug), so add the matching Linux ones here without touching the lockfile.
RUN case "$(uname -m)" in x86_64) A=x64;; *) A=arm64;; esac \
 && npm install --no-save --no-package-lock --ignore-scripts -w apps/web --include-workspace-root=false \
      "lightningcss-linux-$A-gnu@1.32.0" "@tailwindcss/oxide-linux-$A-gnu@4.3.3"
COPY apps/web apps/web
# Baked into the client bundle and the rewrite table at build time.
ARG NEXT_PUBLIC_API_URL=/api
ARG API_INTERNAL_URL=http://api:4000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL API_INTERNAL_URL=$API_INTERNAL_URL NEXT_TELEMETRY_DISABLED=1
WORKDIR /app/apps/web
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/.next/static apps/web/.next/static
COPY --from=build --chown=node:node /app/apps/web/public apps/web/public
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
