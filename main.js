const ZO_HOST = 'https://api.zo.computer';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS,HEAD',
      'access-control-allow-headers': 'Content-Type,Authorization,x-api-key,x-conversation-id',
      ...extraHeaders,
    },
  });
}

function text(data, status = 200) {
  return new Response(data, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS,HEAD',
      'access-control-allow-headers': 'Content-Type,Authorization,x-api-key,x-conversation-id',
    },
  });
}

function getEnv(env, key) {
  if (env && env[key] !== undefined) return env[key];
  if (typeof Deno !== 'undefined' && Deno.env) return Deno.env.get(key);
  if (typeof process !== 'undefined' && process.env) return process.env[key];
  return undefined;
}

function getAuthKey(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return request.headers.get('x-api-key') || request.headers.get('anthropic-api-key') || '';
}

function requireAuth(request, env) {
  const expected = getEnv(env, 'PROXY_API_KEY');
  if (!expected) return { ok: false, response: json({ error: { message: 'Server missing PROXY_API_KEY', type: 'server_error' } }, 500) };
  const got = getAuthKey(request);
  if (got !== expected) return { ok: false, response: json({ error: { message: 'Invalid or missing API key', type: 'auth_error' } }, 401) };
  return { ok: true };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return String(part ?? '');
      if (part.type === 'text') return part.text || '';
      if (part.type === 'image_url' || part.type === 'image') return '[Image]';
      return JSON.stringify(part);
    }).join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return String(content ?? '');
}

function buildInput(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.map((m) => `[${m.role || 'user'}]: ${extractText(m.content)}`).join('\n');
}

function normalizePath(pathname) {
  if (pathname === '/chat/completions') return '/v1/chat/completions';
  if (pathname === '/models') return '/v1/models';
  return pathname;
}

async function zoFetch(env, path, init = {}) {
  const token = getEnv(env, 'ZO_ACCESS_TOKEN');
  if (!token) throw new Error('Server missing ZO_ACCESS_TOKEN');
  const headers = new Headers(init.headers || {});
  headers.set('authorization', `Bearer ${token}`);
  if (!headers.has('content-type') && init.body) headers.set('content-type', 'application/json');
  return fetch(`${ZO_HOST}${path}`, { ...init, headers });
}

async function handleModels(env) {
  const upstream = await zoFetch(env, '/models/available', { method: 'GET' });
  const rawText = await upstream.text();
  if (!upstream.ok) return json({ error: { message: rawText || 'Failed to fetch models', type: 'upstream_error' } }, upstream.status);
  let body;
  try { body = JSON.parse(rawText); } catch { body = {}; }
  const models = Array.isArray(body.models) ? body.models : [];
  return json({
    object: 'list',
    data: models.map((m) => ({
      id: m.model_name || m.id || m.label || String(m),
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: m.vendor || m.provider || 'zo',
    })),
  });
}

function chooseModel(requestModel, env) {
  return requestModel || getEnv(env, 'DEFAULT_MODEL') || undefined;
}

function openAIResponse(textValue, model) {
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'unknown',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: textValue || '' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function getZoOutput(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (typeof body.output === 'string') return body.output;
  if (body.output != null) return JSON.stringify(body.output);
  if (typeof body.text === 'string') return body.text;
  if (typeof body.content === 'string') return body.content;
  return JSON.stringify(body);
}

function sseFromText(textValue, model) {
  const encoder = new TextEncoder();
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const safeText = textValue || '';
  const stream = new ReadableStream({
    start(controller) {
      const first = { id, object: 'chat.completion.chunk', created, model: model || 'unknown', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(first)}\n\n`));
      const chunk = { id, object: 'chat.completion.chunk', created, model: model || 'unknown', choices: [{ index: 0, delta: { content: safeText }, finish_reason: null }] };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      const done = { id, object: 'chat.completion.chunk', created, model: model || 'unknown', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(done)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'access-control-allow-origin': '*',
    },
  });
}

async function handleChat(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: { message: 'Invalid JSON body', type: 'bad_request' } }, 400); }
  const model = chooseModel(body.model, env);
  const input = buildInput(body.messages || []);
  const zoBody = { input, stream: false };
  if (model) zoBody.model_name = model;
  const convId = request.headers.get('x-conversation-id');
  const headers = { 'content-type': 'application/json' };
  if (convId) headers['x-conversation-id'] = convId;
  const upstream = await zoFetch(env, '/zo/ask', { method: 'POST', headers, body: JSON.stringify(zoBody) });
  const rawText = await upstream.text();
  if (!upstream.ok) return json({ error: { message: rawText || 'Upstream error', type: 'upstream_error' } }, upstream.status);
  let upstreamBody;
  try { upstreamBody = JSON.parse(rawText); } catch { upstreamBody = rawText; }
  const out = getZoOutput(upstreamBody);
  const respHeaders = {};
  const newConvId = upstream.headers.get('x-conversation-id');
  if (newConvId) respHeaders['x-conversation-id'] = newConvId;
  if (body.stream) return sseFromText(out, body.model || model);
  return json(openAIResponse(out, body.model || model), 200, respHeaders);
}

export async function handleRequest(request, env = {}) {
  if (request.method === 'OPTIONS') return text('', 204);
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);

  if ((path === '/' || path === '/health') && (request.method === 'GET' || request.method === 'HEAD')) {
    if (request.method === 'HEAD') return new Response(null, { status: 204 });
    return json({ ok: true, service: 'zo-api-proxy' });
  }

  const auth = requireAuth(request, env);
  if (!auth.ok) return auth.response;

  try {
    if (request.method === 'GET' && path === '/v1/models') return await handleModels(env);
    if (request.method === 'POST' && path === '/v1/chat/completions') return await handleChat(request, env);
    return json({ error: { message: `Not found: ${request.method} ${url.pathname}`, type: 'not_found' } }, 404);
  } catch (err) {
    return json({ error: { message: err && err.message ? err.message : String(err), type: 'server_error' } }, 502);
  }
}

Deno.serve((request) => handleRequest(request));
