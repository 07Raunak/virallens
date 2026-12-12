# AI Setup

The project rules and implementation prompt are in:

- `.cursor/rules/project.mdc`
- `CLAUDE.md`

## Mistakes found during implementation

- The initial DOCX sniff expected `application/zip`, but `file-type` reports the OOXML DOCX MIME. The validator now accepts both magic-byte MIME results and still checks required DOCX package entries.
- An overly broad test-fixture patch interleaved setup into `seedAllTenantRows`; the helper was restored and the real-Postgres suite passed before continuing.
- One environment-audit command used invalid nested PowerShell quoting and failed without changing `.env`; later inspection redacted secret values.
- `pdfjs-dist` was given a `file://` standard-font URL, which failed on a path containing a space (`RAUNAK KUMAR`). Switched to a forward-slash filesystem prefix.
- Malformed document/conversation IDs reached UUID lookups and returned 500. Added Zod UUID parameter validation that returns 404.
- The duplicate-content check blocked retrying a file whose first ingestion failed. Failed versions are now replaced on retry.
- Two versions finishing out of order could activate an older upload. The worker now discards stale completions by comparing version numbers under the document row lock.
- Legacy duplicate `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_API_KEY`, `EMBEDDING_DIMENSION`, `ANTHROPIC_*` keys at the end of the ignored `.env` were removed. Model IDs were rechecked against current Gemini docs and were already correct.
