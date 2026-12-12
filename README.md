# ViralLens

Private, multi-user document library with asynchronous ingestion and cited chat.

## Local Development

1. Copy `.env.example` to `.env`. Set a Gemini Developer API key in `GEMINI_API_KEY` for default answering and PDF transcription. The example contains no key; model availability and free-tier quotas can change.
2. Start only PostgreSQL: `docker compose up -d postgres`.
3. Apply migrations with `npm run migrate`.
4. In separate terminals, run the API and web workspaces with `npm run dev --workspace apps/api` and `npm run dev --workspace apps/web`.
5. Open `http://localhost:3000`.

The API worker runs in the API process and claims ingestion jobs with PostgreSQL `FOR UPDATE SKIP LOCKED`. Tests use real PostgreSQL and deterministic test-only providers, so provider credentials and model downloads are not needed for the test suite. Run `node scripts/generate-fixtures.mjs` to regenerate the PDF, DOCX, and text fixtures.

`EMBEDDING_PROVIDER=ollama` uses `nomic-embed-text` through Ollama's `/api/embed` endpoint and is recommended for local embeddings. `EMBEDDING_PROVIDER=gemini` uses `gemini-embedding-2`. Both are configured for 768 dimensions. Answering defaults to Gemini `gemini-3.5-flash-lite`, with PDF page transcription on `gemini-4-hydrogen`. Ollama answering is optional; when selected, transcription is disabled and extracted text is used. No paid tier or credit card is required for the documented free path.

Google's Gemini Developer API free tier may use submitted content to improve Google products; review Google's current terms before uploading sensitive documents. Ollama embeddings are the local-only option.

## Verification

Run the full gate with `npm run format:check`, `npm run lint`, `npm run typecheck`, and `npm run test`. Integration tests require the local PostgreSQL service from step 2.
