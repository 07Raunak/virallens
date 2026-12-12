import { z } from 'zod';

export const authCredentialsSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(12).max(128),
});

export const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

export const messageSchema = z.object({
  content: z.string().trim().min(1).max(10000),
});

export type AuthCredentials = z.infer<typeof authCredentialsSchema>;
export type MessageInput = z.infer<typeof messageSchema>;
