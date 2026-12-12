# Handoff

Last updated: 2026-12-12

## Status

Phase 1 (asynchronous ingestion) and Phase 2 (cited chat) are implemented and the local gate passes against real PostgreSQL with deterministic test-only providers.

- `npm run format:check`: pass
- `npm run lint`: pass (0 errors, 0 warnings)
- `npm run typecheck`: pass (api, web, shared)
- `npm run test`: pass (24 tests, real PostgreSQL, fake providers)

The real Gemini path, Ollama path, and the full Docker stack have not been exercised in this environment. See "Unverified" below.

## What is done

### Ingestion

- Upload endpoint accepts PDF, DOCX, and UTF-8 TXT, validates magic bytes plus extension, requires the DOCX package entries, and stores files under `STORAGE_DIR/users/<userId>/` with `0600` permissions.
- Request and processing limits: `MAX_UPLOAD_BYTES`, `MAX_PDF_PAGES`, `MAX_TRANSCRIPTION_PAGES`, `PARSE_TIMEOUT_MS`, `EMBEDDING_BATCH_SIZE`, and `MAX_EMBEDDING_CONCURRENCY`.
- Specific failures: `EMPTY_FILE`, `UNSUPPORTED_TYPE`, `FILE_TOO_LARGE`, `CORRUPT_FILE`, `PASSWORD_PROTECTED_PDF`, `TOO_MANY_PAGES`, `NO_EXTRACTABLE_TEXT`, `PARSE_TIMEOUT`, `PROVIDER_RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `EMBEDDING_DIMENSION_MISMATCH`.
- PDF text is extracted with `pdfjs-dist`; sparse or table-like pages are transcribed once with Gemini (capped per document) and marked `low_confidence` when transcription is unavailable. DOCX tables become Markdown table chunks.
- Jobs live in PostgreSQL and are claimed through `claim_ingest_job`, a narrow `SECURITY DEFINER` function owned by a `BYPASSRLS` worker role. All real work then runs through the app role with `app.user_id` set.
- Provider calls batch embeddings, use `p-limit`, and retry 429/5xx with exponential backoff before surfacing `PROVIDER_RATE_LIMITED` / `PROVIDER_UNAVAILABLE`.
- Exact `(user_id, content_hash)` duplicates return `409 DUPLICATE_DOCUMENT`. A failed version can be uploaded again: the failed row is replaced instead of blocking recovery.
- Re-uploads activate atomically. Chunks, version status, `documents.current_version_id`, job completion, deletion of the previous version/chunks, and deletion of the old file all happen around one transaction. A newer version that finishes after an older in-flight upload wins; the stale upload is discarded.
- Document and account deletion hard-delete database rows (RLS cascades) and stored files.

### Chat with citations

- Hybrid retrieval combines pgvector cosine search and Postgres full-text search with reciprocal rank fusion. Only the caller's current, `ready` versions are eligible, and the abstain threshold is checked before calling the LLM.
- Answers are requested as strict JSON, validated with Zod, and retried once on invalid JSON.
- Every citation is verified server-side: the quote must be a case/whitespace-normalized substring of the retrieved chunk. Invalid citations are dropped; if none remain, the response abstains with exactly `I couldn't find this in your documents.`
- Prompts delimit retrieved excerpts as untrusted JSON data, disable tools, and define a system boundary that documents do not override. The web client renders message text and quotes as React text, not HTML.
- Conversation history is bounded by `CHAT_HISTORY_TURNS`. Upload and question endpoints have independent per-user 15-minute limits returning `429 RATE_LIMITED`.
- Malformed document and conversation UUIDs return `404` rather than `500`.

### Security

- Every tenant table has `user_id NOT NULL`, forced RLS, and a policy keyed to `app.user_id`.
- Every application query includes `user_id` explicitly. `withUser` sets `app.user_id` with `SET LOCAL` inside each transaction.
- The app role is `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION` and does not own tables. Auth lookups and job claiming use dedicated `SECURITY DEFINER` owners with narrowly scoped privileges.
- Sessions store only SHA-256 token hashes, use httpOnly `SameSite=Lax` cookies, and require a separate CSRF cookie/header match plus Origin check on mutations. Passwords use Argon2id. Login timing is equalized for unknown emails.
- Startup asserts that the provider embedding size and the database column are both 768.
- Error paths log only error names/codes, never document or question text.

