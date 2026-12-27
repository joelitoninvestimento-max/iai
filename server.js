import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_SYSTEM_PROMPT } from './shared/defaults.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';

const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 60000;
const MAX_TOTAL_CHARS = 240000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 120000);
const ALLOW_PRIVATE_UPSTREAM = process.env.ALLOW_PRIVATE_UPSTREAM === '1';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'",
  );
  next();
});

function envValue(name) {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function str(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, '');
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function validateBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { error: 'URL base inválida. Use algo como https://api.openai.com/v1' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: 'A URL base precisa usar http:// ou https://' };
  }
  if (!parsed.hostname) return { error: 'URL base sem host.' };
  if (!ALLOW_PRIVATE_UPSTREAM && isPrivateHost(parsed.hostname)) {
    return { error: 'Endereços privados/locais não são permitidos como URL base do provedor.' };
  }
  return { url: normalizeBaseUrl(parsed.toString()) };
}

function resolveConfig(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const apiKey = str(s.apiKey) || envValue('LLM_API_KEY') || envValue('OPENAI_API_KEY');
  const baseUrlRaw = str(s.baseUrl) || envValue('LLM_BASE_URL') || DEFAULT_BASE_URL;
  const model = str(s.model) || envValue('LLM_MODEL') || DEFAULT_MODEL;
  const systemPrompt = str(s.systemPrompt) || DEFAULT_SYSTEM_PROMPT;
  const tempValue = s.temperature;
  const temperature =
    typeof tempValue === 'number' && Number.isFinite(tempValue) && tempValue >= 0 && tempValue <= 2
      ? tempValue
      : null;
  return { apiKey, baseUrlRaw, model, systemPrompt, temperature };
}

function sseSend(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function startSse(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

function friendlyError(status, detail) {
  const clean = (detail || '').replace(/\s+/g, ' ').slice(0, 400);
  if (status === 401 || status === 403) {
    return {
      code: 'invalid_key',
      message: `O provedor recusou a chave de API (HTTP ${status}). Confira a chave em Configurações → Variáveis de ambiente ou no painel do app.${clean ? ` Detalhe: ${clean}` : ''}`,
    };
  }
  if (status === 404) {
    return {
      code: 'not_found',
      message: `O provedor retornou 404: o modelo informado ou a URL base não existem nesse endpoint.${clean ? ` Detalhe: ${clean}` : ''}`,
    };
  }
  if (status === 429) {
    return {
      code: 'rate_limit',
      message: `O provedor limitou as requisições ou a cota acabou (HTTP 429).${clean ? ` Detalhe: ${clean}` : ''}`,
    };
  }
  if (status >= 500) {
    return {
      code: 'provider_error',
      message: `O provedor está com problema (HTTP ${status}). Tente novamente.${clean ? ` Detalhe: ${clean}` : ''}`,
    };
  }
  return {
    code: 'provider_error',
    message: `Falha no provedor (HTTP ${status}).${clean ? ` Detalhe: ${clean}` : ''}`,
  };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return '';
}

async function pipeUpstream(upstreamRes, res) {
  const contentType = upstreamRes.headers.get('content-type') || '';

  if (!contentType.includes('text/event-stream')) {
    // Alguns provedores respondem JSON mesmo com stream=true.
    const raw = await upstreamRes.text();
    let content = '';
    let usage = null;
    try {
      const json = JSON.parse(raw);
      if (json?.error) {
        sseSend(res, {
          type: 'error',
          code: 'provider_error',
          message: `Erro do provedor: ${extractText(json.error.message) || 'resposta inválida'}`,
        });
        res.end();
        return;
      }
      content = extractText(json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text);
      usage = json?.usage ?? null;
    } catch {
      sseSend(res, {
        type: 'error',
        code: 'provider_error',
        message: 'Resposta inesperada do provedor (não foi JSON nem SSE).',
      });
      res.end();
      return;
    }
    if (content) sseSend(res, { type: 'delta', text: content });
    sseSend(res, { type: 'done', usage });
    res.end();
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let done = false;

  for await (const chunk of upstreamRes.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') {
        done = true;
        break;
      }
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json?.error) {
        sseSend(res, {
          type: 'error',
          code: 'provider_error',
          message: `Erro do provedor: ${extractText(json.error.message) || 'desconhecido'}`,
        });
        res.end();
        return;
      }
      const choice = json?.choices?.[0];
      const text = extractText(choice?.delta?.content ?? choice?.message?.content);
      if (text) sseSend(res, { type: 'delta', text });
      if (json?.usage) usage = json.usage;
    }
    if (done) break;
  }

  if (!done && buffer.trim().startsWith('data:')) {
    // último evento sem quebra de linha final
    const data = buffer.trim().slice(5).trim();
    if (data && data !== '[DONE]') {
      try {
        const json = JSON.parse(data);
        const text = extractText(json?.choices?.[0]?.delta?.content ?? json?.choices?.[0]?.message?.content);
        if (text) sseSend(res, { type: 'delta', text });
        if (json?.usage) usage = json.usage;
      } catch {
        /* ignora */
      }
    }
  }

  sseSend(res, { type: 'done', usage });
  res.end();
}

