import express, { type Request, type Response as ExpressResponse } from 'express';

type JsonRecord = Record<string, unknown>;

type LmModel = {
  id: string;
  object?: string;
  owned_by?: string;
};

const app = express();
app.use(express.json({ limit: '10mb' }));

app.use((req, res, next) => {
  const startedAt = Date.now();

  console.log(`[req] ${req.method} ${req.originalUrl}`);

  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    const logLine = `[res] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs}ms)`;

    if (res.statusCode >= 400) {
      console.error(logLine);
    } else {
      console.log(logLine);
    }
  });

  next();
});

const PORT = Number(process.env.PORT ?? 11434);
const LM_STUDIO_BASE_URL = (process.env.LM_STUDIO_BASE_URL ?? 'http://localhost:11435').replace(/\/$/, '');
const CHAT_PATHS = (process.env.LM_STUDIO_CHAT_PATHS ?? '/v1/chat/completions,/api/v0/chat/completions')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const MODELS_PATHS = (process.env.LM_STUDIO_MODELS_PATHS ?? '/v1/models,/api/v0/models')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const EMBEDDINGS_PATHS = (process.env.LM_STUDIO_EMBEDDINGS_PATHS ?? '/v1/embeddings')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const LM_STUDIO_API_KEY = process.env.LM_STUDIO_API_KEY?.trim() || undefined;

