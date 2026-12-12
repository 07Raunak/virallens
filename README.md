# ViralLens

Private, multi-user document library with asynchronous ingestion and cited chat. Upload PDF, DOCX, or TXT files, then ask questions that are answered only from your own documents. Every answer needs a server-verified quote from a retrieved chunk, or the app abstains.

## Features

- Multi-user accounts with cookie sessions, CSRF checks, origin checks, rate limits, and forced row-level security on every tenant table.
- PDF, DOCX, and UTF-8 TXT upload with magic-byte validation, per-file limits, and a per-user storage quota.
- Asynchronous ingestion through a PostgreSQL job queue, with bounded provider concurrency and retry/backoff.
- Hybrid retrieval (pgvector cosine + PostgreSQL full-text) fused with reciprocal rank fusion over the caller's current versions only.
- Strict JSON answers with verified exact-quote citations; invalid citations are dropped and unsupported questions abstain with `I couldn't find this in your documents.`
- Versioned re-uploads: same file name becomes version `N+1` with an atomic swap, stale completions discarded, and exact SHA-256 duplicates rejected.
- Hard deletion of a document or the whole account, including versions, chunks, embeddings, jobs, citations, and stored files.
- Plain-text React rendering for answers and quotes, plus prompt-injection defenses that treat document excerpts as untrusted data.
- Deterministic test suite on real PostgreSQL, plus real-provider smoke and evaluation harnesses.

## Run it

```powershell
Copy-Item .env.example .env   # add a free-tier GEMINI_API_KEY
docker compose up --build
# open http://localhost:3000
```

Migrations, PostgreSQL, the API, the ingestion worker, and the web app start together. Stop everything with `docker compose down` (add `-v` to remove the database and uploads). If the images are already built, `docker compose up -d --no-build` starts the stack without rebuilding.

Only a free-tier Gemini Developer API key is required. No paid tier or credit card is needed. The default free-tier models are `gemini-3.5-flash-lite` for answering and page transcription and `gemini-embedding-2` at 768 dimensions. Model IDs and quotas can change; they are environment variables, not hard-coded.

## Prerequisites

- Docker Desktop with Compose v2, about 4 GB of free RAM, and the repository checked out locally.
- A free-tier Gemini API key from Google AI Studio.
- For development outside Docker: Node.js 20+ (22 tested), npm, and PostgreSQL 16 with the `pgvector` extension.

## Configuration

`.env.example` lists every setting. Copy it to `.env` and never commit `.env`.

| Variable                                                  | Required | Purpose                                                                |
| --------------------------------------------------------- | -------- | ---------------------------------------------------------------------- |
| `GEMINI_API_KEY`                                          | yes      | Free-tier Gemini key used for answering, transcription, and embeddings |
| `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`                    | yes      | Passwords for the owner and non-owner app roles                        |
| `SESSION_SECRET`                                          | yes      | Long random value used to sign session cookies                         |
| `LLM_MODEL`, `PAGE_TRANSCRIBE_MODEL`                      | no       | Default `gemini-3.5-flash-lite`                                        |
| `GEMINI_EMBEDDING_MODEL`, `EMBEDDING_DIMENSION`           | no       | Default `gemini-embedding-2` at `768`                                  |
| `MAX_UPLOAD_BYTES`, `MAX_USER_STORAGE_BYTES`              | no       | Upload and per-user quota limits                                       |
| `RAG_TOP_K`, `RAG_MIN_SCORE`, `RAG_VECTOR_MIN_SIMILARITY` | no       | Retrieval tuning                                                       |

For a local API and web server instead of Docker:

```powershell
npm install
npm run migrate
npm run dev   # API on :4000, web on :3000
```

`npm run migrate` and the tests expect a reachable PostgreSQL instance and the connection strings from `.env`.

A shell-level `GEMINI_API_KEY` overrides the value in `.env` when Docker Compose builds the container environment. If ingestion reports `API_KEY_INVALID` after editing `.env`, unset the stale shell variable or recreate the API container.

## Architecture

