import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_SYSTEM_PROMPT,
  FREE_BASE_URL,
  FREE_MODEL,
} from './shared/defaults.js';
import { isPrivateHost } from './lib/net.js';
import { TOOL_DEFINITIONS, TOOL_NAMES, executeTool, searchProvider } from './tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';

const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 60000;
const MAX_TOTAL_CHARS = 240000;
const MAX_TOOL_ROUNDS = 6;
// Esperas automáticas no limite do provedor público gratuito (1 resposta/45s por rede).
const MAX_FREE_WAITS = 3;
const FREE_REFERRER = 'iai-app';
const MAX_TOOL_RESULT_CHARS = 24000;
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

function resolveFreeMode(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const hasKey = Boolean(str(s.apiKey) || envValue('LLM_API_KEY') || envValue('OPENAI_API_KEY'));
  if (hasKey) return false;
  if (envValue('LLM_FREE_DISABLE') === '1') return false;
  // Provedor próprio informado pelo usuário/ambiente (mesmo sem chave) desliga o modo gratuito.
  if (str(s.baseUrl) || envValue('LLM_BASE_URL')) return false;
  return true;
}

function resolveConfig(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const apiKey = str(s.apiKey) || envValue('LLM_API_KEY') || envValue('OPENAI_API_KEY');
  const freeMode = resolveFreeMode(settings);
  const baseUrlRaw = freeMode
    ? envValue('LLM_FREE_BASE_URL') || FREE_BASE_URL
    : str(s.baseUrl) || envValue('LLM_BASE_URL') || DEFAULT_BASE_URL;
  const model = freeMode
    ? envValue('LLM_FREE_MODEL') || FREE_MODEL
    : str(s.model) || envValue('LLM_MODEL') || DEFAULT_MODEL;
  const systemPrompt = str(s.systemPrompt) || DEFAULT_SYSTEM_PROMPT;
  const tempValue = s.temperature;
  const temperature =
    typeof tempValue === 'number' && Number.isFinite(tempValue) && tempValue >= 0 && tempValue <= 2
      ? tempValue
      : null;
  return { apiKey, baseUrlRaw, model, systemPrompt, temperature, freeMode };
}

/** Descobre quantos segundos o provedor pede para esperar ("Retry after 42s"). */
function parseRetrySeconds(detail, header) {
  const fromHeader = Number(header);
  if (Number.isFinite(fromHeader) && fromHeader > 0) return Math.min(Math.ceil(fromHeader), 90);
  const match = /retry after\s+(\d+(?:\.\d+)?)\s*s/i.exec(String(detail || ''));
  if (match) return Math.min(Math.ceil(Number(match[1])), 90);
  return null;
}

/** Espera cancelável: termina antes se o cliente desconectar. */
function sleepFor(ms, res) {
  return new Promise((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      res.off('close', onClose);
      resolve();
    }, ms);
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    res.on('close', onClose);
  });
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
  if (status === 402 || status === 429) {
    return {
      code: 'rate_limit',
      message: `O provedor limitou as requisições, a cota acabou ou o modelo é pago (HTTP ${status}).${clean ? ` Detalhe: ${clean}` : ''}`,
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

/**
 * Lê a resposta do provedor (SSE ou JSON) e devolve o texto parcial e as chamadas
 * de ferramentas acumuladas. Deltas de texto são reenviados ao cliente na hora.
 */
async function consumeRound(upstreamRes, res) {
  const contentType = upstreamRes.headers.get('content-type') || '';
  let content = '';
  let usage = null;
  const toolCalls = [];

  const pushToolCall = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    const idx = Number.isInteger(tc.index) ? tc.index : toolCalls.length;
    while (toolCalls.length <= idx) toolCalls.push({ id: '', name: '', arguments: '' });
    const entry = toolCalls[idx];
    if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
    const fn = tc.function ?? {};
    if (typeof fn.name === 'string') entry.name += fn.name;
    if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === 'object') entry.arguments += JSON.stringify(fn.arguments);
  };

  if (!contentType.includes('text/event-stream')) {
    // Alguns provedores respondem JSON direto mesmo com stream=true.
    const raw = await upstreamRes.text();
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      return { error: { code: 'provider_error', message: 'Resposta inesperada do provedor (não foi JSON nem SSE).' } };
    }
    if (json?.error) {
      return {
        error: {
          code: 'provider_error',
          message: `Erro do provedor: ${extractText(json.error.message) || 'resposta inválida'}`,
        },
      };
    }
    const message = json?.choices?.[0]?.message ?? {};
    content = extractText(message.content ?? json?.choices?.[0]?.text);
    usage = json?.usage ?? null;
    if (Array.isArray(message.tool_calls)) for (const tc of message.tool_calls) pushToolCall(tc);
    if (content) sseSend(res, { type: 'delta', text: content });
    return { content, toolCalls: toolCalls.filter((t) => t.name), usage };
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  let rowError = null;

  const handleJson = (json) => {
    if (json?.error) {
      rowError = {
        code: 'provider_error',
        message: `Erro do provedor: ${extractText(json.error.message) || 'desconhecido'}`,
      };
      return;
    }
    const choice = json?.choices?.[0];
    const delta = choice?.delta ?? choice?.message ?? {};
    const text = extractText(delta.content);
    if (text) {
      content += text;
      sseSend(res, { type: 'delta', text });
    }
    if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) pushToolCall(tc);
    if (json?.usage) usage = json.usage;
  };

  for await (const chunk of upstreamRes.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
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
      handleJson(json);
      if (rowError) return { error: rowError };
    }
    if (done) break;
  }

  if (!done && buffer.trim().startsWith('data:')) {
    const data = buffer.trim().slice(5).trim();
    if (data && data !== '[DONE]') {
      try {
        handleJson(JSON.parse(data));
        if (rowError) return { error: rowError };
      } catch {
        /* ignora */
      }
    }
  }

  return { content, toolCalls: toolCalls.filter((t) => t.name), usage };
}

