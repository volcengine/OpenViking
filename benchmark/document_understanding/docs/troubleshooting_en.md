# Troubleshooting & Resume

[简体中文版](troubleshooting.md)

## Endpoint does not support Markdown output

Parse requests use `output_format: raw` with `output_types: [md]`. An endpoint that does not support Markdown returns `unsupported_feature`; a successful response to the default JSON request does not prove the Markdown path works.

On HTTP 400 ask the service operator to inspect the request and the account's enabled output capabilities. The script logs the HTTP status and server error code; on `unsupported_feature` it stops submitting new pages while already-issued tasks may still complete. Other 400 errors need to be triaged against the server-side logs. Do not post-convert another format into Markdown and claim parity with this pipeline; the effect on metrics must be re-validated.

## Interrupted or partially failed runs

Re-run the same command with the original input and output directory. Keep `.tasks/` under the output directory; it records task IDs and file checksums for resume.

| Stage | Behavior |
| --- | --- |
| Submit | 90 s per-request timeout; explicit HTTP 429 rate-limit rejections are retried up to 5 times, honoring integer-second `Retry-After` and exponential backoff; daily-quota rejections are not retried. Timeouts, network errors, and 5xx are not auto-resubmitted because acceptance is ambiguous |
| Poll | 30 s per-request timeout, polls for up to ~900 s per task; 429, 5xx and network errors are retried within the polling window |
| Poll timeout | The task ID is kept; the next run resumes polling the same task instead of creating a replacement |
| Server returns `failed` | By default up to 2 automatic retries, each creating a new task while keeping events for the old one; the page is reported as failed if all retries fail |
| Parsing completes | Task ID and Markdown URL are saved before releasing the parse slot; a dedicated 4-thread download pool fetches the Markdown promptly |
| Download | 30 s per-request timeout, up to 3 attempts on retryable errors; failed downloads leave completed pages intact and resume on next run without re-parsing. On 401/403/404 the link is refreshed through the original task before retrying |
| Download succeeds | Markdown hash is saved; subsequent runs verify the hash and skip the download |
| Auth / output capability failure | After 401/403 or `unsupported_feature`, new submissions stop while issued tasks are allowed to finish locally |

These timeouts are client-side waits; they do not guarantee the remote task stops at the same moment. If a task stays in processing for a long time, keep the ID and contact the service operator.

`.events.jsonl` in the output directory appends submission-start, task ID, poll start, success result hash, terminal failure, and client error events. Resubmitted failed tasks keep their old records. The log does not contain API keys or raw input URLs; it does not record server-internal stage timings and is not a full per-poll network trace.

## Cannot resume after manifest updates

The script hashes source URLs. Even if the original image is unchanged, updating pre-signed parameters counts as an input change. Use a new output directory and keep the old directory for traceability; do not delete state and mix results across runs.

## Scoring reports missing files

OmniDocBench requires 1,651 Markdown files; each PureDocBench track requires 1,475; filenames must match the official inputs. Finish parsing, verify filenames and track assignment, then score. Do not remove failed pages from the ground truth to raise the complete-set score.

## Image or evaluator download failures

Verify local network access to GitHub, ghcr.io and the data sources, and that Docker is running. You can pre-pull the image:

```bash
docker pull ghcr.io/zeng-weijun/omnidocbench-eval@sha256:6116ad72172e763b5c43e963d5efebf2093f2362b975f58156ce4f6c9142e617
```

Caches live under `.cache/`. If a version or SHA checksum fails, verify the cache provenance; do not disable checksums to continue scoring.

## HTTP 429 / QuotaExceeded

A 429 means the request is rate- or quota-limited; the code alone does not distinguish between request-rate and account-quota limits. Submit retries a 429 a bounded number of times and stops when the server explicitly flags the daily quota; `--submit-interval 1` spaces submissions at least one second apart, shared across threads with backoff. Under persistent throttling, check your quota, raise the interval, or lower concurrency. Poll-stage 429s are retried within the wait window.

Failed retries are configured by `--failed-retries N` (default `2`, set to `0` to disable). A page may create up to 3 accepted tasks (initial + retries); retries incur additional calls and are logged in `.events.jsonl`. Poll timeouts preserve the original task ID and do not trigger retries.

`--concurrency` only bounds parse tasks; downloads run in a separate pool and do not occupy parse slots. The command waits for all downloads and exits non-zero if any page failed; score only after all results are present. Treat `.tasks/` as local run data — do not commit it to public repositories. Event `parse_completed` means the parse was observed to finish; `completed` means the Markdown was written to disk; download duration is recorded separately in `download_elapsed_seconds`.
