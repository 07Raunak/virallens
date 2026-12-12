import { PDFDocument } from 'pdf-lib';
import { load as loadHtml } from 'cheerio';
import type { AnyNode } from 'domhandler';
import mammoth from 'mammoth';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

import { env } from '../env.js';
import { AppError } from '../errors.js';
import { ProviderRateLimitError, ProviderUnavailableError } from '../providers/contracts.js';
import type { PageTranscriber } from '../providers/contracts.js';
import type { UploadFileKind } from './file-validation.js';

export type ParsedChunk = {
  content: string;
  pageStart: number;
  pageEnd: number;
  chunkType: 'text' | 'table';
  lowConfidence: boolean;
};

export type ParsedDocument = {
  pageCount: number;
  chunks: ParsedChunk[];
};

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
const standardFontDataUrl = `${path.join(pdfjsRoot, 'standard_fonts').split(path.sep).join('/')}/`;

function estimateTokens(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

function textChunks(
  text: string,
  documentName: string,
  pageNumber: number,
  lowConfidence: boolean,
): ParsedChunk[] {
  const words = text.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];

  const chunks: ParsedChunk[] = [];
  const size = 620;
  const overlap = 70;
  for (let offset = 0; offset < words.length; offset += size - overlap) {
    const body = words.slice(offset, offset + size).join(' ');
    chunks.push({
      content: `${documentName} | page ${pageNumber}\n${body}`,
      pageStart: pageNumber,
      pageEnd: pageNumber,
      chunkType: 'text',
      lowConfidence,
    });
  }
  return chunks;
}

function tableChunk(
  markdown: string,
  documentName: string,
  pageNumber: number,
  lowConfidence: boolean,
): ParsedChunk {
  return {
    content: `${documentName} | page ${pageNumber}\n${markdown.trim()}`,
    pageStart: pageNumber,
    pageEnd: pageNumber,
    chunkType: 'table',
    lowConfidence,
  };
}

