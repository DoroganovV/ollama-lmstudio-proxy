# Ollama -> LM Studio Proxy

Proxy service that accepts Ollama-compatible API requests on port `11434` and forwards them to LM Studio.

## Supported Ollama endpoints

- `GET /api/version`
- `GET /api/tags`
- `GET /api/ps`
- `POST /api/show`
- `POST /api/generate` (supports `images`, see below)
- `POST /api/chat` (supports `images` on messages, see below)
- `POST /api/embed`
- `POST /api/create` (emulated: LM Studio does not support building models from a Modelfile; always reports success)
- `POST /api/copy` (emulated: verifies the source model exists in LM Studio, then reports success)
- `POST /api/pull` (emulated: LM Studio manages its own model downloads; always reports success)
- `POST /api/push` (emulated: LM Studio has no push/registry API; always reports success)
- `DELETE /api/delete` (emulated: verifies the model exists in LM Studio, then reports success; does not actually delete anything in LM Studio)

## Other endpoints

- `GET /` - health check (used by the Compose healthcheck); returns `status: ok` and the configured `lm_studio_base_url`.
- `GET /v1/models` - OpenAI-compatible model list.
- `POST /v1/chat/completions` - OpenAI-compatible chat; the request is passed to LM Studio as is (streaming supported).

## Images

Ollama clients send images as a base64 `images` array (on the request for `/api/generate`, on each
message for `/api/chat`). The proxy converts them into OpenAI `image_url` content parts with
`data:` URLs (MIME type detected from the payload), so vision models loaded in LM Studio receive them.
The model itself must support images.

Request bodies are limited to 10 MB, which bounds the total size of images in one request.

## Environment variables

- `PORT` (default: `11434`)
- `LM_STUDIO_BASE_URL` (default: `http://localhost:11435`; LM Studio's own default port is `1234`, so this usually needs to be set)
- `LM_STUDIO_CHAT_PATHS` (default: `/v1/chat/completions,/api/v0/chat/completions`)
- `LM_STUDIO_MODELS_PATHS` (default: `/v1/models,/api/v0/models`)
- `LM_STUDIO_EMBEDDINGS_PATHS` (default: `/v1/embeddings`)
- `LM_STUDIO_API_KEY` (optional; if set, sent as `Authorization: Bearer <key>` on every LM Studio request)

## Files

- `ollama-lmstudio-proxy/` - Express server source (`package.json`, `tsconfig.json`, `server.ts`).
- `docker-compose.yml` - standalone Compose file for running this service on its own.

## Run locally

```bash
cd ollama-lmstudio-proxy
npm install
npm run start
```

## Running (docker-compose)

The Compose file attaches the service to an external Docker network named `shared_network`.
Create it once (or remove the `networks` block from `docker-compose.yml`):

```bash
docker network create shared_network
```

Then start the service:

```bash
docker compose up -d
```

Already wired up in [`docker-compose.yml`](docker-compose.yml) as the `ollama-lmstudio-proxy`
service, listening on port `11434` and pointing at LM Studio on `http://host.docker.internal:1234`.
