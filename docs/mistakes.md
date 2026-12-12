# Mistakes Log

Concrete mistakes found while building this project, with the fix that landed.

1. **Wrong default transcription model.** The code shipped `PAGE_TRANSCRIBE_MODEL=gemini-4-hydrogen` even though the task brief said that model was not listed. It was replaced with `gemini-3.5-flash-lite` in `env.ts`, `.env.example`, `docker-compose.yml`, and the local ignored `.env`. See `docs/AI_SETUP.md` for the longer note.
2. **SQL parameter numbering bug in citation scrubbing.** The document-delete scrub query referenced an unused `$2`, so PostgreSQL returned `could not determine data type of parameter $2` and the delete route returned 500. The parameters were renumbered to `$1`/`$2` and the new regression test passes.
3. **Vitest ran compiled output.** `npm run build` wrote `dist/test/*.js`, and Vitest's default include pattern picked both source and compiled tests. Two `beforeAll` hooks then raced on `ALTER ROLE`, producing `tuple concurrently updated`. `vitest.config.ts` now excludes `**/dist/**`.
4. **Duplicate-content check blocked retries.** A failed ingestion left a hash row that prevented uploading the same file again. Failed versions are now deleted and replaced on retry.
5. **Out-of-order version activation.** An older upload finishing after a newer one could become current. `finishIngestion` locks the document and discards stale completions by version number.
6. **Malformed UUIDs returned 500.** Path parameters went straight to PostgreSQL. Zod UUID checks now return 404 for documents and conversations.
7. **DOCX magic-byte mismatch.** The validator expected `application/zip`, but `file-type` reports the OOXML DOCX MIME. It now accepts both and still checks required package entries.
8. **`pdfjs-dist` font URL failed on a path with a space.** `file://` URLs broke under `RAUNAK KUMAR`. The code uses a forward-slash filesystem prefix instead.
9. **Legacy duplicate environment keys.** An ignored `.env` contained duplicate and obsolete provider keys. They were removed so the checked keys win.
10. **Test fixture patch interleaved setup.** A broad patch merged setup into `seedAllTenantRows`; the helper was restored before continuing.
11. **PowerShell quoting during environment audit.** One nested-quoting command failed without modifying `.env`; later inspection printed lengths only, never secret values.
12. **The available Gemini key was invalid.** A direct `models.list` request and the first real smoke run both returned `API_KEY_INVALID`. This was not fixed in code because no valid key was available; it is recorded as a blocked verification in `eval/RESULTS.md` and `docs/HANDOFF.md`.
13. **Gemini documentation drift.** The live model page and the task brief disagreed about `gemini-4-hydrogen`. The brief was treated as the requirement, so the model was removed from defaults even though the live page currently lists it as free.
