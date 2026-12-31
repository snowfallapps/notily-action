# Notily – Push Notifications

Send GitHub Actions build, deployment and automation notifications to your devices, email, webhooks, and Topics with [Notily](https://notily.app).

## Quick start

1. Sign in to [Notily](https://notily.app) and create an **API Endpoint** under Endpoints. Copy its API token and choose the receiving Endpoint or Topic. Review the [API Endpoint setup guide](https://docs.notily.app/endpoints/api).
2. In your GitHub repository, open **Settings → Secrets and variables → Actions → New repository secret** and save the token as `NOTILY_API_TOKEN`. Never commit it to your workflow.
3. Add a notification step to a trusted workflow:

```yaml
- name: Send Notily notification
  uses: snowfallapps/notily-action@v1
  with:
    token: ${{ secrets.NOTILY_API_TOKEN }}
    to: 'topic-name:builds'
    title: 'Build completed'
    content: 'Your build is ready.'
```

Create the `builds` Topic and subscribe at least one receiving Endpoint first. Specify an Endpoint ID instead if its name is ambiguous.

## Notify on success or failure

Place these steps after your build or deployment in a trusted job. Set `continue-on-error: true` on notification steps if notification errors should not alter the original job result.

```yaml
- name: Notify success
  if: ${{ success() }}
  continue-on-error: true
  uses: snowfallapps/notily-action@v1
  with:
    token: ${{ secrets.NOTILY_API_TOKEN }}
    to: 'topic-name:builds'
    title: 'Build succeeded'
    content: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
    idempotency-key: ${{ github.run_id }}-${{ github.run_attempt }}-success

- name: Notify failure
  if: ${{ failure() }}
  continue-on-error: true
  uses: snowfallapps/notily-action@v1
  with:
    token: ${{ secrets.NOTILY_API_TOKEN }}
    to: 'topic-name:builds'
    title: 'Build failed'
    content: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
    idempotency-key: ${{ github.run_id }}-${{ github.run_attempt }}-failure
```

For multiple targets use one per line, or a JSON array (especially for names containing commas):

```yaml
to: |
  My iPhone
  topic-name:builds
  topic:5c63177b-0009-45b3-8391-2ffd3c522f75
```

Replace all example names and UUIDs with your own. Notily resolves targets and deduplicates recipients on the server. Use only authorized destinations. Secrets are not available to workflows triggered by untrusted forks; do not change workflow trust settings to bypass that protection.

## Inputs and outputs

| Input | Required | Details |
| --- | --- | --- |
| `token` | Yes | API Endpoint token from Notily. Do not use a device or MCP token. |
| `to` | Yes | Endpoint ID/name, `topic-name:NAME` or `topic:UUID`; newline-separated references or a JSON array. |
| `title` | Yes | Nonblank title, at most 200 Unicode characters. |
| `content` | No | Message body, at most 1000 Unicode characters. |
| `idempotency-key` | No | 1–128 visible ASCII characters. Reuse only for the same message within Notily's 24-hour idempotency window. |

When a valid send receipt is returned, the step exposes `message-id`, `status`, `accepted-count`, and `failed-count`. `accepted` means the recipient transport accepted the handoff; it is **not** a promise that a device displayed or read the message. See [Send API](https://docs.notily.app/developer/send-api).

The step fails if Notily rejects the request, any resolved recipient fails, or the result cannot be confirmed. A partial failure can occur even with HTTP 202. On error, inspect the Notily Logs and delivery details before resending; the Action never retries automatically, even on timeout or rate limit. An intentional resend after a confirmed failure requires a new idempotency key. The Action sends text-only messages using the API's server-readable route, not device-to-device end-to-end encryption. Do not send credentials or other sensitive content.

The Action uses the fixed HTTPS Notily Send API and does not follow redirects. The Action itself never logs your token, message text, recipient names or raw API responses. GitHub may display workflow inputs in runner logs, so do not put sensitive information in `title`, `content` or `to`; always supply the token through a GitHub secret. No package install or additional GitHub token permission is required. You can pin `@v1.0.0` or a full release commit SHA for a reproducible version.

## Development

Requires Node.js 24+. There are no runtime dependencies or build artifacts to generate. Run `npm test`. Tests use synthetic tokens and isolated loopback HTTP fixtures; they never send production notifications.

The Action is MIT licensed. The Notily hosted service is separate.