function pageText(items: Array<Record<string, unknown>>): string {
  const lines: string[] = [];
  let current = '';
  let lastY: number | undefined;
  let lastRight: number | undefined;

  for (const item of items) {
    if (typeof item.str !== 'string' || item.str.length === 0) continue;
    const transform = item.transform;
    const x = Array.isArray(transform) && typeof transform[4] === 'number' ? transform[4] : 0;
    const y = Array.isArray(transform) && typeof transform[5] === 'number' ? transform[5] : 0;
    const width = typeof item.width === 'number' ? item.width : item.str.length * 4;
    if (lastY !== undefined && Math.abs(y - lastY) > 2) {
      lines.push(current.trim());
      current = '';
      lastRight = undefined;
    }
    const gap = lastRight === undefined ? 0 : x - lastRight;
    current += `${current && gap > 18 ? '  ' : current ? ' ' : ''}${item.str}`;
    lastY = y;
    lastRight = x + width;
    if (item.hasEOL === true) {
      lines.push(current.trim());
      current = '';
      lastY = undefined;
      lastRight = undefined;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines.join('\n').trim();
}

function looksLikeTable(text: string): boolean {
  const lines = text.split(/\r?\n/u).filter(Boolean);
  return lines.filter((line) => /\|/.test(line) || /\S\s{2,}\S/u.test(line)).length >= 2;
}

function markdownTable($: ReturnType<typeof loadHtml>, table: AnyNode): string {
  const rows: string[][] = [];
  $(table)
    .find('tr')
    .each((_rowIndex, row) => {
      const cells: string[] = [];
      $(row)
        .find('th, td')
        .each((_cellIndex, cell) => {
          cells.push($(cell).text().replace(/\s+/gu, ' ').trim());
        });
      if (cells.length > 0) rows.push(cells);
    });
  if (rows.length === 0) return '';

  const width = Math.max(...rows.map((row) => row.length));
  const normalized = rows.map((row) => [...row, ...Array(width - row.length).fill('')]);
  const header = normalized[0]!;
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...normalized.slice(1).map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');
}

async function parseTxt(
  bytes: Buffer,
  documentName: string,
  transcriber: PageTranscriber,
): Promise<ParsedDocument> {
  void transcriber;
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const pages = decoded.replace(/\r\n?/gu, '\n').split('\f');
  if (pages.length > env.MAX_PDF_PAGES) throw new AppError('TOO_MANY_PAGES', 422);
  const chunks = pages.flatMap((page, index) => textChunks(page, documentName, index + 1, false));
  if (chunks.length === 0) throw new AppError('NO_EXTRACTABLE_TEXT', 422);
  return { pageCount: pages.length, chunks };
}

async function parseDocx(bytes: Buffer, documentName: string): Promise<ParsedDocument> {
  const [plain, html] = await Promise.all([
    mammoth.extractRawText({ buffer: bytes }),
    mammoth.convertToHtml({ buffer: bytes }),
  ]);
  const $ = loadHtml(html.value);
  const tables: ParsedChunk[] = [];
  $('table').each((_index, table) => {
    const markdown = markdownTable($, table);
    if (markdown) tables.push(tableChunk(markdown, documentName, 1, false));
  });
  $('table').remove();
  const body = $.root().text().trim() || plain.value.trim();
  const chunks = [...textChunks(body, documentName, 1, false), ...tables];
  if (chunks.length === 0) throw new AppError('NO_EXTRACTABLE_TEXT', 422);
  return { pageCount: 1, chunks };
}

async function splitPdfPage(bytes: Buffer, pageIndex: number): Promise<Uint8Array> {
  const original = await PDFDocument.load(bytes);
  const page = await PDFDocument.create();
  const [copy] = await page.copyPages(original, [pageIndex]);
  page.addPage(copy!);
  return page.save();
}

async function parsePdf(
  bytes: Buffer,
  documentName: string,
  transcriber: PageTranscriber,
): Promise<ParsedDocument> {
  const loadingTask = getDocument({ data: new Uint8Array(bytes), standardFontDataUrl });
  let pdf: Awaited<typeof loadingTask.promise>;
  try {
    pdf = await loadingTask.promise;
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'PasswordException') throw new AppError('PASSWORD_PROTECTED_PDF', 422);
    throw new AppError('CORRUPT_FILE', 422);
  }

  if (pdf.numPages > env.MAX_PDF_PAGES) {
    await loadingTask.destroy();
    throw new AppError('TOO_MANY_PAGES', 422);
  }

  const chunks: ParsedChunk[] = [];
  let transcribedPages = 0;
  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      let rawText: string;
      try {
        const content = await page.getTextContent();
        rawText = pageText(content.items as Array<Record<string, unknown>>);
      } finally {
        page.cleanup();
      }

      const tablePage = looksLikeTable(rawText);
      const sparsePage = estimateTokens(rawText) < 12;
      let text = rawText;
      let lowConfidence = false;
      let transcribed = false;

      if ((tablePage || sparsePage) && transcribedPages < env.MAX_TRANSCRIPTION_PAGES) {
        transcribedPages += 1;
        try {
          const pageBytes = await splitPdfPage(bytes, pageNumber - 1);
          const result = await transcriber.transcribePage({ pageNumber, pdfPage: pageBytes });
          if (result.trim()) {
            text = result.trim();
            transcribed = true;
          } else {
            lowConfidence = true;
          }
        } catch (error) {
          if (
            error instanceof ProviderRateLimitError ||
            error instanceof ProviderUnavailableError
          ) {
            throw error;
          }
          lowConfidence = true;
        }
      } else if (tablePage || sparsePage) {
        lowConfidence = true;
      }

      if (!text.trim()) continue;
      if (tablePage || (transcribed && text.includes('|'))) {
        chunks.push(tableChunk(text, documentName, pageNumber, lowConfidence));
      } else {
        chunks.push(...textChunks(text, documentName, pageNumber, lowConfidence));
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  if (chunks.length === 0) throw new AppError('NO_EXTRACTABLE_TEXT', 422);
  return { pageCount: pdf.numPages, chunks };
}

export async function parseDocument(
  bytes: Buffer,
  kind: UploadFileKind,
  documentName: string,
  transcriber: PageTranscriber,
): Promise<ParsedDocument> {
  try {
    if (kind === 'pdf') return await parsePdf(bytes, documentName, transcriber);
    if (kind === 'docx') return await parseDocx(bytes, documentName);
    return await parseTxt(bytes, documentName, transcriber);
  } catch (error) {
    if (
      error instanceof AppError ||
      error instanceof ProviderRateLimitError ||
      error instanceof ProviderUnavailableError
    ) {
      throw error;
    }
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new AppError('PASSWORD_PROTECTED_PDF', 422);
    }
    throw new AppError('CORRUPT_FILE', 422);
  }
}