app.get('/api/health', (req, res) => {
  const envKeyPresent = Boolean(envValue('LLM_API_KEY') || envValue('OPENAI_API_KEY'));
  res.json({
    ok: true,
    configured: envKeyPresent,
    envKeyPresent,
    provider: {
      baseUrl: normalizeBaseUrl(envValue('LLM_BASE_URL') || DEFAULT_BASE_URL),
      model: envValue('LLM_MODEL') || DEFAULT_MODEL,
    },
    limits: { maxMessages: MAX_MESSAGES, maxMessageChars: MAX_MESSAGE_CHARS },
  });
});

app.post('/api/chat', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const incoming = Array.isArray(body.messages) ? body.messages : [];

  if (incoming.length === 0) {
    res.status(400).json({ error: 'Envie ao menos uma mensagem em "messages".' });
    return;
  }

  const history = [];
  let totalChars = 0;
  for (const item of incoming.slice(-MAX_MESSAGES)) {
    const role = item?.role === 'assistant' ? 'assistant' : item?.role === 'user' ? 'user' : null;
    const content = typeof item?.content === 'string' ? item.content : '';
    if (!role || !content.trim()) continue;
    if (content.length > MAX_MESSAGE_CHARS) {
      res.status(413).json({ error: `Mensagem grande demais (limite ${MAX_MESSAGE_CHARS} caracteres).` });
      return;
    }
    totalChars += content.length;
    history.push({ role, content });
  }
  if (history.length === 0) {
    res.status(400).json({ error: 'Nenhuma mensagem válida recebida.' });
    return;
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    res.status(413).json({ error: 'Histórico grande demais. Comece uma nova conversa.' });
    return;
  }

  const cfg = resolveConfig(body.settings);
  const baseUrlCheck = validateBaseUrl(cfg.baseUrlRaw);

  startSse(res);

  if (!cfg.apiKey) {
    sseSend(res, {
      type: 'error',
      code: 'missing_key',
      message:
        'Nenhuma chave de API configurada. Adicione LLM_API_KEY em Configurações → Variáveis de ambiente ou cole sua chave no painel de configurações do app.',
    });
    res.end();
    return;
  }
  if (baseUrlCheck.error) {
    sseSend(res, { type: 'error', code: 'bad_base_url', message: baseUrlCheck.error });
    res.end();
    return;
  }

  const upstreamMessages = [{ role: 'system', content: cfg.systemPrompt }, ...history];
  const payload = { model: cfg.model, messages: upstreamMessages, stream: true };
  if (cfg.temperature !== null) payload.temperature = cfg.temperature;

  const controller = new AbortController();
  let timedOut = false;
  const connectTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);

  // Só cancela se o cliente desconectar de fato (response fechada sem terminar).
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  let upstreamRes;
  try {
    upstreamRes = await fetch(`${baseUrlCheck.url}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(connectTimer);
    if (res.writableEnded || res.destroyed) return;
    const aborted = error?.name === 'AbortError';
    sseSend(res, {
      type: 'error',
      code: aborted ? (timedOut ? 'timeout' : 'aborted') : 'network',
      message: aborted
        ? timedOut
          ? 'O provedor não respondeu a tempo. Tente novamente.'
          : 'Requisição cancelada.'
        : `Não foi possível conectar ao provedor em ${baseUrlCheck.url}. Confira a URL base e a internet do servidor.`,
    });
    res.end();
    return;
  }
  clearTimeout(connectTimer);

  if (!upstreamRes.ok) {
    let detail = '';
    try {
      const raw = await upstreamRes.text();
      try {
        const json = JSON.parse(raw);
        detail = json?.error?.message || json?.message || raw;
      } catch {
        detail = raw;
      }
    } catch {
      /* ignora */
    }
    const friendly = friendlyError(upstreamRes.status, detail);
    sseSend(res, { type: 'error', code: friendly.code, message: friendly.message });
    res.end();
    return;
  }

  try {
    await pipeUpstream(upstreamRes, res);
  } catch (error) {
    if (!res.writableEnded && !res.destroyed) {
      const aborted = error?.name === 'AbortError';
      sseSend(res, {
        type: 'error',
        code: aborted ? 'aborted' : 'stream_error',
        message: aborted ? 'Conexão interrompida.' : 'A conexão com o provedor caiu durante a resposta.',
      });
      res.end();
    }
  }
});

const distDir = path.join(__dirname, 'dist');
app.use(express.static(distDir, { index: false, maxAge: '1h' }));

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Rota de API não encontrada.' });
    return;
  }
  const indexFile = path.join(distDir, 'index.html');
  if (fs.existsSync(indexFile)) {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile);
    return;
  }
  res.status(503).type('text/plain; charset=utf-8').send('Front-end não compilado. Rode "npm run build".');
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Corpo da requisição grande demais.' });
    return;
  }
  if (err instanceof SyntaxError) {
    res.status(400).json({ error: 'JSON inválido.' });
    return;
  }
  res.status(500).json({ error: 'Erro interno.' });
});

const server = app.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : PORT;
  console.log(`IAI server listening on http://${HOST}:${actualPort}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
