# Chat With Your Documents

Upload private documents and ask questions about them. Answers come from the document with page references (RAG).

Status: authentication and document upload/management are done (PDF, DOCX, TXT). document versioning is done. RAG, chat and citations are next.

## Requirements
Node 20+, Docker Desktop.

## Start
```
docker compose up -d      # Postgres (pgvector) + Redis, local-only ports
npm install
npm run migrate           # creates database tables
npm run dev:api           # http://localhost:4000
npm run dev:worker        # background worker: processes uploads, deletes files (second terminal)
npm run dev:web           # http://localhost:3000  (third terminal)
```

## Configuration (environment variables)
Defaults work for local development. Put overrides in `apps/api/.env` (git-ignored, never commit it).

| Variable | Default | Notes |
|---|---|---|
| `PORT` | 4000 | API port |
| `DATABASE_URL` | `postgres://cwyd:cwyd@localhost:5432/cwyd` | matches docker-compose |
| `JWT_SECRET` | dev-only value | **Required in production**; use a long random string |
| `WEB_ORIGIN` | `http://localhost:3000` | allowed browser origin (CORS); also checked on uploads/deletes (CSRF) |
| `UPLOAD_DIR` | `apps/api/uploads` | where uploaded files are stored (git-ignored) |
| `MAX_FILE_BYTES` | 50 MB | largest single file |
| `MAX_USER_DOCS` / `MAX_USER_BYTES` | 50 / 500 MB | per-user quota |
| `MAX_PDF_PAGES` | 500 | longer PDFs are marked Failed |
| `UPLOADS_PER_HOUR` | 30 | per-user upload rate limit |
| `OPENAI_API_KEY` | (none) | needed from the RAG step onward |

The web app reads `NEXT_PUBLIC_API_URL` (default `http://localhost:4000`).

## Authentication
Authentication currently uses **email and password** only (there is no Google or other third-party sign-in).
- Passwords are hashed with argon2; sessions are JWTs in an HttpOnly, SameSite=Lax cookie (7 days).
- Each user has a `token_version`; increasing it signs out all of that user's existing sessions.
- Signup takes an optional full name; email and password are required (min 8 characters).

## Documents (upload and management)
- Supported: **PDF, DOCX, TXT**, up to 50 MB each; 50 documents / 500 MB per user. Everything is private to the logged-in user (other users get 404).
- Flow: the API streams the file to disk, checks type and content (extension must match the real content; DOCX zip-bomb guard), stores metadata in Postgres and returns `Processing`. The **worker** then parses it and sets `Completed` or `Failed` (with a reason). Corrupt, encrypted or over-long PDFs fail; a valid scanned PDF with no text is `Completed` with a warning (no OCR yet).
- Jobs live in Postgres (`document_versions`). Each claim gets a lease token, so only the worker that owns a job can finish it; crashed workers' jobs are re-claimed; after 3 attempts a job becomes `Failed`.
- Deleting hides the document at once; the worker then deletes the file and rows (retrying with backoff on failure). `deletion_audit` keeps an append-only record that survives the deletion.
- The worker also sweeps abandoned temp/orphan files; it never touches files owned by a document or an upload in progress.
- Endpoints: `POST /documents`, `GET /documents`, `GET /documents/:id`, `GET /documents/:id/file`, `DELETE /documents/:id`. Mutating calls need the `Origin` of `WEB_ORIGIN` and header `X-Requested-With: docuchat`.
- Run the worker (`npm run dev:worker`) or uploads will stay on `Processing`.

### Versions
- **New version** on a document uploads a replacement (any supported type). The current active version stays available while the new one uploads and processes; it becomes active only when processing succeeds, and only then does the displayed name change. If it fails, the old version stays active and the failure is kept in the history.
- One version in flight per document (409 otherwise). A late-finishing older version never replaces a newer active one.
- The latest 5 versions are kept (plus up to 5 failed records). The active version is never cleaned up. Failed versions keep their history row, but their file is removed by the worker (a missing file counts as success, so cleanup is crash-safe). Quota counts only files still stored.
- Endpoints: `POST /documents/:id/versions`, `GET /documents/:id/versions`, `GET /documents/:id/file?version=n`. Migration `006` adds the schema.
- Manual test: upload a TXT, click **New version** with another file, watch the "being processed" note, then open **Versions**. Upload a corrupt PDF as a new version: the previous version stays active and the failure shows with "file was removed". No rollback yet.

### Text extraction and chunking (RAG step 1)
- When a version is processed, its text is split into chunks (about 800 tokens, hard limit 8,000 bytes each, ~300 characters overlap) with locations: PDF page, DOCX heading path, TXT line range. Tables become table chunks with the header repeated; oversized tables or cells are split with labels, never truncated. Chunks are stored in the same transaction that activates the version (migration `007`); `chunks_complete_at` marks success. Embeddings are not created yet (`embeddings_complete_at` stays empty).
- Existing documents: run `npm run backfill:chunks` once. It only adds chunks to active versions that have none; safe to repeat, never changes status, activation or files.
- Limits: PDF tables are read as plain text; pictures/charts are not read; no OCR (scanned PDFs get zero chunks and a warning).

### Optional: API + worker in Docker
```
set JWT_SECRET to a long random string, then:
docker compose --profile app up -d --build
```
Both containers share the `uploads` volume. Use either these or the host `dev:api`/`dev:worker` (they have separate file stores), not both.
**Backup/restore:** back up the Postgres volume `pgdata` and the file store together (`apps/api/uploads` on the host, or volume `uploads` in Docker), e.g. `docker run --rm -v chat-with-your-documents_uploads:/d -v %cd%:/b alpine tar czf /b/uploads.tgz -C /d .`. Restore the same way with `tar xzf`.
Known limit: the per-user concurrent-upload counter is in memory, so it assumes a single API process.

### Manual test
1. Start everything (see Start), sign up, open **Documents**.
2. Choose a PDF/DOCX/TXT: a progress bar shows, then the row shows **Processing**, then **Completed**.
3. Try a `.exe` or a renamed text file as `.pdf`: it is rejected with a clear message.
4. Click **View** to open the file; click **Delete** and confirm: the row vanishes at once and the file disappears from `uploads` shortly after.
5. Sign up a second user: they cannot see or open the first user's documents.

## Tests
```
npm test     # API tests: auth, uploads, privacy, deletion, worker (needs docker containers + migrate)
```
