# Project Rules

This repository follows `.cursor/rules/project.mdc`. Treat that file as binding for implementation, security, testing, and deletion behavior.

## My choices

- No paid services, paid tiers, or credit-card requirements. Use free-tier APIs or local software only.
- Default answering model: Gemini Developer API `gemini-3.5-flash-lite`; page transcription: Gemini `gemini-3.5-flash-lite` (this replaced `gemini-4-hydrogen`, which the brief said is not listed). Model names are configurable through environment variables, and `GEMINI_API_KEY` belongs only in the ignored `.env` file.
- Keep `LLMProvider`, `EmbeddingProvider`, and `PageTranscriber` interfaces. Ollama remains an optional local LLM; when selected, page transcription is a no-op and ingestion uses extracted text.
- Embeddings use Gemini `gemini-embedding-2` by default or local Ollama `nomic-embed-text`, both configured for 768 dimensions. Ollama remains available for fully local chunk processing but is not required.
- Never require a local LLM for the default answering path; this development machine has limited memory and no GPU.