## How to run

```powershell
# From the repository root
docker compose up -d postgres

# .env is ignored. Start from .env.example and set GEMINI_API_KEY if using Gemini.
# EMBEDDING_PROVIDER=ollama expects Ollama at OLLAMA_BASE_URL (default 127.0.0.1:11434)
# with `ollama pull nomic-embed-text`.

npm run migrate

# In separate terminals
npm run dev --workspace apps/api
npm run dev --workspace apps/web
```

Open `http://localhost:3000`. Only PostgreSQL is required in Docker for host development.

Tests use real PostgreSQL and deterministic providers; no API key or model download is needed:

```powershell
npm run test
```

Regenerate fixtures with `node scripts/generate-fixtures.mjs`.

## Unverified

- **Real Gemini answering, transcription, and embeddings** were not called because `GEMINI_API_KEY` is empty. Model IDs were checked against the current Gemini docs (`gemini-3.5-flash-lite`, `gemini-4-hydrogen`, `gemini-embedding-2`) and the interactions/embedding request shapes typecheck, but live quota and response behavior need a key.
- **Ollama** is installed but was not running; `nomic-embed-text` was not pulled, so the local embedding path was not exercised.
- **Full Docker stack** (`api`, `migrate`, `web`) was not built or run; only the PostgreSQL container ran.
- **Browser/manual E2E** was not performed; verification is the Supertest integration suite plus the web typecheck/lint.

## Known issues and cuts

- **Cut: LLM reranking.** Retrieval uses vector + FTS RRF only. If answer quality needs it, add a rerank step after retrieval and keep it optional.
- **Cut: scanned-page polish.** Scanned pages get at most `MAX_TRANSCRIPTION_PAGES` Gemini transcription attempts per document; remaining pages are low-confidence. With `LLM_PROVIDER=ollama` there is no OCR/transcription fallback.
- **Cut: side-panel polish.** The citation panel is functional but visually basic.
- Migration `001_initial.sql` declares `vector(1024)`; `003_embedding_dimension.sql` converts it to `vector(768)` with `USING NULL`, so upgrading an existing database clears old embeddings. There is no automatic re-embedding job for pre-768 data.
- `PARSE_TIMEOUT` stops the worker from waiting, but the underlying parse/transcription promise is not truly cancellable.
- Rate-limit counters use the in-memory express-rate-limit store, so they are per-process. A multi-instance deployment needs a shared store.
- The worker runs inside the API process. Claiming is safe for multiple processes, but there is no separate worker deployment.
- The answer text itself is not semantically verified; grounding relies on required, verified citations and the abstain rule.

## Mistakes found and fixed during this phase

- `pdfjs-dist` standard font data was passed as a `file://` URL, which failed on paths containing spaces (`RAUNAK KUMAR`). It now uses a forward-slash filesystem prefix.
- Route handlers passed raw `req.params.id` to UUID lookups, producing `500` for malformed IDs. They now validate with Zod and return `404`.
- The duplicate-content check prevented retrying a file whose first ingestion failed. Failed versions are now replaced on retry.
- Concurrent completion of two versions could let an older upload become current. The worker now compares version numbers under the document row lock and discards stale completions.
- Duplicate legacy `voyage`/`anthropic` keys at the end of the local ignored `.env` were removed so the 768-dimension Ollama/Gemini configuration is unambiguous.
- The suspected model-name problem was not real: current Gemini docs confirm the configured model IDs.

## Suggested next steps

1. Add a Gemini key to `.env` and smoke-test one PDF upload plus one cited answer, including a scanned/table page.
2. Start Ollama, pull `nomic-embed-text`, and repeat ingestion/chat with `EMBEDDING_PROVIDER=ollama`.
3. Build and run the full `docker compose up` stack once, including migrations and the web container.
4. Consider an embedding backfill migration or a note in the upgrade runbook before any real 1024-dimension data exists.
