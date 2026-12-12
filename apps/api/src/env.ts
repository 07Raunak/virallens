import { z } from 'zod';

const envSchema = z.object({
  APP_DATABASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url(),
  API_PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SESSION_SECRET: z.string().min(32),
  GEMINI_API_KEY: z.string().default(''),
  LLM_PROVIDER: z.enum(['gemini', 'ollama']).default('gemini'),
  LLM_MODEL: z.string().default('gemini-3.5-flash-lite'),
  PAGE_TRANSCRIBE_MODEL: z.string().default('gemini-3.5-flash-lite'),
  EMBEDDING_PROVIDER: z.enum(['gemini', 'ollama']).default('gemini'),
  EMBEDDING_MODEL: z.string().default('nomic-embed-text'),
  GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-2'),
  EMBEDDING_DIMENSION: z.coerce
    .number()
    .int()
    .refine((dimension) => dimension === 768, 'Embedding dimensions must be 768')
    .default(768),
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(20971520),
  MAX_USER_STORAGE_BYTES: z.coerce.number().int().positive().default(104857600),
  MAX_PDF_PAGES: z.coerce.number().int().positive().default(100),
  MAX_TRANSCRIPTION_PAGES: z.coerce.number().int().nonnegative().default(3),
  MAX_EMBEDDING_CONCURRENCY: z.coerce.number().int().positive().default(2),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().positive().default(16),
  UPLOAD_RATE_LIMIT_PER_15_MIN: z.coerce.number().int().positive().default(10),
  CHAT_RATE_LIMIT_PER_15_MIN: z.coerce.number().int().positive().default(30),
  JOB_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  JOB_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  JOB_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(2000),
  PARSE_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
  RAG_TOP_K: z.coerce.number().int().positive().default(6),
  RAG_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.005),
  RAG_VECTOR_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).default(0.25),
  CHAT_HISTORY_TURNS: z.coerce.number().int().nonnegative().default(6),
  AUTH_RATE_LIMIT_PER_15_MIN: z.coerce.number().int().positive().default(20),
  STORAGE_DIR: z.string().default('storage/uploads'),
});

export const env = envSchema.parse(process.env);
