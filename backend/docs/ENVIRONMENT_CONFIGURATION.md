# Environment Configuration

`backend/.env.example` lists every variable with placeholders. This page explains
the Phase 1/2 document variables, provider setup and startup validation. Never
put real secrets in documentation, examples or commits.

> `OAUTH_STATE_SECRET` in `.env.example` was a filled-in value and has been
> replaced with a placeholder. Rotate the real secret if it was ever shared.

## Phase 1/2 variables

| Variable | Default | Used by | Meaning |
| --- | --- | --- | --- |
| `FEATURE_PROFILES_ENABLED` | `true` | API | Register Phase 1 profile tools. |
| `FEATURE_DOCUMENT_INTELLIGENCE_ENABLED` | `true` | API | Register Phase 2 document tools and media handling. |
| `APP_ENV` / `NODE_ENV` | `development` | API, worker | Set to `production` in production. Then local storage is refused. |
| `STORAGE_PROVIDER` | unset (local in dev) | API, worker | `local`, `s3`, `r2` or `minio`. Required in production. |
| `STORAGE_LOCAL_DIR` | `./data/documents` | local | Private directory. Single instance only. |
| `STORAGE_BUCKET` | — | s3/r2/minio | Bucket name. Required. |
| `STORAGE_REGION` | — | s3/r2/minio | Bucket region. Required. |
| `STORAGE_ENDPOINT` | AWS default | s3/r2/minio | Custom endpoint URL, e.g. `https://<account>.r2.cloudflarestorage.com`. |
| `STORAGE_ACCESS_KEY` | — | s3/r2/minio | Access key id. Required. |
| `STORAGE_SECRET_KEY` | — | s3/r2/minio | Secret access key. Required. |
| `DOCUMENT_MAX_BYTES` | `16777216` | API, worker | Per-file upload ceiling (bytes). |
| `DOCUMENT_TEMP_RETENTION_DAYS` | `7` | API | Default lifetime of temporary uploads. |
| `DOCUMENT_CHUNK_SIZE` | `1200` | API, worker | Target characters per search chunk. |
| `DOCUMENT_CHUNK_OVERLAP` | `200` | API, worker | Overlap between chunks. |
| `DOCUMENT_LIBRARY_POLL_MS` | `5000` | worker | Uploaded-document job loop interval. |
| `DOCUMENT_LIBRARY_CONCURRENCY` | `2` | worker | Parallel extraction jobs (max 5). |
| `DOCUMENT_JOB_TIMEOUT_MS` | `120000` | worker | Hard timeout per extraction job (ms). |
| `OCR_PROVIDER` | `none` | worker | `none` or `tesseract`. Unknown values fail at startup. |
| `OCR_TESSERACT_PATH` | `tesseract` | worker | Tesseract binary path/name. |
| `OCR_PDFTOPPM_PATH` | `pdftoppm` | worker | pdftoppm binary used to rasterise PDF pages. |
| `OCR_LANGUAGE` | `eng` | worker | Tesseract language pack(s). |
| `OCR_MAX_PAGES` | `10` | worker | Maximum PDF pages read by OCR (1–50). |
| `OCR_TIMEOUT_MS` | `60000` | worker | Timeout per OCR command. |
| `MALWARE_SCAN_PROVIDER` | `none` | worker | `none` or `clamav`. Unknown values fail at startup. |
| `MALWARE_SCAN_REQUIRED` | `false` | worker | When true, a skipped or failed scan blocks extraction. |
| `CLAMAV_HOST` | — | worker | clamd host (required for `clamav`). |
| `CLAMAV_PORT` | `3310` | worker | clamd TCP port. |

`OCR_API_KEY` from earlier drafts is not used by the Tesseract adapter and is
not required.

## Storage setup

### Local (development / single instance)

```
APP_ENV=development
STORAGE_PROVIDER=local
STORAGE_LOCAL_DIR=./data/documents
```