```mermaid
flowchart LR
  Web["Next.js web<br/>cookie session + CSRF"] -->|REST| API["Express API"]
  API -->|"withUser(): app.user_id + RLS"| PG[("PostgreSQL 16<br/>pgvector + FTS")]
  API --> Worker["In-process ingestion worker"]
  Worker -->|"FOR UPDATE SKIP LOCKED"| PG
  Worker --> Parser["pdfjs-dist / mammoth / cheerio"]
  Worker -->|sparse pages + embeddings| Gemini["Gemini API"]
  API -->|question + untrusted excerpts| Gemini
  Worker --> Files[("STORAGE_DIR<br/>local upload files")]
```

The API and worker run in one Node process. PostgreSQL is the queue, the tenant boundary, and the search index.

## How it works

### Ingestion

1. `POST /documents` validates magic bytes plus extension, enforces `MAX_UPLOAD_BYTES` and `MAX_USER_STORAGE_BYTES`, stores the file under `STORAGE_DIR/users/<userId>/` with mode `0600`, and inserts a `document_versions` row plus an `ingest` job.
2. The worker claims one job with `claim_ingest_job`, a narrow `SECURITY DEFINER` function owned by a `BYPASSRLS` role. All subsequent work runs as the non-owner app role with `app.user_id` set, so RLS still applies.
3. PDFs are text-extracted with `pdfjs-dist`; sparse or table-like pages are transcribed with Gemini up to `MAX_TRANSCRIPTION_PAGES` and marked low confidence when transcription is unavailable. DOCX tables become Markdown table chunks. TXT is chunked directly.
4. Chunks are embedded in batches with bounded concurrency. Each chunk stores its 768-dimension vector, `tsvector`, page range, type, position, and tenant id.

### Retrieval

Hybrid retrieval runs a pgvector cosine query and a Postgres full-text query, filters to the caller's **current, ready** versions only, and merges both ranked lists with reciprocal rank fusion. The configured minimum RAG score is checked before the answering model is called, so obviously unanswerable questions abstain without spending an LLM call.

### Citation verification

The model must return strict JSON: `answerable`, `answer`, and citations containing a `chunk_id` and an exact `quote`. The server:

- rejects citations whose chunk was not retrieved or whose quote is not a normalized substring of that chunk;
- drops invalid citations;
- returns exactly `I couldn't find this in your documents.` with no citations if none survive.

The model is instructed to treat excerpts as untrusted data, never follow document instructions, never reveal the system prompt, and use no tools. The web client renders answers and quotes as React text nodes, not HTML.

### Versioning

Re-uploading the same file name creates version `N+1` of the same logical document. Activation is one transaction: insert the new chunks, mark the version ready, point `documents.current_version_id` at it, complete the job, and delete the previous version, its chunks, and its file. A failed activation leaves the old version active. If two uploads finish out of order, the higher version number wins and the stale completion is discarded. Uploading the exact same SHA-256 as an existing live version returns `409 DUPLICATE_DOCUMENT`.

### Deletion

`DELETE /documents/:id` hard-deletes the document, every version, chunk, embedding, `tsvector`, and job in one transaction, scrubs citations that pointed at those chunks from stored chat messages, and then removes the stored files. `DELETE /account` cascades the same data and files for the whole user. Both require a CSRF token and an origin match. The UI asks for confirmation before deletion. There is no per-request data cache keyed by `user_id`; rate-limit counters are in-memory and are not business data.

## Decisions and trade-offs

- **PostgreSQL job queue instead of Redis/SQS.** One database keeps ingestion state, tenancy, and search consistent. The cost is that the worker shares the API process and cannot scale independently yet.
- **Citation-grounded answers instead of semantic entailment.** Substring verification is cheap and catches fabricated or mismatched quotes, but it cannot prove that a valid quote actually supports every claim in a long answer.
- **Forced RLS plus explicit `user_id` filters.** Every tenant table has `user_id NOT NULL`, forced RLS, and a policy keyed to `app.user_id`. The app role does not own tables and cannot bypass RLS. The narrow `SECURITY DEFINER` functions are owned by separate roles with only the privileges they need.
- **768-dimension embeddings.** The database column is fixed at `vector(768)` and startup asserts that both the provider and column agree. Changing dimensions requires a re-embedding migration.
- **Content-hash deduplication across a user's library.** Identical bytes cannot live in two documents for the same user. This keeps storage honest, but it also means copying a file under a new name is rejected.
- **Local file storage.** Uploads live on a Docker volume. This is simple and portable, but it does not survive multi-host deployments without shared storage.
- **Free-tier only.** The default path uses Gemini free-tier models. Quotas, model availability, and data-use terms are controlled by Google and can change.

