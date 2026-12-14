# DocuChat: Chat With Your Documents

Upload your own documents, then ask questions about them in plain English. Answers include validated sources showing the document name, page (when available), section or line location, and a quoted excerpt when it can be verified against the original text.

## Demo video

[Watch the DocuChat Demo](https://drive.google.com/file/d/1s94kM4esoujWw9QxsMcpjhQRLKYhmvcy/view?usp=sharing)

The video demonstrates the application's setup and key workflows, including authentication, document upload, document Q&A, version replacement, deletion, and user isolation.

The decision I would defend hardest: **atomic document-version activation** (see Key decisions below). A replacement is processed while the previous ready version stays searchable, and it becomes active only after all its chunks and embeddings are saved. Users never see a half-processed document, and a failed replacement never leaves them without a working version.

## What it does
- Sign up and log in. Your documents are private to you.
- Upload PDF, Word (DOCX) and text files.
- Ask questions. Factual answers are grounded in passages retrieved from your documents, with sources you can open. Recent messages in the conversation only help to understand follow-up questions such as "what about that clause?".
- If the documents do not contain the answer, it says so instead of guessing.
- Upload a new version. The latest successfully processed version is used for answers; the previous version remains available while a replacement is processing.
- Delete a document. It disappears from search immediately, and background cleanup removes its stored files and related data.

## Requirements
You need three things: **Git**, **Docker**, and a **free Gemini API key** from https://aistudio.google.com/apikey. You do not need to install a database, Node.js or anything else.

## Quick start (one command)

```
git clone https://github.com/Bhaveshgithub0595/DocuChat.git
cd DocuChat
```
Then run:
- **Windows (PowerShell):** `.\setup.ps1`
- **Mac or Linux:** `sh setup.sh`

The script asks for your Gemini key (typing is hidden), creates a secret for logins, builds everything and opens the app in a private browser window at http://localhost:3000/login. The first start takes a few minutes. Then sign up, upload a small dummy document and start asking.

Good to know:
- Install and start Docker first if you can. The script tries to install it for you, but that can fail, especially on a Mac without admin rights. If Docker is not running, start it, wait until it says running, and run the script again.
- Ports 3000 and 4000 must be free.
- Press Ctrl+C to stop. Your data is kept for next time.
- Your key is saved only in a local `.env` file that is never committed or put into an image.
- Each computer has its own database, so accounts and documents are not shared between computers.
- Use only dummy or public documents. Your questions and the relevant document text are sent to Google Gemini.

Prefer to set it up yourself? Create a `.env` file next to `docker-compose.yml` with `JWT_SECRET=` (any random text, 32 or more characters) and `GEMINI_API_KEY=`, then run `docker compose --profile app up --build` and open http://localhost:3000. More options are in [docs/TECHNICAL_DETAILS.txt](docs/TECHNICAL_DETAILS.txt).

## How it works
```
Browser -> Next.js website -> Express API -> PostgreSQL (with pgvector)
                                  |                ^
                                  v                |
                          Worker (reads, splits and embeds files)
                                  |
                                  v
                          Google Gemini (embeddings and answers)
```
1. **Upload:** the file is saved and a background worker reads it, splits it into small chunks (keeping page and section), and turns each chunk into numbers (an embedding) with Gemini.
2. **Ask:** your question is matched against your chunks in two ways, by meaning and by exact keywords, and the best matches are combined.
3. **Answer:** Gemini writes a short answer from those retrieved chunks. The last few messages of the conversation are included only to interpret follow-up questions; facts must come from the chunks.
4. **Check:** the server checks that every source the answer cites really was one of those chunks, and builds the document name, page and section itself. If the check fails, you get a plain "unsupported" reply instead of a doubtful answer.

Stack: Next.js, TypeScript and Tailwind for the website; Express and TypeScript for the API; PostgreSQL with pgvector; Google Gemini (`gemini-embedding-2` and `gemini-3.5-flash-lite`).

## Key decisions and why
- **Meaning plus keyword search.** Meaning search finds reworded text; keyword search finds exact numbers, names and clause numbers. Trade-off: the keyword part works for English only.
- **Hardest decision to defend: a new version goes live only when it is fully ready (atomic activation).** The replacement is processed in the background while the previous ready version stays searchable. Only when all chunks and embeddings are saved does a single database step switch the new version on. This avoids exposing a half-processed document and avoids losing a working version when a replacement fails. Trade-off: after an upload you must wait for processing to finish (large files take minutes) before the new version is searchable.
- **The server checks every citation.** The AI can only cite text it was actually given. Trade-off: sometimes a good answer is refused because its citation did not pass the check.
- **Everything is tied to the user.** Every document, chunk and chat belongs to one user, and every search is filtered by that user. Asking for someone else's document looks the same as asking for one that does not exist.
- **Slow and careful embedding.** The free Gemini tier has tight limits, so files are embedded in small batches with retries, and progress is saved so a crash can resume.
- **Exact search instead of an approximate index.** It never hides a match, but it gets slower as one user's chunk count grows.

## What I chose not to build, and why
- **Excel files:** to keep the first version focused on getting PDF, Word and text answers right.
- **Scanned documents (OCR):** scanned PDFs are accepted but give a warning and no searchable text.
- **Reading charts and images:** tables are extracted as plain text, but pictures and charts are not interpreted.
- **Withdrawing consent:** users accept a data-use notice once; there is no button to withdraw it.

## Biggest risks
- **Free Gemini limits:** quotas are low and not published, so big files can be slow and answers can sometimes say the service is busy.
- **Privacy:** document text and questions go to Google. On the free tier Google may use them to improve its products. Use dummy or public documents only.
- **A citation does not prove the answer:** the check shows the source passage exists and the quote is real, not that it truly supports the claim. Check important answers against the source.
- **Prompt injection:** a malicious document could try to steer the AI. The prompt and the server-side checks reduce this but cannot remove it.
- **Limited testing:** it was tested on small made-up documents, not on a wide range of real-world files (messy layouts, scans, other languages).

## Testing
- **262 automated API tests** (they use a fake Gemini, so they need no key): privacy between users, versions, deletion, citations and failures. Run them with `npm test`.
- **20 questions against real Gemini** on made-up documents with tables, a prompt-injection sentence and two versions: 20 of 20 answered correctly with correct citations. Results are in `apps/api/eval/results/latest.md`.
- **Large PDF runs** (40, 100 and 250 pages, made-up text): all ready, with the hidden test facts found at the top of the results. A first 100-page run failed because of Gemini rate limits; that led to the batching and retry design. Details are in `apps/api/eval/results/stress.md`.
- Not tested: 500 pages (the maximum), PDFs with real tables at large scale, and arbitrary real-world documents.

## How AI was used
I used GitHub Copilot CLI and ChatGPT as AI assistants while building this project, for implementation, code review, tests and documentation. I made the product and design decisions, reviewed each step, and approved changes before they were committed. Neither tool checked its own work: tests, code review and real-Gemini runs did. Representative prompts are in [AI_PROMPTS.md](AI_PROMPTS.md); they are not a full transcript.

**One place the AI was wrong:** during deployment research, an AI-written report said Vercel Hobby functions can run up to 300 seconds. The official Vercel documentation says the Hobby limit is 60 seconds (300 is for Pro). That mattered because Gemini calls and retries can take longer than 60 seconds. I caught it by checking the provider's documentation, changed the deployment decision and did not migrate. DocuChat has not been deployed to Vercel.

## More detail
The full technical notes (all settings, every endpoint, retrieval and citation rules, failure handling and the detailed test results) are in [docs/TECHNICAL_DETAILS.txt](docs/TECHNICAL_DETAILS.txt).