Directories are created with mode `0700` and files with mode `0600`. Keys are
validated against path traversal. Local storage cannot mint signed URLs. It is
not shared across instances and does not survive a redeploy without a
persistent disk.

### S3-compatible (production)

```
APP_ENV=production
STORAGE_PROVIDER=s3
STORAGE_BUCKET=eea-documents
STORAGE_REGION=eu-west-1
# Required for Cloudflare R2 / MinIO:
STORAGE_ENDPOINT=https://<endpoint>
STORAGE_ACCESS_KEY=...
STORAGE_SECRET_KEY=...
```

Use a private bucket with public access blocked. Give the key only
`s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on that bucket. The API and
worker must use the same values. The provider signs requests with AWS SigV4,
uses a 30s request timeout, forbids HTTP redirects, and caps presigned GET URLs
at 7 days. A signed URL must only be minted after a server-side ownership check.

## OCR setup

`OCR_PROVIDER=none` (default) keeps the honest `needs_ocr` result for scanned
PDFs and images. No OCR vendor key is required.

`OCR_PROVIDER=tesseract` uses open-source binaries on the worker host:

1. Install `tesseract-ocr` and `poppler-utils` (`pdftoppm`).
2. Set `OCR_PROVIDER=tesseract`. Set paths if the binaries are not on `PATH`.
3. Restart the worker. The startup log shows `library: ocr=tesseract`.

Supported inputs: JPEG, PNG and scanned PDF (rasterised up to `OCR_MAX_PAGES`).
Handwriting accuracy depends on Tesseract and is not guaranteed. This adapter
has unit tests with an injected command runner; it was not run against real
installed binaries in this environment.

## Malware scanning setup

`MALWARE_SCAN_PROVIDER=none` records every version as `skipped` with the reason
"no malware scanner is configured". It is never recorded as `clean`. With
`MALWARE_SCAN_REQUIRED=false` extraction continues and the limitation is
visible in logs and metadata. With `MALWARE_SCAN_REQUIRED=true` files are not
extracted while no scanner is available.

`MALWARE_SCAN_PROVIDER=clamav` scans through clamd's `zINSTREAM` protocol:

1. Run `clamd` on a private host and keep signatures updated (`freshclam`).
2. Set `CLAMAV_HOST` and `CLAMAV_PORT` (default 3310).
3. Set `MALWARE_SCAN_REQUIRED=true` to fail closed.

An infected file is quarantined: it is not parsed, indexed, searched or
returned by AI tools, and the user is told it failed the security check.

## Startup validation

- Unknown `STORAGE_PROVIDER`, `OCR_PROVIDER` or `MALWARE_SCAN_PROVIDER` fails
  startup with a clear message.
- `s3`/`r2`/`minio` without bucket/region/keys fails startup.
- `APP_ENV=production` with missing or `local` storage fails startup.
- Development without `STORAGE_PROVIDER` falls back to local with one warning.
- `s3`/`r2`/`minio` requires a valid `STORAGE_ENDPOINT` URL when set.

## Meta media download

Inbound file handling reuses `META_ACCESS_TOKEN` and `META_API_VERSION` to
resolve and download the WhatsApp media id. Requests are HTTPS-only, forbid
redirects, and time out after 20 seconds. The reported size, `content-length`
and actual byte count are all checked against `DOCUMENT_MAX_BYTES`. Without
`META_ACCESS_TOKEN`, the assistant replies that it cannot download files and
nothing is stored.

## LLM-dependent tools

`ask_document_question` (written answer), `summarize_document`,
`compare_documents` and `update_document` use `LLM_BASE_URL`, `LLM_API_KEY` and
`LLM_MODEL`. Without a key, read tools give retrieved excerpts honestly,
`update_document` refuses, and profile suggestions from documents are skipped.

## Phase 3+ placeholders (not implemented yet)

`RESEARCH_PROVIDER`, `RESEARCH_API_KEY`, `OPPORTUNITY_DISCOVERY_ENABLED` and
`APPLICATION_SUBMISSION_ENABLED` are reserved for later phases.
