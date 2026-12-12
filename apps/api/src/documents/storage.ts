import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { env } from '../env.js';

const storageRoot = path.resolve(process.cwd(), env.STORAGE_DIR);

export async function storeUpload(
  userId: string,
  extension: string,
  bytes: Buffer,
): Promise<string> {
  const relativePath = path.join('users', userId, `${randomUUID()}${extension}`);
  const absolutePath = path.resolve(storageRoot, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, bytes, { flag: 'wx', mode: 0o600 });
  return relativePath;
}

export async function readStoredUpload(relativePath: string): Promise<Buffer> {
  const absolutePath = path.resolve(storageRoot, relativePath);
  if (!absolutePath.startsWith(`${storageRoot}${path.sep}`)) {
    throw new Error('Stored upload path escaped its root');
  }
  return readFile(absolutePath);
}

export async function deleteStoredUpload(relativePath: string | null | undefined): Promise<void> {
  if (!relativePath) return;
  const absolutePath = path.resolve(storageRoot, relativePath);
  if (absolutePath.startsWith(`${storageRoot}${path.sep}`)) {
    await rm(absolutePath, { force: true });
  }
}
