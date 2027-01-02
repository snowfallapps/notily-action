import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readInputs, run, sendNotification } from '../index.js';

const token = `notily_api_${'A'.repeat(43)}`;
const id = '0123456789abcdef0123456789abcdef';
const env = () => ({ INPUT_TOKEN: token, INPUT_TO: 'My Phone', INPUT_TITLE: 'Build completed' });
const receipt = (statuses) => ({ id, status: statuses.includes('failed') ? 'delivery_errors' : 'accepted', to: statuses.map((status) => ({ status, name: 'private target', content: token })) });
const outputFixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'notily-action-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'github-output');
  writeFileSync(output, '');
  const lines = [];
  return { output, lines, logger: { log: (line) => lines.push(line), error: (line) => lines.push(line) } };
};

async function serverFixture(t, handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const fetchImpl = (url, options) => {
    assert.equal(url, 'https://api.notily.app/api/v1/messages');
    assert.equal(options.redirect, 'error');
    return fetch(`http://127.0.0.1:${server.address().port}/api/v1/messages`, options);
  };
  return { calls, fetchImpl };
}
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('validates and preserves target references, Unicode and message content', () => {
  const inputs = readInputs({ ...env(), INPUT_TO: 'My Phone\r\n topic-name:builds\n\ntopic:1234\n', INPUT_TITLE: '  发布 🚀  ', INPUT_CONTENT: '  multi\nline 中文  ', 'INPUT_IDEMPOTENCY-KEY': 'run-123' });
  assert.deepEqual(inputs, { token, key: 'run-123', body: { to: ['My Phone', 'topic-name:builds', 'topic:1234'], title: '发布 🚀', content: '  multi\nline 中文  ' } });
  assert.deepEqual(readInputs({ ...env(), INPUT_TO: '["Name, with comma", "topic-name:ops"]' }).body.to, ['Name, with comma', 'topic-name:ops']);
  assert.equal(readInputs({ ...env(), INPUT_TITLE: '🚀'.repeat(200) }).body.title.length, 400);
});

test('rejects bad/missing inputs before networking and never reveals the rejected input', async (t) => {
  const fixture = outputFixture(t);
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('should never request'); };
  for (const invalid of [
    { INPUT_TOKEN: '' }, { INPUT_TOKEN: 'private\r\n::error::secret' }, { INPUT_TOKEN: `notily_mcp_${'A'.repeat(43)}` },
    { INPUT_TO: '' }, { INPUT_TO: '["ok",null]' }, { INPUT_TO: '[invalid' }, { INPUT_TO: '[" "]' },
    { INPUT_TITLE: '  ' }, { INPUT_TITLE: '🚀'.repeat(201) }, { INPUT_CONTENT: '文'.repeat(1001) },
    { 'INPUT_IDEMPOTENCY-KEY': 'has space' }, { 'INPUT_IDEMPOTENCY-KEY': 'x'.repeat(129) }, { 'INPUT_IDEMPOTENCY-KEY': 'x\n' },
  ]) assert.equal(await run({ ...env(), ...invalid, GITHUB_OUTPUT: fixture.output }, fetchImpl, fixture.logger), 1);
  assert.equal(calls, 0);
  assert.doesNotMatch(fixture.lines.join('\n'), /private|secret\r|notily_api_/);
  assert.equal(readFileSync(fixture.output, 'utf8'), '');
});

test('actual loopback POST with newline and JSON references, auth and key, returns safe outputs', async (t) => {
  const fixture = outputFixture(t);
  const { fetchImpl, calls } = await serverFixture(t, (_req, res) => json(res, 202, receipt(['accepted', 'delivered'])));
  assert.equal(await run({ ...env(), INPUT_TO: '["My phone", "topic-name:builds"]', INPUT_CONTENT: '::warning::private text\n&$(unsafe)', 'INPUT_IDEMPOTENCY-KEY': 'run-123', GITHUB_OUTPUT: fixture.output, INPUT_SERVER_URL: 'https://untrusted.example' }, fetchImpl, fixture.logger), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/v1/messages');
  assert.equal(calls[0].headers.authorization, `Bearer ${token}`);
  assert.equal(calls[0].headers['idempotency-key'], 'run-123');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body), { to: ['My phone', 'topic-name:builds'], title: 'Build completed', content: '::warning::private text\n&$(unsafe)' });
  assert.equal(readFileSync(fixture.output, 'utf8'), `message-id=${id}\nstatus=accepted\naccepted-count=2\nfailed-count=0\n`);
  assert.doesNotMatch(fixture.lines.join('\n'), /notily_api_|private text|unsafe|private target/);
});

