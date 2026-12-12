import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('plain-text rendering', () => {
  it('renders message text and citation quotes as React text, never raw HTML', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), '../web/app/chat/chat-client.tsx'),
      'utf8',
    );

    expect(source).not.toContain('dangerouslySetInnerHTML');
    expect(source).not.toContain('innerHTML');
    // Answers and quotes are interpolated as JSX text nodes, so React escapes markup.
    expect(source).toContain('{message.content}');
    expect(source).toContain('{selectedCitation.quote}');
  });
});