app.get('/api/health', (req, res) => {
  const envKeyPresent = Boolean(envValue('LLM_API_KEY') || envValue('OPENAI_API_KEY'));
  const freeMode = resolveFreeMode(null);
  const provider = {
    baseUrl: normalizeBaseUrl(
      freeMode ? envValue('LLM_FREE_BASE_URL') || FREE_BASE_URL : envValue('LLM_BASE_URL') || DEFAULT_BASE_URL,
    ),
    model: freeMode
      ? envValue('LLM_FREE_MODEL') || FREE_MODEL
      : envValue('LLM_MODEL') || DEFAULT_MODEL,
  };
  res.json({
    ok: true,
    configured: envKeyPresent || freeMode,
    envKeyPresent,
    freeMode,
    provider,
    tools: TOOL_NAMES,
    searchProvider: searchProvider(),
    limits: {
      maxMessages: MAX_MESSAGES,
      maxMessageChars: MAX_MESSAGE_CHARS,
      maxToolRounds: MAX_TOOL_ROUNDS,
    },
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
  const settingsObj = body.settings && typeof body.settings === 'object' ? body.settings : {};
  let toolsEnabled = settingsObj.tools !== false;

  startSse(res);

  if (baseUrlCheck.error) {
    sseSend(res, { type: 'error', code: 'bad_base_url', message: baseUrlCheck.error });
    res.end();
    return;
  }

  // No modo gratuito o provedor público não usa Authorization e aceita ?referrer para liberar o acesso.
  const maxRounds = cfg.freeMode ? 4 : MAX_TOOL_ROUNDS;
  const endpoint = new URL(`${baseUrlCheck.url}/chat/completions`);
  if (cfg.freeMode) endpoint.searchParams.set('referrer', FREE_REFERRER);
  const upstreamHeaders = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) upstreamHeaders.Authorization = `Bearer ${cfg.apiKey}`;

  const messages = [{ role: 'system', content: cfg.systemPrompt }, ...history];
  const usedTools = [];
  let lastUsage = null;
  let currentController = null;

  // Só cancela se o cliente desconectar de fato (response fechada sem terminar).
  res.on('close', () => {
    if (!res.writableEnded) currentController?.abort();
  });

  for (let round = 0; round <= maxRounds; round += 1) {
    if (res.writableEnded || res.destroyed) return;

    const offerTools = toolsEnabled && round < maxRounds;
    const payload = { model: cfg.model, messages, stream: true };
    if (cfg.temperature !== null) payload.temperature = cfg.temperature;
    if (offerTools) {
      payload.tools = TOOL_DEFINITIONS;
      payload.tool_choice = 'auto';
    }

    let upstreamRes = null;
    let failureStatus = 0;
    let failureDetail = '';

    for (let attempt = 0; attempt <= MAX_FREE_WAITS; attempt += 1) {
      currentController = new AbortController();
      let timedOut = false;
      const connectTimer = setTimeout(() => {
        timedOut = true;
        currentController.abort();
      }, UPSTREAM_TIMEOUT_MS);

      try {
        upstreamRes = await fetch(endpoint, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(payload),
          signal: currentController.signal,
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

      if (upstreamRes.ok) {
        failureDetail = '';
        break;
      }

      failureStatus = upstreamRes.status;
      let raw = '';
      try {
        raw = await upstreamRes.text();
      } catch {
        /* ignora */
      }
      try {
        const json = JSON.parse(raw);
        failureDetail = json?.error?.message || json?.message || raw;
      } catch {
        failureDetail = raw;
      }

      // Limite do plano gratuito (ex.: "Free limit reached: 1 reply every 45 seconds"): espera e repete sozinho.
      const retrySec = parseRetrySeconds(failureDetail, upstreamRes.headers.get('retry-after'));
      const limitHit =
        /free[_\s-]?limit|retry after\s+\d+\s*s/i.test(String(failureDetail)) ||
        (upstreamRes.status === 429 && !/credit|balance|billing/i.test(String(failureDetail)));
      if (limitHit && attempt < MAX_FREE_WAITS) {
        const waitSec = Math.max(1, Math.min(retrySec ?? (cfg.freeMode ? 45 : 15), 75));
        sseSend(res, {
          type: 'notice',
          text: `O provedor público gratuito pediu pausa. Aguardando ${waitSec}s e continuando automaticamente…`,
        });
        await sleepFor(waitSec * 1000 + 1000, res);
        if (res.writableEnded || res.destroyed) return;
        continue;
      }
      break;
    }

    if (!upstreamRes || !upstreamRes.ok) {
      const detail = failureDetail;
      // Provedor sem suporte a function calling: tenta de novo sem ferramentas.
      if (offerTools && failureStatus === 400 && /tool|function[_\s-]?call/i.test(String(detail))) {
        toolsEnabled = false;
        continue;
      }
      const friendly = friendlyError(failureStatus, detail);
      sseSend(res, { type: 'error', code: friendly.code, message: friendly.message });
      res.end();
      return;
    }

    let roundResult;
    try {
      roundResult = await consumeRound(upstreamRes, res);
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      const aborted = error?.name === 'AbortError';
      sseSend(res, {
        type: 'error',
        code: aborted ? 'aborted' : 'stream_error',
        message: aborted ? 'Conexão interrompida.' : 'A conexão com o provedor caiu durante a resposta.',
      });
      res.end();
      return;
    }

    if (roundResult.error) {
      sseSend(res, { type: 'error', ...roundResult.error });
      res.end();
      return;
    }

    if (roundResult.usage) lastUsage = roundResult.usage;
    const calls = roundResult.toolCalls ?? [];
    if (calls.length === 0) break;

    messages.push({
      role: 'assistant',
      content: roundResult.content || null,
      tool_calls: calls.map((call, index) => ({
        id: call.id || `call_${round}_${index}`,
        type: 'function',
        function: { name: call.name, arguments: call.arguments || '{}' },
      })),
    });

    for (let index = 0; index < calls.length; index += 1) {
      if (res.writableEnded || res.destroyed) return;
      const call = calls[index];
      const id = call.id || `call_${round}_${index}`;
      let args = {};
      let argError = '';
      try {
        args = call.arguments && call.arguments.trim() ? JSON.parse(call.arguments) : {};
      } catch {
        argError = 'Argumentos inválidos (JSON malformado).';
      }
      const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      sseSend(res, { type: 'tool_call', id, name: call.name, args: safeArgs });

      const result = argError
        ? { ok: false, content: `ERRO: ${argError}`, summary: argError }
        : await executeTool(call.name, safeArgs, { signal: currentController?.signal });

      usedTools.push(call.name);
      sseSend(res, { type: 'tool_result', id, name: call.name, ok: result.ok !== false, summary: result.summary || '' });
      messages.push({
        role: 'tool',
        tool_call_id: id,
        content: (result.content || '').slice(0, MAX_TOOL_RESULT_CHARS) || '(sem saída)',
      });
    }
  }

  sseSend(res, { type: 'done', usage: lastUsage, tools: usedTools });
  res.end();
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