test('partial acceptance HTTP 202 fails the step with accurate receipt counts', async (t) => {
  const fixture = outputFixture(t);
  const { fetchImpl, calls } = await serverFixture(t, (_req, res) => json(res, 202, receipt(['delivered', 'failed'])));
  assert.equal(await run({ ...env(), GITHUB_OUTPUT: fixture.output }, fetchImpl, fixture.logger), 1);
  assert.equal(calls.length, 1);
  assert.equal(readFileSync(fixture.output, 'utf8'), `message-id=${id}\nstatus=delivery_errors\naccepted-count=1\nfailed-count=1\n`);
  assert.match(fixture.lines.join('\n'), /One or more recipients failed/);
});

test('all failed HTTP 502 and 503 are valid failed receipts, never retried', async (t) => {
  for (const status of [502, 503]) {
    const { fetchImpl, calls } = await serverFixture(t, (_req, res) => json(res, status, receipt(['failed', 'failed'])));
    const result = await sendNotification(readInputs(env()), fetchImpl);
    assert.equal(calls.length, 1);
    assert.equal(result.receipt['accepted-count'], 0);
    assert.equal(result.receipt['failed-count'], 2);
    assert.ok(result.error);
  }
});

test('HTTP 400, 401, 403, 404, 409 and 429 fail with safe context, no response data or retry', async (t) => {
  for (const status of [400, 401, 403, 404, 409, 429]) {
    const { fetchImpl, calls } = await serverFixture(t, (_req, res) => json(res, status, { code: status === 409 ? 'ambiguous_recipient' : token, message: `${token}\n::warning::private` }));
    const result = await sendNotification(readInputs(env()), fetchImpl);
    assert.equal(calls.length, 1);
    assert.equal(result.receipt, undefined);
    assert.match(result.error, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(result.error, /notily_api_|private|::warning/);
    if (status === 409) assert.match(result.error, /Endpoint ID/);
  }
});

test('bad or inconsistent receipts fail closed, avoiding output-file injection', async (t) => {
  const bad = [
    { ...receipt(['accepted']), id: `${id}\nstatus=forged` },
    { ...receipt(['accepted']), to: [] }, { ...receipt(['accepted']), status: 'delivery_errors' },
    receipt(['failed']), { ...receipt(['accepted']), to: [{ status: 'unknown' }] },
  ];
  for (const body of bad) {
    const { fetchImpl, calls } = await serverFixture(t, (_req, res) => json(res, 202, body));
    const result = await sendNotification(readInputs(env()), fetchImpl);
    assert.equal(calls.length, 1);
    assert.ok(result.error);
    assert.equal(result.receipt, undefined);
  }
});

test('redirect does not replay request or forward authorization', async (t) => {
  const { fetchImpl, calls } = await serverFixture(t, (_req, res) => {
    res.writeHead(307, { Location: '/other' }); res.end();
  });
  const result = await sendNotification(readInputs(env()), fetchImpl);
  assert.equal(calls.length, 1);
  assert.ok(result.error);
});

test('connection failure/timeout emits no details and does not retry', async () => {
  let calls = 0;
  const result = await sendNotification(readInputs(env()), async (_url, request) => {
    calls++;
    assert.ok(request.signal instanceof AbortSignal);
    throw new Error(`${token} secret invalid`);
  });
  assert.equal(calls, 1);
  assert.match(result.error, /could not be confirmed/);
  assert.doesNotMatch(result.error, /notily_api_|secret invalid/);
});

test('actual entry point exits nonzero with invalid token, never prints supplied secret', () => {
  const child = spawnSync(process.execPath, ['index.js'], { encoding: 'utf8', env: { ...process.env, ...env(), INPUT_TOKEN: 'do-not-print-this-token' } });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /valid Notily API Endpoint token/);
  assert.doesNotMatch(child.stdout + child.stderr, /do-not-print-this-token/);
});
