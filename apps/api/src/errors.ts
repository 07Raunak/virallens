export const errorMessages: Record<string, string> = {
  EMPTY_FILE: 'The uploaded file is empty.',
  FILE_TOO_LARGE: 'The file exceeds the upload size limit.',
  STORAGE_QUOTA_EXCEEDED: 'This upload would exceed your storage quota. Delete a document first.',
  TOO_MANY_PAGES: 'The document exceeds the page limit.',
  UNSUPPORTED_TYPE: 'Upload a PDF, DOCX, or UTF-8 TXT file.',
  CORRUPT_FILE: 'The document could not be read. Try exporting it again.',
  INGESTION_FAILED: 'Document processing failed. Try uploading it again.',
  PASSWORD_PROTECTED_PDF: 'Remove the PDF password and upload it again.',
  NO_EXTRACTABLE_TEXT: 'No readable text was found in this document.',
  PARSE_TIMEOUT: 'Document processing took too long. Try a smaller file.',
  PROVIDER_RATE_LIMITED: 'The AI provider is rate limited. Processing will retry shortly.',
  PROVIDER_UNAVAILABLE: 'The AI provider is unavailable. Processing will retry shortly.',
  PROVIDER_CONFIGURATION_ERROR:
    'The AI provider rejected its configuration. Check GEMINI_API_KEY and the model IDs.',
  EMBEDDING_DIMENSION_MISMATCH: 'The embedding provider returned an unsupported vector size.',
  WORKER_INTERRUPTED: 'Processing was interrupted and has been queued again.',
  WORKER_RETRIES_EXHAUSTED: 'Processing could not be completed after several attempts.',
  DUPLICATE_DOCUMENT: 'This exact file has already been uploaded.',
  DOCUMENT_NOT_FOUND: 'Document not found.',
  CONVERSATION_NOT_FOUND: 'Conversation not found.',
  INVALID_CHAT_RESPONSE: "I couldn't find this in your documents.",
  INVALID_FILE_NAME: 'The file name is invalid.',
};

export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message = errorMessages[code] ?? 'The request could not be completed.',
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function friendlyMessage(code: string | null | undefined): string | null {
  return code ? (errorMessages[code] ?? 'Document processing failed.') : null;
}
