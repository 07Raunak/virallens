import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  APP_DATABASE_URL: z.string().url(),
  APP_DB_USER: z.string().regex(/^[a-z][a-z0-9_]*$/),
  APP_DB_PASSWORD: z.string().min(12),
  WEB_ORIGIN: z.string().url(),
  API_PORT: z.coerce.number().int().positive().default(4000),
  SESSION_SECRET: z.string().min(32),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-4-5'),
  EMBEDDING_PROVIDER: z.enum(['voyage', 'openai']).default('voyage'),
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_MODEL: z.string().default('voyage-3-lite'),
  EMBEDDING_DIMENSION: z.coerce.number().int().positive().default(1024),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(20971520),
  MAX_PDF_PAGES: z.coerce.number().int().positive().default(100),
});

export const env = envSchema.parse(process.env);
