import { TextDecoder } from 'node:util';
import path from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import yauzl from 'yauzl';

import { AppError } from '../errors.js';

export type UploadFileKind = 'pdf' | 'docx' | 'txt';

function validUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function hasDocxPackageEntries(bytes: Buffer): Promise<boolean> {
  return new Promise((resolve) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        resolve(false);
        return;
      }
      let hasTypes = false;
      let hasDocument = false;
      zip.on('entry', (entry) => {
        if (entry.fileName === '[Content_Types].xml') hasTypes = true;
        if (entry.fileName === 'word/document.xml') hasDocument = true;
        zip.readEntry();
      });
      zip.on('error', () => resolve(false));
      zip.on('end', () => resolve(hasTypes && hasDocument));
      zip.readEntry();
    });
  });
}

export async function validateUpload(bytes: Buffer, originalName: string): Promise<UploadFileKind> {
  if (bytes.length === 0) throw new AppError('EMPTY_FILE', 400);

  const extension = path.extname(path.basename(originalName)).toLowerCase();
  const detected = await fileTypeFromBuffer(bytes);
  if (detected?.mime === 'application/pdf' && extension === '.pdf') return 'pdf';
  if (
    (detected?.mime === 'application/zip' ||
      detected?.mime ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document') &&
    extension === '.docx' &&
    (await hasDocxPackageEntries(bytes))
  ) {
    return 'docx';
  }
  if (!detected && extension === '.txt' && validUtf8Text(bytes)) return 'txt';
  throw new AppError('UNSUPPORTED_TYPE', 415);
}
