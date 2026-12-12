import { ApiClient, delay, startApi } from './lib/harness.mjs';

const abstention = "I couldn't find this in your documents.";
const results = [];
const api = await startApi();
const client = new ApiClient(api.baseUrl);

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

try {
  const email = `smoke-${Date.now()}@example.test`;
  await client.signUp(email, 'smoke-password-123456');
  check('signup', true, email);

  const upload = await client.uploadFixture('expense-table.pdf');
  check('upload accepted', upload.status === 'queued', `document ${upload.document_id}`);

  const document = await client.waitForReady(upload.document_id);
  check(
    'table PDF ready',
    document.status === 'ready' && document.current_version_number === 1,
    `version ${document.current_version_number}, pages ${document.page_count}`,
  );

  const conversationId = await client.createConversation();
  const answerable = await client.ask(
    conversationId,
    'What is the daily meal limit, and who approves meal expenses?',
  );
  const answer = answerable.message;
  check('answerable question is answered', answerable.abstained === false);
  check(
    'answer contains the table value and approver',
    /45/.test(answer.content) && /manager/i.test(answer.content),
    answer.content,
  );
  check(
    'citation is verified and sourced from the table PDF',
    answer.citations.length > 0 &&
      answer.citations.every(
        (citation) =>
          citation.document_name === 'expense-table.pdf' &&
          citation.version_number === 1 &&
          typeof citation.quote === 'string' &&
          citation.quote.length > 0,
      ),
    `${answer.citations.length} citation(s)`,
  );

  await delay(1500);
  const unanswerable = await client.ask(conversationId, "What is the CEO's home address?");
  check(
    'unanswerable question abstains',
    unanswerable.abstained === true && unanswerable.message.content === abstention,
    unanswerable.message.content,
  );
  check('abstention has no citations', unanswerable.message.citations.length === 0);
} catch (error) {
  check('smoke run completed', false, error instanceof Error ? error.message : String(error));
  const logs = api.logs();
  if (logs) console.error(`\n--- API output (tail) ---\n${logs.slice(-6000)}`);
} finally {
  try {
    await client.deleteAccount();
  } catch {
    // Cleanup is best effort.
  }
  await api.stop();
}

const failed = results.filter((result) => !result.ok);
console.log(`\nSmoke summary: ${results.length - failed.length}/${results.length} checks passed.`);
process.exitCode = failed.length === 0 ? 0 : 1;
