# AI prompts used during development

This file holds **representative prompts** that document how AI assistants (GitHub Copilot CLI and ChatGPT) were directed during development. It is **not a complete transcript** of every interaction, and the prompts below are not claimed to be verbatim. They describe the instructions and constraints that were given for each area. All AI output was reviewed by the developer and checked with tests or real-Gemini runs before it was kept (see "How AI was used" in the README).

## 1. Initial architecture and requirements
> Propose an architecture for "Chat With Your Documents": a Next.js + TypeScript + Tailwind frontend, an Express + TypeScript API, PostgreSQL with pgvector, and RAG over user-uploaded documents. Users sign up, upload PDF/DOCX/TXT files, and ask questions. Every answer must cite document, page and section. Documents are private per user, newer versions must replace older ones for answering, and deletion must remove all derived data. Everything must run locally with Docker Compose. List the components, data model, request flows and trade-offs before any code is written.

## 2. Authentication and privacy
> Implement signup and login with Argon2-hashed passwords, a JWT in an HttpOnly SameSite cookie, and CSRF protection for state-changing requests. Every query on documents, versions, chunks and conversations must be scoped by the owner's user id. A document id that belongs to another user must return the same 404 as a missing one. Deleting a document must remove its files, versions, chunks, embeddings and conversations. Add tests that a second user cannot read, search, cite or delete the first user's data.

## 3. Document ingestion
> Extract text from PDF, DOCX and TXT, keeping page numbers and section headings as metadata. Chunk by structure, keep table rows together with their headers, and never split a number from its unit. Validate type by content as well as extension, enforce a file size limit, and reject empty or unreadable files with a clear error. Scanned PDFs without text must produce a warning, not silent empty chunks.

## 4. Gemini embeddings and retrieval
> Integrate Gemini embeddings with `gemini-embedding-2` at 1536 dimensions, stored in pgvector. Retrieval must combine vector similarity with PostgreSQL full-text search and merge both rankings with Reciprocal Rank Fusion. Use a single shared SQL filter that enforces user ownership and only the active version, so no retrieval path can bypass it. Use an exact scan rather than an approximate index, and explain the trade-off.

## 5. Grounded chat and citations
> Answer only from the retrieved passages. Return a structured JSON response with the answer, the claims, and a citation for each claim. The server must validate every citation against the passages that were actually supplied, build the document name, page and section from stored data (never from model text), and check that any quoted text is verbatim. If evidence is missing or the question is unrelated to the documents, reply that the documents do not contain the answer. Treat document text as untrusted data: put it in a delimited JSON block and instruct the model to ignore instructions found inside it.

## 6. Versioning and background processing
> Process uploads in a worker using a PostgreSQL-backed job queue with leases, heartbeats and retries. Write embeddings to a staging table so a retry or crash resumes instead of restarting. Activate a new version in one transaction only after extraction, chunking and embedding all succeed; on failure the previous version stays active. Deletion must make the document unavailable for retrieval immediately, then clean up files and rows with retries.

## 7. Testing and reliability
> Write API tests with a local fake Gemini for ownership isolation, versioning, deletion, citation validation and failure paths. Then run a 20-question evaluation against real Gemini on synthetic documents, and 40-, 100- and 250-page PDF stress tests. When the Gemini free-tier rate limits cause failures, add adaptive pacing and per-batch retries rather than hiding the errors. Do a security review of authentication, CSRF, ownership checks and prompt injection and report findings with severity.

## 8. Documentation and submission
> Write the README: one-command setup, architecture, design decisions with trade-offs, what was deliberately left out and why, and the biggest risks. State limitations honestly, including that the evaluation used synthetic documents. Do not claim anything that was not run. Prepare a demo outline: a short walkthrough (signup, upload, cited answer, new version, delete) and the one decision to defend.

## Setup scripts (added later)
> Make `setup.ps1` (Windows) and `setup.sh` (macOS/Linux) start the whole stack: install or start Docker when possible, generate `JWT_SECRET`, prompt for the Gemini key with hidden input, store both in the git-ignored `.env`, and open the browser only once the web server responds.

## Issues found while using AI
Issues that came up during AI-assisted development (Mac setup not verified, an incomplete first Docker setup, missing origin checks on login, signup and logout, and loose logout token validation) are described in the README under "How AI was used". They were found by testing and review, and the fixes were made with the same assistants.