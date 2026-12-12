import { withUser } from '../db.js';
import { env } from '../env.js';
import { AppError } from '../errors.js';
import type { EmbeddingProvider } from '../providers/contracts.js';

export type RetrievedChunk = {
  id: string;
  content: string;
  documentName: string;
  versionNumber: number;
  uploadedAt: Date;
  pageStart: number;
  pageEnd: number;
  score: number;
};

type ChunkRow = {
  id: string;
  content: string;
  document_name: string;
  version_number: number;
  uploaded_at: Date;
  page_start: number;
  page_end: number;
  similarity?: number;
};

function vectorLiteral(values: number[]): string {
  if (
    values.length !== env.EMBEDDING_DIMENSION ||
    values.some((value) => !Number.isFinite(value))
  ) {
    throw new AppError('EMBEDDING_DIMENSION_MISMATCH', 500);
  }
  return `[${values.join(',')}]`;
}

export async function retrieveRelevantChunks(
  userId: string,
  query: string,
  embeddings: EmbeddingProvider,
): Promise<RetrievedChunk[]> {
  const vector = vectorLiteral(await embeddings.embedQuery(query));
  if (embeddings.dimensions !== env.EMBEDDING_DIMENSION) {
    throw new AppError('EMBEDDING_DIMENSION_MISMATCH', 500);
  }

  return withUser(userId, async (client) => {
    const vectorResults = await client.query<ChunkRow>(
      `SELECT c.id, c.content, d.name AS document_name,
          v.version_number, v.uploaded_at, c.page_start, c.page_end,
          1 - (c.embedding <=> $2::vector) AS similarity
       FROM chunks AS c
       JOIN document_versions AS v ON v.id = c.document_version_id AND v.user_id = c.user_id
       JOIN documents AS d ON d.id = v.document_id AND d.user_id = v.user_id
       WHERE c.user_id = $1 AND d.user_id = $1 AND v.user_id = $1
         AND d.current_version_id = v.id AND v.status = 'ready'
         AND c.embedding IS NOT NULL
        AND 1 - (c.embedding <=> $2::vector) >= $4
       ORDER BY c.embedding <=> $2::vector
       LIMIT $3`,
      [userId, vector, env.RAG_TOP_K, env.RAG_VECTOR_MIN_SIMILARITY],
    );
    const textResults = await client.query<ChunkRow>(
      `SELECT c.id, c.content, d.name AS document_name,
          v.version_number, v.uploaded_at, c.page_start, c.page_end
       FROM chunks AS c
       JOIN document_versions AS v ON v.id = c.document_version_id AND v.user_id = c.user_id
       JOIN documents AS d ON d.id = v.document_id AND d.user_id = v.user_id
       WHERE c.user_id = $1 AND d.user_id = $1 AND v.user_id = $1
         AND d.current_version_id = v.id AND v.status = 'ready'
         AND c.tsv @@ plainto_tsquery('simple', $2)
       ORDER BY ts_rank_cd(c.tsv, plainto_tsquery('simple', $2)) DESC
       LIMIT $3`,
      [userId, query, env.RAG_TOP_K],
    );

    const merged = new Map<string, RetrievedChunk>();
    const mergeRanked = (rows: ChunkRow[]) => {
      rows.forEach((row, index) => {
        const score = 1 / (60 + index + 1);
        const previous = merged.get(row.id);
        if (previous) {
          previous.score += score;
        } else {
          merged.set(row.id, {
            id: row.id,
            content: row.content,
            documentName: row.document_name,
            versionNumber: row.version_number,
            uploadedAt: row.uploaded_at,
            pageStart: row.page_start,
            pageEnd: row.page_end,
            score,
          });
        }
      });
    };

    mergeRanked(vectorResults.rows);
    mergeRanked(textResults.rows);
    return [...merged.values()].sort((left, right) => right.score - left.score);
  });
}