async function lmFetch(paths: string[], init: RequestInit): Promise<globalThis.Response> {
  const errors: string[] = [];
  const headers = new Headers(init.headers);

  if (LM_STUDIO_API_KEY) {
    headers.set('Authorization', `Bearer ${LM_STUDIO_API_KEY}`);
  }

  const initWithAuth: RequestInit = { ...init, headers };

  for (const path of paths) {
    const url = `${LM_STUDIO_BASE_URL}${path}`;

    try {
      const response = await fetch(url, initWithAuth);
      if (response.ok) {
        console.log(`[lm] ${init.method ?? 'GET'} ${url} -> ${response.status}`);
        return response;
      }

      const bodyText = await response.text();
      const errorLine = `${path} -> HTTP ${response.status}: ${bodyText.slice(0, 400)}`;
      console.error(`[lm] ${init.method ?? 'GET'} ${url} -> ${response.status}: ${bodyText.slice(0, 400)}`);
      errors.push(errorLine);
    } catch (error) {
      if (init.signal?.aborted) {
        throw new Error('client disconnected');
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[lm] ${init.method ?? 'GET'} ${url} -> error: ${message}`);
      errors.push(`${path} -> ${message}`);
    }
  }

  throw new Error(`LM Studio request failed. Tried paths: ${errors.join(' | ')}`);
}

type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type ChatMessage = { role: string; content: string | ContentPart[] };

function guessImageMime(base64: string): string {
  if (base64.startsWith('iVBOR')) return 'image/png';
  if (base64.startsWith('R0lG')) return 'image/gif';
  if (base64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

// Ollama sends images as a separate base64 array; OpenAI/LM Studio wants content parts with data URLs
function toOpenAiContent(text: string, images: unknown): string | ContentPart[] {
  const list = Array.isArray(images)
    ? images.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];

  if (list.length === 0) {
    return text;
  }

  const parts: ContentPart[] = [];
  if (text.length > 0) {
    parts.push({ type: 'text', text });
  }
  for (const image of list) {
    const url = image.startsWith('data:') ? image : `data:${guessImageMime(image)};base64,${image}`;
    parts.push({ type: 'image_url', image_url: { url } });
  }
  return parts;
}

function toMessageArray(prompt: unknown, system: unknown, images?: unknown): ChatMessage[] {
  const messages: ChatMessage[] = [];

  if (typeof system === 'string' && system.trim().length > 0) {
    messages.push({ role: 'system', content: system });
  }

  if (typeof prompt === 'string' || Array.isArray(images)) {
    messages.push({ role: 'user', content: toOpenAiContent(typeof prompt === 'string' ? prompt : '', images) });
  }

  return messages;
}

function toChatMessage(item: unknown): ChatMessage | null {
  if (!item || typeof item !== 'object') {
    return null;
  }

  const record = item as JsonRecord;
  const role = record.role;
  if (typeof role !== 'string') {
    return null;
  }

  // already OpenAI-style content parts: pass through
  if (Array.isArray(record.content)) {
    return { role, content: record.content as ContentPart[] };
  }

  const text = typeof record.content === 'string' ? record.content : '';
  if (text.length === 0 && !Array.isArray(record.images)) {
    return null;
  }

  return { role, content: toOpenAiContent(text, record.images) };
}

// aborts the upstream LM Studio request when the client disconnects before we finish
function abortOnClientClose(res: ExpressResponse): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      console.warn('[req] client closed connection, aborting LM Studio request');
      controller.abort();
    }
  });
  return controller.signal;
}

async function getModels(): Promise<LmModel[]> {
  const response = await lmFetch(MODELS_PATHS, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    }
  });

  const json = (await response.json()) as JsonRecord;
  const data = Array.isArray(json.data) ? (json.data as unknown[]) : [];
  const models: LmModel[] = [];

  for (const item of data) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const record = item as JsonRecord;
    const id = record.id;
    if (typeof id !== 'string') {
      continue;
    }

    models.push({
      id,
      object: typeof record.object === 'string' ? record.object : undefined,
      owned_by: typeof record.owned_by === 'string' ? record.owned_by : undefined
    });
  }

  return models;
}

function extractAssistantText(payload: JsonRecord): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as JsonRecord | undefined;
  if (!first || typeof first !== 'object') {
    return '';
  }

  const message = first.message as JsonRecord | undefined;
  if (message && typeof message.content === 'string') {
    return message.content;
  }

  if (typeof first.text === 'string') {
    return first.text;
  }

  return '';
}

function extractFinishReason(payload: JsonRecord): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as JsonRecord | undefined;
  if (!first || typeof first !== 'object') {
    return 'stop';
  }

  const reason = first.finish_reason;
  return typeof reason === 'string' && reason.length > 0 ? reason : 'stop';
}

async function streamSseAsJson(response: globalThis.Response, onChunk: (payload: JsonRecord) => void): Promise<void> {
  if (!response.body) {
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });

    while (true) {
      const lineEnd = buffer.indexOf('\n');
      if (lineEnd === -1) {
        break;
      }

      const rawLine = buffer.slice(0, lineEnd).trim();
      buffer = buffer.slice(lineEnd + 1);

      if (!rawLine.startsWith('data:')) {
        continue;
      }

      const data = rawLine.slice(5).trim();
      if (data === '[DONE]') {
        return;
      }

      try {
        const parsed = JSON.parse(data) as JsonRecord;
        onChunk(parsed);
      } catch {
        continue;
      }
    }
  }
}

function buildModelDetails() {
  return {
    format: 'unknown',
    family: 'unknown',
    families: [] as string[],
    parameter_size: 'unknown',
    quantization_level: 'unknown'
  };
}

// wraps a route handler so any thrown/rejected error becomes a 502 JSON response
function asyncHandler(handler: (req: Request, res: ExpressResponse) => Promise<void>) {
  return async (req: Request, res: ExpressResponse) => {
    try {
      await handler(req, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[err] ${req.method} ${req.originalUrl} -> ${message}`);
      if (res.headersSent) {
        // mid-stream failure: we can only close the connection
        res.end();
        return;
      }
      res.status(502).json({ error: message });
    }
  };
}

// looks up a model by id, writing a 404 response and returning undefined if it's missing
async function requireModel(res: ExpressResponse, id: string, allowPrefix = false): Promise<LmModel | undefined> {
  const models = await getModels();
  const found = allowPrefix
    ? models.find((model) => model.id === id) ?? models.find((model) => model.id.startsWith(id))
    : models.find((model) => model.id === id);

  if (!found) {
    res.status(404).json({ error: `model not found: ${id}` });
    return undefined;
  }

  return found;
}

function extractDeltaContent(chunk: JsonRecord): string {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const first = choices[0] as JsonRecord | undefined;
  const delta = first?.delta as JsonRecord | undefined;
  return typeof delta?.content === 'string' ? delta.content : '';
}

