# Chat With Your Documents

Upload private documents and ask questions about them. Answers come from the document with page references (RAG).

Status: authentication (signup / login / logout) is done. Document upload, RAG and chat are next.

## Requirements
Node 20+, Docker Desktop.

## Start
```
docker compose up -d      # Postgres (pgvector) + Redis, local-only ports
npm install
npm run migrate           # creates database tables
npm run dev:api           # http://localhost:4000
npm run dev:web           # http://localhost:3000  (run in a second terminal)
```

## Configuration (environment variables)
Defaults work for local development. Put overrides in `apps/api/.env` (git-ignored, never commit it).

| Variable | Default | Notes |
|---|---|---|
| `PORT` | 4000 | API port |
| `DATABASE_URL` | `postgres://cwyd:cwyd@localhost:5432/cwyd` | matches docker-compose |
| `JWT_SECRET` | dev-only value | **Required in production**; use a long random string |
| `WEB_ORIGIN` | `http://localhost:3000` | allowed browser origin (CORS) |
| `OPENAI_API_KEY` | (none) | needed from the RAG step onward |

The web app reads `NEXT_PUBLIC_API_URL` (default `http://localhost:4000`).

## Tests
```
npm test     # API tests (needs docker containers + migrate)
```
