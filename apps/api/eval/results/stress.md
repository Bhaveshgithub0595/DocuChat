# Stress test: 100-page synthetic PDF, real Gemini (gemini-embedding-2)

Generated PDF: 100 pages, 394 KB

## Processing
- Result: ready, attempts 2, active true, pages recorded 100
- Wall-clock from first worker run to final status: 51.6s
- Chunks stored: 100 (0 table chunks, 100 text chunks); with embedding: 100; characters: 257937; largest chunk: 2754
- Approximate input tokens embedded (chars/4): 64484

## Retrieval (top 6, hybrid vector + keyword)
- needle-text-1: "What is the evacuation drill code word for the depot network?" expected page 12 (HELIOTROPE-42) -> NOT in top 6; search failed: The AI service is temporarily unavailable or busy. Please try again shortly.; 11620ms
- needle-table: "What was the Q3 pallet throughput of Site S-026?" expected page 26 (48,317) -> NOT in top 6; search failed: The AI service is temporarily unavailable or busy. Please try again shortly.; 10738ms
- needle-text-2: "Which contractor replaced the cold-room compressor at Site S-034, and when?" expected page 34 (Brightwater Cooling, 17 August 2025) -> NOT in top 6; search failed: The AI service is temporarily unavailable or busy. Please try again shortly.; 7694ms

## Gemini HTTP calls
- Total sent: 12 of budget 12 (BUDGET REACHED; later calls were blocked)
- Embedding calls during processing: 6; non-200 responses: 9; rate-limit (429): 9
  1. +0.0s batchEmbedContents -> 200 in 2706ms, request 203 KB
  2. +2.9s batchEmbedContents -> 429 in 1034ms, request 64 KB
  3. +7.4s batchEmbedContents -> 429 in 395ms, request 64 KB
  4. +14.5s batchEmbedContents -> 429 in 460ms, request 64 KB
  5. +45.3s batchEmbedContents -> 200 in 2609ms, request 203 KB
  6. +48.2s batchEmbedContents -> 200 in 1516ms, request 64 KB
  7. +50.1s batchEmbedContents -> 429 in 100ms, request 0 KB
  8. +53.9s batchEmbedContents -> 429 in 93ms, request 0 KB
  9. +61.3s batchEmbedContents -> 429 in 482ms, request 0 KB
  10. +64.8s batchEmbedContents -> 429 in 150ms, request 0 KB
  11. +68.4s batchEmbedContents -> 429 in 139ms, request 0 KB
  12. +75.3s batchEmbedContents -> 429 in 196ms, request 0 KB
  13. +78.5s batchEmbedContents -> budget-stop in 0ms, request 0 KB
  14. +80.9s batchEmbedContents -> budget-stop in 0ms, request 0 KB
  15. +86.2s batchEmbedContents -> budget-stop in 0ms, request 0 KB
- Latency: min 93ms, max 2706ms

## Findings and recommendation (written after the run)
Earlier 40-page pilot (not repeated here): 40 chunks, one 107 KB embedding request, 4 requests in total, no 429s, all 3 needles at rank 1.