// converts an LM Studio SSE chat stream into Ollama-style ndjson lines
async function proxyChatToNdjson(
  res: ExpressResponse,
  lmResponse: globalThis.Response,
  buildChunk: (piece: string) => JsonRecord,
  buildFinal: () => JsonRecord
): Promise<void> {
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Transfer-Encoding', 'chunked');

  await streamSseAsJson(lmResponse, (chunk) => {
    const piece = extractDeltaContent(chunk);
    if (piece.length > 0) {
      res.write(`${JSON.stringify(buildChunk(piece))}\n`);
    }
  });

  res.write(`${JSON.stringify(buildFinal())}\n`);
  res.end();
}

// emits Ollama's fake progress ndjson stream (or a single success response) used by create/pull/push
function respondStatusStream(res: ExpressResponse, stream: boolean, statuses: string[]): void {
  if (stream) {
    res.setHeader('Content-Type', 'application/x-ndjson');
    for (const status of statuses) {
      res.write(`${JSON.stringify({ status })}\n`);
    }
    res.end();
    return;
  }

  res.json({ status: 'success' });
}

app.get('/', (_req, res) => {
  res.json({
    service: 'ollama-lmstudio-proxy',
    status: 'ok',
    lm_studio_base_url: LM_STUDIO_BASE_URL
  });
});

app.get('/api/version', (_req, res) => {
  res.json({ version: '0.1.0' });
});

app.get('/api/tags', asyncHandler(async (_req, res) => {
  const models = await getModels();
  const modifiedAt = new Date().toISOString();

  res.json({
    models: models.map((model) => ({
      name: model.id,
      model: model.id,
      modified_at: modifiedAt,
      size: 0,
      digest: '',
      details: buildModelDetails()
    }))
  });
}));

app.get('/api/ps', asyncHandler(async (_req, res) => {
  const models = await getModels();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();

  res.json({
    models: models.map((model) => ({
      name: model.id,
      model: model.id,
      size: 0,
      digest: '',
      details: buildModelDetails(),
      expires_at: expiresAt,
      size_vram: 0
    }))
  });
}));

app.get('/v1/models', asyncHandler(async (_req, res) => {
  const models = await getModels();

  res.json({
    object: 'list',
    data: models.map((model) => ({
      id: model.id,
      object: model.object ?? 'model',
      owned_by: model.owned_by ?? 'lm_studio'
    }))
  });
}));

app.post('/v1/chat/completions', asyncHandler(async (req, res) => {
  const stream = req.body?.stream === true;

  const lmResponse = await lmFetch(CHAT_PATHS, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    },
    body: JSON.stringify(req.body ?? {})
  });

  res.status(lmResponse.status);
  const contentType = lmResponse.headers.get('content-type');
  if (contentType) {
    res.setHeader('Content-Type', contentType);
  }

  if (stream) {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
  }

  if (!lmResponse.body) {
    res.end();
    return;
  }

  const reader = lmResponse.body.getReader();

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    res.write(Buffer.from(value));
  }

  res.end();
}));

app.post('/api/show', asyncHandler(async (req, res) => {
  const requestedModel = typeof req.body?.model === 'string' ? req.body.model : '';
  const selected = await requireModel(res, requestedModel, true);
  if (!selected) {
    return;
  }

  res.json({
    license: '',
    modelfile: `FROM ${selected.id}`,
    parameters: '',
    template: '',
    details: {
      parent_model: '',
      ...buildModelDetails()
    },
    model_info: {},
    capabilities: ['completion', 'chat']
  });
}));

app.post('/api/generate', asyncHandler(async (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
  const stream = req.body?.stream !== false;
  const now = new Date().toISOString();

  const messages = toMessageArray(req.body?.prompt, req.body?.system, req.body?.images);
  if (messages.length === 0) {
    res.status(400).json({ error: 'prompt is required' });
    return;
  }

  const payload = {
    model,
    messages,
    temperature: typeof req.body?.options?.temperature === 'number' ? req.body.options.temperature : undefined,
    max_tokens: typeof req.body?.options?.num_predict === 'number' ? req.body.options.num_predict : undefined,
    stream
  };

  const lmResponse = await lmFetch(CHAT_PATHS, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    },
    body: JSON.stringify(payload),
    signal: abortOnClientClose(res)
  });

  if (!stream) {
    const json = (await lmResponse.json()) as JsonRecord;
    const text = extractAssistantText(json);
    const doneReason = extractFinishReason(json);

    res.json({
      model: model ?? 'unknown',
      created_at: now,
      response: text,
      done: true,
      done_reason: doneReason,
      context: []
    });
    return;
  }

  await proxyChatToNdjson(
    res,
    lmResponse,
    (piece) => ({ model: model ?? 'unknown', created_at: now, response: piece, done: false }),
    () => ({ model: model ?? 'unknown', created_at: now, response: '', done: true, done_reason: 'stop', context: [] })
  );
}));

