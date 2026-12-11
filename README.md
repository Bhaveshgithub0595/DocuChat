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
| `GEMINI_API_KEY` | (none) | **Required to process documents.** Without it uploads fail with "AI is not configured" (documents with no readable text still complete). Backend only; never sent to the browser or logged |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-2` | requested with `outputDimensionality` 1536 to fit the `vector(1536)` column |
| `GEMINI_CHAT_MODEL` | `gemini-2.5-flash` | answer model (used from the chat milestone) |
| `GEMINI_TIMEOUT_MS` | 60000 | per-request timeout |
| `RETRIEVAL_MIN_SIMILARITY` | 0 | minimum cosine similarity (below 1) for a passage found only by meaning; see Retrieval |
| `GEMINI_BASE_URL` | (Google's endpoint) | optional endpoint override, used only to point tests at a local fake |

Example `apps/api/.env` (placeholders; there is no committed `.env.example` because this environment blocks creating it):
```
GEMINI_API_KEY=<your key from Google AI Studio>
GEMINI_CHAT_MODEL=gemini-2.5-flash
GEMINI_EMBEDDING_MODEL=gemini-embedding-2
```
**Where to put the key:** `apps/api/.env` for `npm run dev:api` / `npm run dev:worker` (both read it). For the Docker `app` profile, compose reads `GEMINI_API_KEY` from your shell or from a root `.env` (git-ignored) and gives it to both the `api` and `worker` containers. The key is never baked into an image (`.dockerignore` excludes `.env` files) and the web app never sees it (no `NEXT_PUBLIC_` variable; the Gemini SDK is only a dependency of `apps/api`).

> **Privacy: Google Gemini free tier.** Document text (chunks) and, in the chat milestone, your questions and the retrieved excerpts are sent to Google's Gemini API. On Google's **free tier**, Google's terms allow submitted content to be used to improve its products, and this is **not** the same data treatment as the paid tier. Use only synthetic, public or dummy documents while the free tier is configured; do not upload personal, confidential or sensitive files. The chat UI must show this notice and record each user's acceptance before the first AI interaction (planned for the conversations/UI milestones; not built yet). Check Google's current terms before relying on this description.
>
> **Free-tier limits:** the free tier has low, changing requests-per-minute/day and token limits, which Google applies per project and does not guarantee. Large documents need many embedding requests and may be slowed or fail with "rate limiting" (the worker retries with backoff, up to 3 attempts). See your limits in Google AI Studio.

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

### Embeddings (RAG step 2, Google Gemini)
- After extraction and chunking, the worker sends each chunk's text to Gemini (`GEMINI_EMBEDDING_MODEL`, default `gemini-embedding-2`) and validates every vector (count, exactly 1536 dimensions, finite numbers). Chunks, vectors, `chunks_complete_at`, `embeddings_complete_at` and the activation are saved in **one transaction**, so a version never becomes active with missing embeddings. A failure leaves the old active version and its vectors untouched.
- **Request format:** one `batchEmbedContents` call (via the official `@google/genai` SDK) per batch of at most 96 chunks / 200 KB. Each chunk is its own `content` item with `outputDimensionality: 1536`, so every chunk gets its own vector (a plain list of strings would be merged into one embedding). The API key is sent as the `x-goog-api-key` header. The 96-item cap stays below Gemini's documented 100-requests-per-batch limit.
- **1536 dimensions:** `gemini-embedding-2` natively produces 3072 dimensions and supports shorter outputs (Google recommends 768, 1536 or 3072; it re-normalises shorter outputs). The existing `chunks.embedding vector(1536)` column and HNSW cosine index are unchanged, so no migration is needed.
- **Text convention (important for retrieval):** `gemini-embedding-2` has no task-type parameter, so the task is written into the text. Chunks are embedded as `title: none | text: <chunk>`; user questions must be embedded as `task: question answering | query: <question>`. Both helpers live in `apps/api/src/ai/embed.ts` (`documentEmbeddingText`, `queryEmbeddingText`; `embedTexts(..., { kind: "query" })`). The prefix is added only to the request; stored chunk text is never modified. The retrieval milestone must use the query helper, and changing either format means re-embedding everything.
- **Retries:** the SDK retries 408/429/5xx and network errors with backoff, at most 3 attempts per request (set deliberately in `ai/client.ts`; the app adds no second retry layer inside a call). If that fails, the worker's normal job retry applies (3 attempts, backoff). Permanent errors (bad key, permission, unknown model, bad request, wrong dimensions) fail the version with a safe message and are not retried. Provider messages are never shown or logged. Embedding stops at the job deadline (lease minus 20 s).
- Zero-chunk documents (scanned PDFs) make no Gemini request and get both markers.
- **Existing documents:** run `npm run backfill:chunks` then `npm run backfill:embeddings` (both safe to repeat). **Vectors made by OpenAI are not compatible with Gemini vectors.** If any documents were embedded with OpenAI, run `npm run backfill:embeddings -- --reembed` from `apps/api` (`cd apps/api`) once to replace the vectors of all active versions (one transaction per version; text, status and activation are untouched; repeating it is harmless). Non-active (superseded) versions are not re-embedded and are never used for retrieval. The local development database had no OpenAI-embedded documents (the OpenAI step was only tested against a fake), so nothing needs re-embedding there; the real-key check was never run against OpenAI.
- Limits: a retried job re-embeds all chunks (vectors are not cached between attempts); a very large document must embed within one 5-minute lease and within free-tier quotas or it is retried and eventually fails; no Excel or OCR; there is no per-vector model marker, so `--reembed` re-embeds everything.
- Optional real-key check (never part of `npm test`; use a small dummy TXT only): set the key in `apps/api/.env`, restart `npm run dev:api` and `npm run dev:worker`, upload it, then:
  `docker compose exec -T postgres psql -U cwyd -d cwyd -c "select v.embeddings_complete_at, v.chunk_count, count(c.id) chunks, count(c.embedding) embedded, min(vector_dims(c.embedding)) dims from document_versions v left join chunks c on c.version_id=v.id group by v.id"`
  Expect `embedded = chunks = chunk_count` and `dims = 1536`. A scanned PDF shows `chunk_count 0` with `embeddings_complete_at` set and no request in your Google AI Studio usage.

### Retrieval (RAG step 3: find the relevant passages; no answers yet)
`POST /ai/search` takes `{ "query": "...", "documentId"?: "<uuid>", "limit"?: 1-20 (default 8) }` and returns the best-matching passages of the logged-in user's own documents. It does **not** call a chat model and generates no answer; the answer step (with citations) comes next. The Chat page is now a search page that shows these passages.
- **Response:** `{ status: "ok" | "no_matches" | "no_searchable_content", results: [...] }`. Each result has `chunkId, documentId, documentName, version, chunkIndex, type, pageStart, pageEnd, sectionPath, text, similarity, matchedBy, score`. `pageStart`/`pageEnd` are `null` for files without pages (TXT); they are never guessed. Embeddings, keys and provider details are never returned.
- **Query embedding:** the question is trimmed and embedded once with `embedTexts([q], { kind: "query" })`, i.e. `task: question answering | query: <question>`, the same model and 1536 dimensions as the stored chunks (see Embeddings). If the user has nothing searchable (no ready documents, or the selected one has no eligible chunks) nothing is sent to Google.
- **Ranking (hybrid):** two candidate lists of up to 30 passages are built: (1) nearest by meaning, `embedding <=> query` (pgvector cosine distance), and (2) keyword matches on the existing `chunks.tsv` full-text column (English; words of the question are OR-ed with `plainto_tsquery`, which can never turn user text into query operators). They are merged with **Reciprocal Rank Fusion**: `score = Σ 1/(60 + rank)`. RRF uses ranks only, so no scale of vector similarity has to be compared with a text-search score; 60 is the constant from the original RRF paper. Why hybrid: meaning search finds paraphrases, keyword search reliably finds exact terms, numbers, clause numbers and names that embeddings blur, which matters for contracts and policies.
- **Weak matches:** there is no invented relevance cut-off. Every passage reports its cosine `similarity` and `matchedBy`. A passage that shares a keyword is always kept; a passage found only by meaning is kept when `similarity > RETRIEVAL_MIN_SIMILARITY` (default `0`, i.e. only passages with no positive relation are dropped). When nothing qualifies the response is `no_matches`. A real cut-off must be calibrated on real documents; the answer step will decide whether the retrieved text actually answers the question and must say so when it does not.
- **Isolation (one shared SQL filter, `ELIGIBLE` in `apps/api/src/retrieval/search.ts`, used by both the vector and the keyword path):** the chunk, its version and its document all belong to the authenticated user; the document is `active` and not deleted (a delete request hides it at once); the version is the document's active, un-pruned version; **both** `chunks_complete_at` and `embeddings_complete_at` are set; the chunk has an embedding. The user id comes from the JWT cookie, never from the request body (unknown body fields are rejected). A `documentId` is checked for ownership first; another user's id and a non-existent id give the same `404`. The scan is exact over the user's eligible chunks (the HNSW index is deliberately not used, because it filters after the nearest-neighbour search and could hide matches); per-user volumes are small, so this is cheap.
- **Privacy consent:** migration `008` adds `users.ai_consent_at` and `ai_consent_version`. `GET /ai/consent` returns the disclosure text and whether the current version was accepted; `POST /ai/consent {version}` records it per user (an old version number is refused with `409`). `POST /ai/search` answers `403 consent_required` and sends nothing to Google until then. The Search page shows the notice, which says: questions (and later, relevant document excerpts) are sent to Google Gemini; this is the **free tier, where Google states content may be used to improve its products and may be reviewed by people, without the protections of the paid tier**; use only dummy or public documents. Raise `CONSENT_VERSION` in `apps/api/src/ai/consent.ts` when the wording changes materially and everyone is asked again. There is no "withdraw consent" action yet.
- **Errors:** invalid input `400 invalid_request`; not logged in `401`; no consent `403`; unknown document `404`; more than 30 searches per minute per user `429`; Gemini rate limit, outage or timeout `503 ai_unavailable` (try again); missing API key `503 ai_not_configured`; other provider failures `502 ai_error`. Provider text is never returned or logged.
- **Manual test:** run `npm run migrate`, start the API, worker and web app (`npm run dev:api`, `npm run dev:worker`, `npm run dev:web`), upload a small dummy document, open **Chat** (now "Search"), accept the notice, and ask a question. Check that the page and file name match the source, that a different user sees nothing of yours, and that a question unrelated to the document returns few or no passages.
- Limits: no query rewriting, reranking or cross-language keyword search (keyword matching is English stemming); similar scores are not calibrated; table and figure chunks are plain text; exact scan cost grows with the user's chunk count; the free-tier embedding quota applies to every search.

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