**Finding 1: the free tier throttles embedding bursts.** The 100-page file (100 chunks, about 64k tokens) was sent as two requests (74 + 26 chunks). The first succeeded; the second got 429 three times in a row (the SDK's own 3 attempts, 2 to 15 s apart), so the job failed its first attempt. The job's own retry 30 s later succeeded, and the document became ready on attempt 2 in 51.6 s. The exact limit is not published; the evidence is only that about 100 chunks in a few seconds is throttled partway and recovers within about 30 s.

**Finding 2 (code behaviour, not fixed): a retry re-embeds everything.** Attempt 2 re-sent the first 74-chunk batch that had already succeeded, because finished batches are not kept. Requests 1 and 5 are the same 203 KB batch. This doubles the cost and the quota used.

**Finding 3: questions asked right after indexing are throttled too.** All three retrieval questions got 429 (requests 7 to 12, ending in budget-stop). The app reports this as a temporary "AI service busy" error, not a wrong answer, but the retrieval check was NOT completed in this run, so retrieval accuracy at 100 pages is untested. The budget (12 real HTTP attempts) was reached; no further calls were sent.

**Recommendation for 250 pages: do NOT run it yet.** A 250-page file is about 250 chunks (about 165k tokens, 4 batches). With the observed throttling it would probably fail all 3 job attempts, since each attempt makes progress on roughly two batches and then restarts from zero. The smallest sensible change (needs your approval, production code, not made): when a batch gets 429, wait and retry that same batch inside `embedTexts` (keeping the batches already done) until the lease deadline, and use smaller batches. Then re-run the 100-page test (with a 12 to 15 request budget, waiting about a minute after indexing before asking questions), and only then the 250-page one.

## Fix implemented after these findings (not yet re-tested against real Gemini)
Findings 1 and 2 are addressed by the embedding reliability change (migration `010_embedding_stage.sql`, `worker/stage.ts`, `ai/embed.ts`, `worker/queue.ts`):
- Batches are 32 chunks / 80 KB (was 96 / 200 KB), with an adaptive gap between batches (2 s, doubling to 30 s after a 429, shrinking after successes).
- A 429 retries **only that batch** (up to 6 tries; 3 for 5xx/timeouts) with exponential backoff, 50-100% jitter and the server's `retryDelay` as a hard minimum. The SDK's own retries are off on this path, so retries do not multiply (the 100-page run showed 3 SDK retries inside each job attempt).
- Each finished batch is saved to `embedding_stage` (lease-checked, heartbeat extends the lease). Retries, requeues and crash recovery reuse it only when chunk index, input SHA-256, model and dimensions match, so finished batches are never sent again (Finding 2).
- A wait over 20 s saves progress and requeues the job without using a job attempt. All attempts share a 30-minute cap from the first claim.
- Activation is unchanged and atomic; staged rows are never searchable; the previous active version stays usable.

Not changed (Finding 3): question embeddings are not paced and share the project quota, so a question asked while a large file is still being indexed can still get a temporary "AI service busy" answer. Wait for indexing to finish (and about a minute) before asking questions in a stress run.

Known limitations: the pacer is per worker process; the real free-tier limit is unpublished, so the batch size and gaps are conservative estimates; the fix is verified only against the fake Gemini in automated tests. Re-run the 100-page test (budget 12-15 requests) before any 250-page run.

## Re-test after the reliability fix: 100 pages, real Gemini, budget 15
(Run with the batch-level retry, pacing and staging/resume code; 60 s quota-recovery wait before the questions.)


Generated PDF: 100 pages, 394 KB
- Worker passes (status after each): 1
  - +14.7s status=ready attempts=1 staged_rows=0
- Requeues (long waits that saved progress): 0

## Processing
- Result: ready, attempts 1, active true, pages recorded 100
- Wall-clock from first worker run to final status: 14.7s
- Chunks stored: 100 (0 table chunks, 100 text chunks); with embedding: 100; characters: 257937; largest chunk: 2754
- Approximate input tokens embedded (chars/4): 64484
- Waiting 60s for quota recovery before the retrieval questions

## Retrieval (top 6, hybrid vector + keyword)
- needle-text-1: "What is the evacuation drill code word for the depot network?" expected page 12 (HELIOTROPE-42) -> FOUND at rank 1 of 6; top-6 pages: 12, 87, 82, 81, 79, 46; passage with the answer text at rank 1; matched by vector+keyword; 566ms
- needle-table: "What was the Q3 pallet throughput of Site S-026?" expected page 26 (48,317) -> FOUND at rank 1 of 6; top-6 pages: 26, 96, 34, 66, 18, 76; passage with the answer text at rank 1; matched by vector+keyword; 625ms
- needle-text-2: "Which contractor replaced the cold-room compressor at Site S-034, and when?" expected page 34 (Brightwater Cooling, 17 August 2025) -> FOUND at rank 1 of 6; top-6 pages: 34, 39, 33, 96, 84, 66; passage with the answer text at rank 1; matched by vector+keyword; 477ms

## Gemini HTTP calls
- Total sent: 7 of budget 15
- Embedding calls during processing: 4; non-200 responses: 0; rate-limit (429): 0
  1. +0.0s [indexing] batchEmbedContents (30 items, first-text hash 6543dce9) -> 200 in 1863ms, request 80 KB
  2. +4.1s [indexing] batchEmbedContents (30 items, first-text hash e2614d3c) -> 200 in 1779ms, request 80 KB
  3. +8.0s [indexing] batchEmbedContents (30 items, first-text hash a8a76ec1) -> 200 in 1518ms, request 80 KB
  4. +11.7s [indexing] batchEmbedContents (10 items, first-text hash a22033f2) -> 200 in 1443ms, request 27 KB
  5. +73.6s [retrieval-questions] batchEmbedContents (1 item, first-text hash cc19d54f) -> 200 in 515ms, request 0 KB
  6. +77.1s [retrieval-questions] batchEmbedContents (1 item, first-text hash 95c30c05) -> 200 in 591ms, request 0 KB
  7. +80.8s [retrieval-questions] batchEmbedContents (1 item, first-text hash a0e704d9) -> 200 in 449ms, request 0 KB
- Successful indexing batches: 4; any successful batch sent again: no
- Latency: min 449ms, max 1863ms


### Re-test findings
- **Result: pass, within budget.** Ready on worker attempt 1 in 14.7 s (previous run: attempt 2 after 51.6 s). 100 pages, 100 chunks, 100 embeddings, 7 of 15 requests used (4 indexing batches of 30/30/30/10 chunks, 3 questions). No 429s, no retries, no requeues, no staged rows left. All 3 needle facts were found at rank 1 of 6 (previous run: retrieval untested).
- **Not exercised against real Gemini:** because no 429 occurred, the per-batch retry, Retry-After handling, requeue and resume paths were not triggered live. They are verified only by the automated tests against the fake Gemini. The 2 s pacing gap (visible as ~4 s between batch starts) was active.
- **Whether the earlier throttling was quota-related or burst-related is unproven:** 4 smaller paced batches succeeded where 2 large unpaced batches got 429 earlier, which is consistent with burst throttling but is a single observation.
- **Measurement caveat:** the question embedding requests show "0 KB" because the SDK sends their body in a form the counter does not measure; their size was not recorded. Each is one short text.
- Cleanup verified: test user, documents, chunks and temp directory removed; staging rows are removed by cascade (0 left).
- Recommendation: a 250-page run (about 250 chunks, ~9 batches, roughly 40 s of paced time, ~10-12 requests without retries) looks reasonable, with a budget of about 30 requests, but it needs your approval. The 429 recovery path would only be proven live if a 429 happens.

## 250-page test, real Gemini, budget 30
(Needle facts on pages 37, 126 and 238; 60 s quota-recovery wait before the questions; dev API and worker stopped during the counted run.)


Generated PDF: 250 pages, 984 KB
- Worker passes (status after each): 20
  - +15.0s status=uploaded attempts=0 staged_rows=60 next_attempt_in=56s
  - +20.0s status=uploaded attempts=0 staged_rows=60 next_attempt_in=51s
  - +25.1s status=uploaded attempts=0 staged_rows=60 next_attempt_in=46s
  - +30.1s status=uploaded attempts=0 staged_rows=60 next_attempt_in=41s
  - +35.1s status=uploaded attempts=0 staged_rows=60 next_attempt_in=36s
  - +40.1s status=uploaded attempts=0 staged_rows=60 next_attempt_in=31s
  - +45.1s status=uploaded attempts=0 staged_rows=60 next_attempt_in=26s
  - +50.2s status=uploaded attempts=0 staged_rows=60 next_attempt_in=21s
  - +55.2s status=uploaded attempts=0 staged_rows=60 next_attempt_in=16s
  - +60.2s status=uploaded attempts=0 staged_rows=60 next_attempt_in=11s
  - +65.2s status=uploaded attempts=0 staged_rows=60 next_attempt_in=6s
  - +70.3s status=uploaded attempts=0 staged_rows=60 next_attempt_in=1s
  - +96.6s status=uploaded attempts=0 staged_rows=150 next_attempt_in=34s
  - +101.6s status=uploaded attempts=0 staged_rows=150 next_attempt_in=29s
  - +106.7s status=uploaded attempts=0 staged_rows=150 next_attempt_in=24s
  - +111.7s status=uploaded attempts=0 staged_rows=150 next_attempt_in=19s
  - +116.7s status=uploaded attempts=0 staged_rows=150 next_attempt_in=14s
  - +121.7s status=uploaded attempts=0 staged_rows=150 next_attempt_in=9s
  - +126.8s status=uploaded attempts=0 staged_rows=150 next_attempt_in=4s
  - +153.2s status=ready attempts=1 staged_rows=0
- Requeues (long waits that saved progress): 2

## Processing
- Result: ready, attempts 1, active true, pages recorded 250
- Wall-clock from first worker run to final status: 153.2s
- Chunks stored: 250 (0 table chunks, 250 text chunks); with embedding: 250; characters: 644707; largest chunk: 2743
- Approximate input tokens embedded (chars/4): 161177
- Waiting 60s for quota recovery before the retrieval questions

## Retrieval (top 6, hybrid vector + keyword)
- needle-text-1: "What is the evacuation drill code word for the depot network?" expected page 37 (HELIOTROPE-42) -> FOUND at rank 1 of 6; top-6 pages: 37, 131, 155, 87, 147, 82; passage with the answer text at rank 1; matched by vector+keyword; 701ms
- needle-table: "What was the Q3 pallet throughput of Site S-126?" expected page 126 (48,317) -> FOUND at rank 1 of 6; top-6 pages: 126, 120, 128, 78, 216, 106; passage with the answer text at rank 1; matched by vector+keyword; 550ms
- needle-text-2: "Which contractor replaced the cold-room compressor at Site S-238, and when?" expected page 238 (Brightwater Cooling, 17 August 2025) -> FOUND at rank 1 of 6; top-6 pages: 238, 210, 239, 109, 230, 78; passage with the answer text at rank 1; matched by vector+keyword; 858ms

## Gemini HTTP calls
- Total sent: 15 of budget 30
- Embedding calls during processing: 12; non-200 responses: 3; rate-limit (429): 3
  1. +0.0s [indexing] batchEmbedContents (30 items, first-text hash 6543dce9) -> 200 in 1960ms, request 80 KB
  2. +4.1s [indexing] batchEmbedContents (30 items, first-text hash e2614d3c) -> 200 in 1736ms, request 80 KB
  3. +8.1s [indexing] batchEmbedContents (30 items, first-text hash a8a76ec1) -> 429 in 1059ms, request 80 KB
  4. +13.1s [indexing] batchEmbedContents (30 items, first-text hash a8a76ec1) -> 429 in 507ms, request 80 KB
  5. +75.2s [indexing] batchEmbedContents (30 items, first-text hash a8a76ec1) -> 200 in 1783ms, request 80 KB
  6. +83.1s [indexing] batchEmbedContents (30 items, first-text hash a22033f2) -> 200 in 1883ms, request 80 KB
  7. +89.7s [indexing] batchEmbedContents (30 items, first-text hash 5618b816) -> 200 in 1586ms, request 80 KB
  8. +94.8s [indexing] batchEmbedContents (30 items, first-text hash b310c594) -> 429 in 402ms, request 80 KB
  9. +131.9s [indexing] batchEmbedContents (30 items, first-text hash b310c594) -> 200 in 1836ms, request 80 KB
  10. +139.0s [indexing] batchEmbedContents (30 items, first-text hash ae633a93) -> 200 in 1883ms, request 80 KB
  11. +144.8s [indexing] batchEmbedContents (30 items, first-text hash 15bc7dee) -> 200 in 1624ms, request 80 KB
  12. +149.5s [indexing] batchEmbedContents (10 items, first-text hash b000a30a) -> 200 in 1453ms, request 27 KB
  13. +211.9s [retrieval-questions] batchEmbedContents (1 item, first-text hash cc19d54f) -> 200 in 621ms, request 0 KB
  14. +215.5s [retrieval-questions] batchEmbedContents (1 item, first-text hash 9c586dff) -> 200 in 523ms, request 0 KB
  15. +219.1s [retrieval-questions] batchEmbedContents (1 item, first-text hash adfc5029) -> 200 in 825ms, request 0 KB
- Successful indexing batches: 9; any successful batch sent again: no
- Latency: min 402ms, max 1960ms


### 250-page findings
- **Result: pass, within budget (15 of 30 requests).** Ready on worker attempt 1 after 153 s. 250 pages, 250 chunks, 250 embeddings (~161k tokens), 9 batches of 30/30/30/30/30/30/30/30/10 chunks. All 3 needle facts found at **rank 1 of 6** (pages 37, 126, 238).
- **Real rate limits happened and the recovery path worked live:** 3 HTTP 429s (batch 3 twice, batch 6 once). Each 429 was retried only for that batch; after the second one the worker saved progress and requeued (56 s), and after another 429 it requeued again (34 s). 2 requeues, no job attempt consumed (attempts 0 while paused, 1 at the end).
- **Reuse verified:** staging showed 60 saved rows after the first requeue and 150 after the second; no successful batch was sent again (the repeated hash a8a76ec1 is the same batch's failed tries followed by its success; every successful hash is unique). So no finished batch was re-embedded, unlike the first 100-page run.
- **Atomic activation:** while paused the version stayed `uploaded` (not active, not ready) with staged rows only; it became `ready`/active in one step with 250 chunks and 250 embeddings and 0 staged rows. I sampled the status and staging rows after each worker pass but did not sample the chunks table mid-run; the chunk-level atomicity is covered by the automated tests.
- **Throughput:** about 90 s of the 153 s was rate-limit waiting. The free tier throttled after about 3 batches (~90 chunks, ~58k tokens) within ~10 s, then recovered after roughly 30-60 s. Without pacing/staging this file would have been re-embedded from scratch on each job retry.
- **Limitations:** a single run; question embeddings are not paced (they succeeded after the 60 s wait); question request size is not measured (shows 0 KB); fixture is plain page text with near-identical pages, not real tables or scans; no 500-page file was tested (`maxPdfPages` is 500, which would take roughly twice as long).
- Cleanup verified: user, documents, chunks, staging rows and temp directory removed.