app.post('/api/chat', asyncHandler(async (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
  const stream = req.body?.stream !== false;
  const now = new Date().toISOString();

  const inputMessages: unknown[] = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const messages = inputMessages
    .map(toChatMessage)
    .filter((item): item is ChatMessage => item !== null);

  if (messages.length === 0) {
    console.error(`[err] POST /api/chat: no usable messages, raw: ${JSON.stringify(req.body?.messages)?.slice(0, 300)}`);
    res.status(400).json({ error: 'messages must contain at least one message with content' });
    return;
  }

  const payload = {
    model,
    messages,
    temperature: typeof req.body?.options?.temperature === 'number' ? req.body.options.temperature : undefined,
    max_tokens: typeof req.body?.options?.num_predict === 'number' ? req.body.options.num_predict : undefined,
    stream
  };

  const lmResponse = await lmFetch(CHAT_PATHS, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    },
    body: JSON.stringify(payload),
    signal: abortOnClientClose(res)
  });

  if (!stream) {
    const json = (await lmResponse.json()) as JsonRecord;
    const text = extractAssistantText(json);
    const doneReason = extractFinishReason(json);

    res.json({
      model: model ?? 'unknown',
      created_at: now,
      message: { role: 'assistant', content: text },
      done: true,
      done_reason: doneReason
    });
    return;
  }

  await proxyChatToNdjson(
    res,
    lmResponse,
    (piece) => ({
      model: model ?? 'unknown',
      created_at: now,
      message: { role: 'assistant', content: piece },
      done: false
    }),
    () => ({
      model: model ?? 'unknown',
      created_at: now,
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop'
    })
  );
}));

app.post('/api/embed', asyncHandler(async (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
  const input = req.body?.input;
  const inputs = Array.isArray(input) ? input : [input];

  const lmResponse = await lmFetch(EMBEDDINGS_PATHS, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ model, input: inputs })
  });

  const json = (await lmResponse.json()) as JsonRecord;
  const data = Array.isArray(json.data) ? (json.data as unknown[]) : [];

  const embeddings = data
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }
      const embedding = (item as JsonRecord).embedding;
      return Array.isArray(embedding) ? (embedding as number[]) : null;
    })
    .filter((item): item is number[] => item !== null);

  res.json({
    model: model ?? 'unknown',
    embeddings,
    total_duration: 0,
    load_duration: 0,
    prompt_eval_count: inputs.length
  });
}));

app.post('/api/create', (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : 'unknown';
  respondStatusStream(res, req.body?.stream !== false, [`using existing layer for ${model}`, 'success']);
});

app.post('/api/copy', asyncHandler(async (req, res) => {
  const source = typeof req.body?.source === 'string' ? req.body.source : '';
  if (!(await requireModel(res, source))) {
    return;
  }

  res.status(200).end();
}));

app.post('/api/pull', (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : 'unknown';
  respondStatusStream(res, req.body?.stream !== false, [
    `pulling manifest for ${model}`,
    'verifying sha256 digest',
    'success'
  ]);
});

app.post('/api/push', (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : 'unknown';
  respondStatusStream(res, req.body?.stream !== false, [`pushing ${model}`, 'success']);
});

app.delete('/api/delete', asyncHandler(async (req, res) => {
  const model = typeof req.body?.model === 'string' ? req.body.model : '';
  if (!(await requireModel(res, model))) {
    return;
  }

  res.status(200).end();
}));

app.use((error: unknown, req: Request, res: ExpressResponse, _next: () => void) => {
  const message = error instanceof Error ? error.message : 'Internal server error';
  console.error(`[err] ${req.method} ${req.originalUrl} -> ${message}`);
  res.status(500).json({ error: message });
});

// last-resort safety net: log instead of letting one bad request kill the whole proxy
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandled rejection:', reason);
});

app.listen(PORT, () => {
  console.log(`Ollama proxy listening on :${PORT}`);
  console.log(`LM Studio upstream: ${LM_STUDIO_BASE_URL}`);
});
