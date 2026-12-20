# Docker Deployment on Render (OCR + Poppler)

This guide explains how to deploy the API and worker services on Render using
the Dockerfiles in this directory, so that Tesseract (OCR) and Poppler (PDF
rasterisation) are available at runtime.

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile.api` | Builds and runs the API service. |
| `Dockerfile.worker` | Builds and runs the background worker. |
| `.dockerignore` | Excludes dev files, secrets and build artefacts from the image. |

## Build context

Both Dockerfiles must be built with the **backend directory** as the build
context (the directory that contains `pnpm-workspace.yaml`, `package.json`,
`apps/` and `packages/`).

```bash
# From the backend/ directory:
docker build -f Dockerfile.api -t eea-api .
docker build -f Dockerfile.worker -t eea-worker .
```

## What the images contain

- Node.js 22 (Debian slim, for package compatibility).
- pnpm 11.21.0 (pinned via `corepack`).
- `tesseract-ocr` + `tesseract-ocr-eng` (English language data).
- `poppler-utils` (provides `pdftoppm`).
- All workspace dependencies installed from `pnpm-lock.yaml`.
- All shared packages and the API/worker compiled to `dist/`.

## OCR dependencies

The OCR adapter (`TesseractOcrProvider`) shells out to two binaries:

- `tesseract` — OCR engine.
- `pdftoppm` — rasterises PDF pages to PNG for OCR.

Both are installed by the Dockerfiles on the Debian base image. The English
language pack (`tesseract-ocr-eng`) is also installed.

## Render configuration (manual steps)

### API service

1. Open the Render dashboard → the API service.
2. Change **Runtime** from "Node" to "Docker".
3. Set **Dockerfile path** to `Dockerfile.api`.
4. Set **Docker build context** to `backend` (the directory containing the
   Dockerfile and `pnpm-workspace.yaml`).
5. Keep the **Start command** empty (the Dockerfile's `CMD` is used).
6. Keep all existing environment variables. OCR variables are **not** needed
   on the API (OCR runs on the worker).

### Worker service

1. Open the Render dashboard → the worker service.
2. Change **Runtime** from "Node" to "Docker".
3. Set **Dockerfile path** to `Dockerfile.worker`.
4. Set **Docker build context** to `backend`.
5. Keep the **Start command** empty.
6. Add the OCR environment variables (see below).

### OCR environment variables (worker only)

Set these in the Render worker service environment:

| Variable | Value | Required |
| --- | --- | --- |
| `OCR_PROVIDER` | `tesseract` | Yes (to enable OCR) |
| `OCR_TESSERACT_PATH` | `tesseract` | No (default) |
| `OCR_PDFTOPPM_PATH` | `pdftoppm` | No (default) |
| `OCR_LANGUAGE` | `eng` | No (default) |
| `OCR_MAX_PAGES` | `10` | No (default) |
| `OCR_TIMEOUT_MS` | `60000` | No (default) |

The worker startup log should show: `library: ocr=tesseract`.

### Malware scanning (unchanged)

Leave `MALWARE_SCAN_PROVIDER=none` and `MALWARE_SCAN_REQUIRED=false`. ClamAV
is postponed; do not change these values.

## Verifying the build locally

```bash
cd backend
docker build -f Dockerfile.api -t eea-api .
docker build -f Dockerfile.worker -t eea-worker .

# Verify binaries inside the image:
docker run --rm eea-worker tesseract --version
docker run --rm eea-worker pdftoppm -v
```

## Pipeline behaviour once OCR is enabled

No code changes are required in the extraction pipeline. When
`OCR_PROVIDER=tesseract`:

- Scanned PDFs (no text layer) are rasterised with `pdftoppm` and OCR'd.
- JPEG and PNG images are OCR'd directly.
- Text-based PDFs continue to use the existing `pdf-basic` extractor.
- Failures are reported as `OCR failed: ...` and the file is retained.
- Page limit (`OCR_MAX_PAGES`) and per-command timeout (`OCR_TIMEOUT_MS`)
  remain enforced.

## Unresolved blockers

- Docker is not installed on the local development machine, so the Docker
  images were not built locally. The Dockerfiles follow standard patterns and
  should build on Render. Verify after switching the Render runtime.
- `tesseract` and `poppler-utils` are not installed locally (the local
  Windows machine has Tesseract in `C:\Program Files\Tesseract-OCR` but
  `pdftoppm` was not found). Local OCR testing against real binaries was not
  performed; the OCR adapter has unit tests with an injected command runner
  (36 tests pass).
- The API's `env.ocr` configuration is defined but unused by the API; OCR
  runs on the worker only. No change is needed.