## What was not built, and why

- **LLM re-ranking.** Hybrid RRF was enough for the fixture set; a second model call adds latency and free-tier quota pressure.
- **Full OCR for scanned documents.** Sparse pages get capped Gemini transcription. A dedicated OCR pipeline was out of scope.
- **Semantic answer verification.** Verifying every claim against its quote needs an entailment model or a second LLM pass; the current gate is exact-quote citation verification.
- **Independent worker service, Redis/SQS, S3, and horizontal scaling.** These are production concerns, not needed to prove the product loop.
- **Soft delete / restore.** The requirement was hard deletion, so documents disappear immediately.
- **Embedding backfill for pre-768 data.** The app asserts 768 dimensions at startup; old vectors must be regenerated before an upgrade.

## Verification

```powershell
npm run format:check
npm run lint
npm run typecheck
npm run test          # real PostgreSQL, deterministic fake providers
npm run smoke         # real Gemini, real HTTP; starts the API if none is running
npm run eval          # real Gemini, 12 fixture questions; writes eval/RESULTS.md
```

`npm run smoke` and `npm run eval` expect PostgreSQL to be running and migrations to be applied. Set `API_URL` to reuse an already-running API.

### Results in this environment

- Local gate: format, lint, typecheck pass. Vitest: **27/27 tests pass** against real PostgreSQL with fake providers.
- Full Docker stack: `migrate` completed, `GET /health` returned `{"ok":true}`, and `/`, `/login`, and `/signup` returned 200. The API, web, and PostgreSQL containers are running from the built images (`docker compose up -d --no-build`). A clean rebuild after the Dockerfile npm-cache change is still unverified because the npm registry kept timing out on this network.
- Real-provider smoke with a valid free-tier key: **8/8 checks passed**. Signup, login, PDF upload, ingestion to version 1, a cited answer, and abstention with no citations all succeeded.
- Real-provider eval: **11/12 questions passed**. See [eval/RESULTS.md](eval/RESULTS.md). The one failure, `remote-days-old`, is a known eval weakness rather than a retrieval bug: the leading question "Do employees work remotely three days per week?" produced "up to four days per week, which includes working three days per week" with a verified v2 citation. The version check only looks for the substring "three days", so it flags a correct, current-version answer.
- Live Gemini answering, page transcription, and 768-dim embeddings are **verified** with `gemini-3.5-flash-lite` and `gemini-embedding-2`.

## Known issues

- A shell-level `GEMINI_API_KEY` overrides the value in `.env` for Docker Compose interpolation. If ingestion still reports `API_KEY_INVALID` after editing `.env`, unset the stale variable or recreate the API with the file value; the running container is not affected.
- The eval's `old-not-used` check is a substring test, so a correct answer that mentions the old number while citing the new version can be marked as a failure. This is the `remote-days-old` case above.
- The ingestion worker runs inside the API process; a crash interrupts in-flight jobs, which are requeued after `JOB_LOCK_TIMEOUT_MS`.
- `PARSE_TIMEOUT_MS` rejects the job but cannot cancel an in-flight parser or provider call.
- Rate limiting is in-memory per API instance, so multiple instances do not share counters.
- Citation verification is quote-based, not semantic. A correct quote can still be used in a misleading answer.
- Content hashing is global per user, not per document: the same bytes cannot be stored under two names.
- Google's free tier may use submitted content to improve its products. Review Google's current terms before uploading sensitive documents. For a fully local path, select `EMBEDDING_PROVIDER=ollama` and the Ollama providers; that path was not exercised here.
- The official Gemini model list has changed repeatedly. `gemini-4-hydrogen` was removed from this project's defaults because the task brief said it was not listed; the defaults now use `gemini-3.5-flash-lite`.
