import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sendURL = 'https://api.notily.app/api/v1/messages';
const tokenPattern = /^notily_api_[A-Za-z0-9_-]{43}$/;
const messageIDPattern = /^[a-f0-9]{32}$/;

function parseTargets(raw = '') {
  let targets;
  if (raw.trim().startsWith('[')) {
    try {
      targets = JSON.parse(raw);
    } catch {
      throw new Error('The to input must be a valid JSON array or one target per line.');
    }
  } else {
    targets = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
  }
  if (!Array.isArray(targets) || !targets.length || targets.some((target) => typeof target !== 'string' || !target.trim())) {
    throw new Error('Provide at least one nonempty Endpoint or Topic reference in to.');
  }
  return targets.map((target) => target.trim());
}

export function readInputs(env) {
  const token = (env.INPUT_TOKEN ?? '').trim();
  if (!tokenPattern.test(token)) {
    throw new Error('Provide a valid Notily API Endpoint token using a GitHub Actions secret.');
  }
  const to = parseTargets(env.INPUT_TO);
  const title = (env.INPUT_TITLE ?? '').trim();
  if (!title || [...title].length > 200) {
    throw new Error('Title is required and must contain at most 200 Unicode characters.');
  }
  const content = env.INPUT_CONTENT ?? '';
  if ([...content].length > 1000) {
    throw new Error('Content must contain at most 1000 Unicode characters.');
  }
  const key = env['INPUT_IDEMPOTENCY-KEY'] ?? '';
  if (key && !/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw new Error('Idempotency key must contain 1 to 128 visible ASCII characters.');
  }
  return { token, key, body: { to, title, ...(content ? { content } : {}) } };
}

// Retain only the documented receipt fields; never write server text or recipient
// names, request data, secrets, or arbitrary response fields to logs/outputs.
function readReceipt(body, status) {
  if (!body || typeof body.id !== 'string' || !messageIDPattern.test(body.id) ||
      !Array.isArray(body.to) || !body.to.length ||
      !body.to.every((recipient) => recipient && ['accepted', 'delivered', 'failed'].includes(recipient.status))) return null;
  const accepted = body.to.filter((recipient) => recipient.status !== 'failed').length;
  const failed = body.to.length - accepted;
  const expectedStatus = failed ? 'delivery_errors' : 'accepted';
  if (body.status !== expectedStatus ||
      (status === 202 ? accepted === 0 : ![502, 503].includes(status) || accepted > 0)) return null;
  return { 'message-id': body.id, status: expectedStatus, 'accepted-count': accepted, 'failed-count': failed };
}

const safeHTTPError = (status, code) => {
  if (status === 401) return 'Notily rejected the API token (HTTP 401). Check or replace your API Endpoint token.';
  if (status === 403) return 'Notily denied the send (HTTP 403). Check Endpoint availability, permissions and plan limits.';
  if (status === 404) return 'Notily could not find the recipient (HTTP 404). Check the Endpoint or Topic reference.';
  if (status === 409 && code === 'ambiguous_recipient') return 'Multiple Endpoints match the name (HTTP 409). Use an Endpoint ID.';
  if (status === 409) return 'Notily reported a send conflict (HTTP 409). Check the recipient or idempotency key; inspect Logs before resending.';
  if (status === 429) return 'Notily rate limit reached (HTTP 429). Check usage and inspect Logs before resending.';
  if (status === 400) return 'Notily rejected the message (HTTP 400). Check the input and recipients.';
  return `Notily send could not be confirmed (HTTP ${status}). Inspect Logs before resending.`;
};

// fetchImpl is an internal test injection point, never a user input or runtime URL override.
export async function sendNotification({ token, key, body }, fetchImpl = globalThis.fetch) {
  let response;
  let result;
  try {
    response = await fetchImpl(sendURL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    result = await response.json();
  } catch {
    return { error: 'Notily send could not be confirmed. Inspect Logs before resending; no automatic retry was attempted.' };
  }
  const receipt = readReceipt(result, response.status);
  if (receipt) {
    return receipt['failed-count'] === 0
      ? { receipt }
      : { receipt, error: 'One or more recipients failed. Inspect the Notily delivery details; no automatic retry was attempted.' };
  }
  return { error: safeHTTPError(response.status, result?.code) };
}

export async function run(env = process.env, fetchImpl = globalThis.fetch, logger = console) {
  let inputs;
  try {
    inputs = readInputs(env);
  } catch (error) {
    // readInputs throws only fixed, contextual validation messages.
    logger.error(`::error::${error.message}`);
    return 1;
  }
  const { receipt, error } = await sendNotification(inputs, fetchImpl);
  if (receipt) {
    try {
      if (!env.GITHUB_OUTPUT) throw new Error('Missing output file');
      appendFileSync(env.GITHUB_OUTPUT, Object.entries(receipt).map(([key, value]) => `${key}=${value}\n`).join(''), 'utf8');
    } catch {
      logger.error('::error::Notily returned a send receipt, but the GitHub Actions output file could not be written. Inspect Notily Logs before resending.');
      return 1;
    }
    logger.log(`Notily accepted ${receipt['accepted-count']} recipient(s); ${receipt['failed-count']} failed.`);
  }
  if (error) {
    logger.error(`::error::${error}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await run();
  } catch {
    console.error('::error::Unexpected Notily Action failure. Inspect Notily Logs before resending.');
    process.exitCode = 1;
  }
}
