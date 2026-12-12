import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { messageSchema } from '@virallens/shared';

import { requireCsrf, requireSession, type AuthenticatedRequest } from '../auth/middleware.js';
import { withUser } from '../db.js';
import { env } from '../env.js';
import { AppError } from '../errors.js';
import type { ChatTurn, ProviderSet } from '../providers/contracts.js';
import { retrieveRelevantChunks, type RetrievedChunk } from './retrieval.js';

const abstention = "I couldn't find this in your documents.";

const answerSchema = z.object({
  answerable: z.boolean(),
  answer: z.string().max(20_000),
  citations: z
    .array(
      z.object({
        chunk_id: z.string().uuid(),
        quote: z.string().min(1).max(4_000),
      }),
    )
    .max(20),
});

function conversationIdParam(value: string | string[] | undefined): string {
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new AppError('CONVERSATION_NOT_FOUND', 404);
  return parsed.data;
}

function chatLimiter(maxQuestions = env.CHAT_RATE_LIMIT_PER_15_MIN) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: maxQuestions,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = (req as AuthenticatedRequest).userId;
      return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? '0.0.0.0');
    },
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'You have reached the question limit. Try again in 15 minutes.',
        },
      });
    },
  });
}

function normalizeQuote(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
}

function condensedQuestion(question: string, history: ChatTurn[]): string {
  if (
    !/^(what about|how about|and\b|why\b|which\b|it\b|that\b|those\b|they\b|them\b)/iu.test(
      question.trim(),
    )
  ) {
    return question;
  }
  const previousQuestion = [...history].reverse().find((turn) => turn.role === 'user')?.content;
  return previousQuestion ? `${previousQuestion}\nFollow-up: ${question}` : question;
}

function verifiedCitations(
  candidates: z.infer<typeof answerSchema>['citations'],
  retrieved: RetrievedChunk[],
) {
  const byId = new Map(retrieved.map((chunk) => [chunk.id, chunk]));
  return candidates.flatMap((candidate) => {
    const chunk = byId.get(candidate.chunk_id);
    if (!chunk || !normalizeQuote(chunk.content).includes(normalizeQuote(candidate.quote)))
      return [];
    return [
      {
        chunk_id: chunk.id,
        quote: candidate.quote,
        document_name: chunk.documentName,
        version_number: chunk.versionNumber,
        uploaded_at: chunk.uploadedAt,
        page_start: chunk.pageStart,
        page_end: chunk.pageEnd,
      },
    ];
  });
}

export function createChatRouter(
  providers: ProviderSet,
  options: { questionLimit?: number } = {},
): express.Router {
  const router = express.Router();
  router.get('/', requireSession, async (req: AuthenticatedRequest, res, next) => {
    try {
      const userId = req.userId!;
      const result = await withUser(userId, (client) =>
        client.query(
          `SELECT c.id, c.title, c.created_at,
              (SELECT m.content FROM messages AS m
               WHERE m.user_id = c.user_id AND m.conversation_id = c.id
               ORDER BY m.created_at DESC LIMIT 1) AS last_message
           FROM conversations AS c
           WHERE c.user_id = $1
           ORDER BY c.created_at DESC`,
          [userId],
        ),
      );
      res.json({ conversations: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', requireSession, requireCsrf, async (req: AuthenticatedRequest, res, next) => {
    try {
      const userId = req.userId!;
      const title =
        typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 160) : null;
      const result = await withUser(userId, (client) =>
        client.query(
          'INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING id, title, created_at',
          [userId, title],
        ),
      );
      res.status(201).json({ conversation: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/messages', requireSession, async (req: AuthenticatedRequest, res, next) => {
    try {
      const userId = req.userId!;
      const conversationId = conversationIdParam(req.params.id);
      const result = await withUser(userId, async (client) => {
        const conversation = await client.query(
          'SELECT id FROM conversations WHERE user_id = $1 AND id = $2',
          [userId, conversationId],
        );
        if (conversation.rowCount === 0) throw new AppError('CONVERSATION_NOT_FOUND', 404);
        return client.query(
          `SELECT id, role, content, citations, created_at
           FROM messages WHERE user_id = $1 AND conversation_id = $2
           ORDER BY created_at ASC`,
          [userId, conversationId],
        );
      });
      res.json({ messages: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/:id/messages',
    requireSession,
    chatLimiter(options.questionLimit),
    requireCsrf,
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const input = messageSchema.parse(req.body);
        const userId = req.userId!;
        const conversationId = conversationIdParam(req.params.id);
        const { history, userMessageId } = await withUser(userId, async (client) => {
          const conversation = await client.query(
            'SELECT id FROM conversations WHERE user_id = $1 AND id = $2',
            [userId, conversationId],
          );
          if (conversation.rowCount === 0) throw new AppError('CONVERSATION_NOT_FOUND', 404);
          const previous = await client.query<ChatTurn>(
            `SELECT role, content FROM messages
             WHERE user_id = $1 AND conversation_id = $2
             ORDER BY created_at DESC LIMIT $3`,
            [userId, conversationId, env.CHAT_HISTORY_TURNS * 2],
          );
          const userMessage = await client.query<{ id: string }>(
            `INSERT INTO messages (user_id, conversation_id, role, content)
             VALUES ($1, $2, 'user', $3) RETURNING id`,
            [userId, conversationId, input.content],
          );
          return {
            history: previous.rows.reverse(),
            userMessageId: userMessage.rows[0]!.id,
          };
        });

        const searchQuestion = condensedQuestion(input.content, history);
        const retrieved = await retrieveRelevantChunks(
          userId,
          searchQuestion,
          providers.embeddings,
        );
        let answer = abstention;
        let citations: ReturnType<typeof verifiedCitations> = [];
        let answered = false;

        if ((retrieved[0]?.score ?? 0) >= env.RAG_MIN_SCORE) {
          let generated: z.infer<typeof answerSchema> | undefined;
          for (let attempt = 0; attempt < 2 && !generated; attempt += 1) {
            const raw = await providers.llm.answer({
              question: input.content,
              history,
              excerpts: retrieved.map((chunk) => ({
                chunkId: chunk.id,
                content: chunk.content,
                documentName: chunk.documentName,
                versionNumber: chunk.versionNumber,
                pageStart: chunk.pageStart,
                pageEnd: chunk.pageEnd,
              })),
            });
            try {
              generated = answerSchema.parse(JSON.parse(raw));
            } catch {
              generated = undefined;
            }
          }

          if (generated?.answerable) {
            citations = verifiedCitations(generated.citations, retrieved);
            if (citations.length > 0) {
              answer = generated.answer.trim();
              answered = answer.length > 0;
            }
          }
        }

        if (!answered) {
          answer = abstention;
          citations = [];
        }

        const saved = await withUser(userId, (client) =>
          client.query<{ id: string; created_at: Date }>(
            `INSERT INTO messages (user_id, conversation_id, role, content, citations)
             VALUES ($1, $2, 'assistant', $3, $4::jsonb) RETURNING id, created_at`,
            [userId, conversationId, answer, JSON.stringify(citations)],
          ),
        );
        res.status(201).json({
          user_message_id: userMessageId,
          message: {
            id: saved.rows[0]!.id,
            role: 'assistant',
            content: answer,
            citations,
            created_at: saved.rows[0]!.created_at,
            answerable: answered,
          },
          abstained: !answered,
        });
      } catch (error) {
        if (error instanceof AppError) {
          res.status(error.status).json({ error: { code: error.code, message: error.message } });
          return;
        }
        next(error);
      }
    },
  );

  return router;
}
