import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmailDecisions, decisionEmail, relevantExamples } from '../backend/wheel-gmail-decisions.mjs';

test('rated email retrieval keeps 50 fixed examples and selects up to 50 more by similarity', () => {
  const examples = Array.from({ length: 120 }, (_, id) => ({ id, embedding: [id / 120, 0] }));
  const selected = relevantExamples([1, 0], examples).map(example => example.id);
  assert.deepEqual(selected.slice(0, 50), examples.slice(0, 50).map(example => example.id));
  assert.deepEqual(selected.slice(50), examples.slice(70).reverse().map(example => example.id));
});

test('message text excludes attachments and removes common sensitive patterns', () => {
  const encode = value => Buffer.from(value).toString('base64url');
  const email = decisionEmail({ payload: {
    headers: [{ name: 'Subject', value: 'A game announcement' }],
    parts: [
      { mimeType: 'text/plain', body: { data: encode('Trailer tomorrow\nPassword:\nsecret123\nhttps://example.test/token') } },
      { mimeType: 'text/plain', filename: 'private.txt', body: { data: encode('private attachment') } }
    ]
  } });
  assert.equal(email.subject, 'A game announcement');
  assert.match(email.body, /Trailer tomorrow/);
  assert.doesNotMatch(email.body, /secret123|example\.test|private attachment/);
});

test('decisions isolate timer keys and examples and use no verdict after a failed request', async () => {
  const calls = [];
  let fail = true;
  const service = createGmailDecisions(async (url, request) => {
    const body = JSON.parse(request.body);
    calls.push({ url, headers: request.headers, body });
    if (url.endsWith('/embeddings')) return Response.json({ data: [{ embedding: Array(1536).fill(0.01) }] });
    if (fail) return new Response(null, { status: 502 });
    return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"interesting":true}' }] }] });
  });
  const email = { from: 'News', subject: 'A trailer', body: 'Coming tomorrow' };
  const check = {
    scope: ['user', 'mailbox', 'timer-a', 'label'], id: 'candidate', key: 'mock-key-a',
    settings: { model: 'gpt-4.1-mini', prompt: 'Does this announce a release?' },
    read: async () => email,
    examples: [
      { message_id: 'candidate', revision: '1', email, interesting: false },
      { message_id: 'historical', revision: '2', email: { ...email, subject: 'A game release' }, interesting: true }
    ]
  };
  await assert.rejects(service.check(check), /OpenAI request failed/);
  fail = false;
  assert.equal(await service.check(check), true);
  assert.equal(await service.check(check), true);
  assert.equal(calls.length, 4);
  const input = JSON.parse(calls.at(-1).body.input);
  assert.equal(input.candidate.subject, 'A trailer');
  assert.deepEqual(input.examples.map(({ subject, interesting }) => ({ subject, interesting })),
    [{ subject: 'A game release', interesting: true }]);
  assert.equal(calls[2].body.input.includes('interesting'), false);
  assert.equal(await service.check({ ...check, scope: ['user', 'mailbox', 'timer-b', 'label'], key: 'mock-key-b' }), true);
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer mock-key-b');
});
