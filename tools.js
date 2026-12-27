// Ferramentas que a IA pode chamar (function calling) e sua execução no servidor.
import vm from 'node:vm';
import util from 'node:util';
import { isPrivateHost } from './lib/net.js';

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_UPSTREAM === '1';
const REQUEST_TIMEOUT_MS = Number(process.env.TOOL_TIMEOUT_MS ?? 25000);
const MAX_HTTP_CHARS = 20000;
const MAX_CODE_CHARS = 20000;

function env(name) {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function fail(message) {
  return { ok: false, content: `ERRO: ${message}`, summary: message.slice(0, 140) };
}

export function searchProvider() {
  if (env('TAVILY_API_KEY') || env('SEARCH_API_KEY')) return 'tavily';
  if (env('BRAVE_SEARCH_API_KEY')) return 'brave';
  return 'duckduckgo';
}

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Pesquisa na web e devolve títulos, URLs e trechos. Use para dados atuais, notícias, preços, documentação recente, qualquer coisa que você não saiba com certeza.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Termo de busca.' },
          max_results: { type: 'integer', description: 'Quantidade de resultados (1 a 10).', default: 5 },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'http_request',
      description:
        'Faz uma requisição HTTP e devolve status, content-type e o corpo em texto. Serve para abrir páginas, ler APIs públicas, baixar JSON/CSV e chamar endpoints.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL http:// ou https://.' },
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], default: 'GET' },
          headers: { type: 'object', description: 'Cabeçalhos HTTP opcionais.' },
          body: { type: 'string', description: 'Corpo da requisição (texto ou JSON serializado).' },
          max_chars: { type: 'integer', description: 'Limite de caracteres devolvidos (padrão 8000, máx 20000).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_javascript',
      description:
        'Executa JavaScript síncrono em ambiente isolado (sem DOM, sem require/import, sem rede) e devolve o que o console.log imprimiu e o valor final. Use para calcular, processar dados, testar lógica, gerar/transformar JSON ou texto.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Código JavaScript. Pode usar console.log e return/await.' },
          timeout_ms: { type: 'integer', description: 'Tempo máximo em milissegundos (100 a 5000, padrão 3000).' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description:
        'Calcula uma expressão matemática com precisão (+, -, *, /, %, ^, !, parênteses, pi, e, sqrt, sin, cos, tan, log, ln, abs, floor, ceil, round, min, max, pow).',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'Expressão matemática, ex.: (2+3)^2 * sqrt(16).' },
        },
        required: ['expression'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'current_time',
      description: 'Devolve a data e hora atuais em UTC e no fuso informado.',
      parameters: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: 'Fuso IANA opcional, ex.: America/Sao_Paulo.' },
        },
      },
    },
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.function.name);

// ---------- helpers ----------

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchWithTimeout(url, options, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onAbort);
  }
}

async function readTextCapped(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  const maxBytes = limit * 4;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        bytes += value.length;
        text += decoder.decode(value, { stream: true });
        if (bytes >= maxBytes || text.length >= limit) {
          try {
            await reader.cancel();
          } catch {
            /* ignora */
          }
          break;
        }
      }
    }
  } catch {
    /* corte por tempo/limite: fica com o que já leu */
  }
  return text;
}

// ---------- web_search ----------

function cleanDuckUrl(href) {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) {
      try {
        return decodeURIComponent(uddg);
      } catch {
        return uddg;
      }
    }
    return u.toString();
  } catch {
    return href;
  }
}

async function searchTavily(query, max, signal) {
  const key = env('TAVILY_API_KEY') || env('SEARCH_API_KEY');
  const res = await fetchWithTimeout(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query, max_results: max, search_depth: 'basic' }),
    },
    signal,
  );
  if (!res.ok) throw new Error(`Tavily respondeu HTTP ${res.status}.`);
  const json = await res.json();
  return (json.results ?? []).map((r) => ({ title: r.title ?? '', url: r.url ?? '', snippet: r.content ?? '' }));
}

async function searchBrave(query, max, signal) {
  const key = env('BRAVE_SEARCH_API_KEY');
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`;
  const res = await fetchWithTimeout(
    url,
    { headers: { Accept: 'application/json', 'X-Subscription-Token': key } },
    signal,
  );
  if (!res.ok) throw new Error(`Brave Search respondeu HTTP ${res.status}.`);
  const json = await res.json();
  return (json.web?.results ?? []).map((r) => ({ title: r.title ?? '', url: r.url ?? '', snippet: r.description ?? '' }));
}

async function searchDuckDuckGo(query, max, signal) {
  const res = await fetchWithTimeout(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      },
    },
    signal,
  );
  if (!res.ok) throw new Error(`DuckDuckGo respondeu HTTP ${res.status}.`);
  const html = await readTextCapped(res, 400000);
  const results = [];
  const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;
  const snippets = [];
  let sm;
  while ((sm = snippetRe.exec(html)) !== null) snippets.push(stripHtml(sm[1]));
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(html)) !== null) {
    const url = cleanDuckUrl(lm[1].replace(/&amp;/g, '&'));
    const title = stripHtml(lm[2]);
    if (!url.startsWith('http')) continue;
    results.push({ title, url, snippet: snippets[results.length] ?? '' });
    if (results.length >= max) break;
  }
  return results;
}

async function webSearch(args, signal) {
  const query = String(args?.query ?? '').trim();
  if (!query) return fail('Informe "query".');
  if (query.length > 400) return fail('Consulta grande demais (limite 400 caracteres).');
  const max = clampInt(args?.max_results, 1, 10, 5);

  const provider = searchProvider();
  let results = [];
  let usedFallback = false;
  try {
    if (provider === 'tavily') results = await searchTavily(query, max, signal);
    else if (provider === 'brave') results = await searchBrave(query, max, signal);
    else results = await searchDuckDuckGo(query, max, signal);
  } catch (error) {
    if (provider === 'duckduckgo') return fail(`Busca falhou: ${error?.message ?? error}`);
    usedFallback = true;
    try {
      results = await searchDuckDuckGo(query, max, signal);
    } catch (fallbackError) {
      return fail(`Busca falhou: ${error?.message ?? error} (alternativa também falhou: ${fallbackError?.message ?? fallbackError})`);
    }
  }

  if (results.length === 0) {
    return fail('Nenhum resultado encontrado (o buscador pode estar bloqueando). Tente outra consulta ou configure TAVILY_API_KEY nas variáveis de ambiente.');
  }

  const lines = results.slice(0, max).map(
    (r, i) => `${i + 1}. ${r.title || '(sem título)'}\n   URL: ${r.url}\n   ${r.snippet ? r.snippet : ''}`.trimEnd(),
  );
  const header = usedFallback ? '(busca pelo provedor configurado falhou; usei DuckDuckGo)\n\n' : '';
  return {
    ok: true,
    content: `${header}Resultados para "${query}":\n\n${lines.join('\n\n')}`.slice(0, MAX_HTTP_CHARS),
    summary: `${results.length} resultado(s) via ${usedFallback ? 'DuckDuckGo' : provider}`,
  };
}

// ---------- http_request ----------

async function httpRequest(args, signal) {
  const rawUrl = String(args?.url ?? '').trim();
  if (!rawUrl) return fail('Informe "url".');
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return fail('URL inválida. Use algo como https://exemplo.com/pagina');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fail('Apenas http:// e https:// são aceitos.');
  }
  if (!ALLOW_PRIVATE && isPrivateHost(parsed.hostname)) {
    return fail('Endereços privados/locais e de metadata não são permitidos.');
  }
  const method = String(args?.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
    return fail(`Método inválido: ${method}`);
  }
  const maxChars = clampInt(args?.max_chars, 500, MAX_HTTP_CHARS, 8000);
  const headers = {};
  if (args?.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers)) {
      if (typeof v === 'string' && k.length <= 100 && k.length > 0) headers[k] = v;
    }
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] = 'Mozilla/5.0 (X11; Linux x86_64) IAI-Agent/1.0';
  }

  let body;
  if (!['GET', 'HEAD'].includes(method) && args?.body !== undefined && args?.body !== null) {
    body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
  }

  const res = await fetchWithTimeout(
    parsed.toString(),
    { method, headers, body, redirect: 'follow' },
    signal,
  );
  const contentType = res.headers.get('content-type') || '';
  const raw = await readTextCapped(res, Math.min(maxChars * 6, 400000));
  const looksHtml = /html|xml/.test(contentType) || /^\s*<(!doctype|html)/i.test(raw);
  const text = looksHtml ? stripHtml(raw) : raw;
  const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n\n… (cortado em ${maxChars} caracteres)` : text;
  const finalUrl = res.url && res.url !== parsed.toString() ? `\nURL final: ${res.url}` : '';

  return {
    ok: res.ok,
    content: `HTTP ${res.status} ${res.statusText || ''}\nContent-Type: ${contentType || '(desconhecido)'}${finalUrl}\n\n${clipped || '(corpo vazio)'}`.slice(0, MAX_HTTP_CHARS + 500),
    summary: `HTTP ${res.status} · ${text.length} chars${res.ok ? '' : ' · falhou'}`,
  };
}

// ---------- run_javascript ----------

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'table'];

function formatValue(value) {
  if (typeof value === 'string') return value;
  return util.inspect(value, { depth: 2, breakLength: 120, compact: true });
}

async function runJavascript(args, signal) {
  let code = String(args?.code ?? '');
  if (!code.trim()) return fail('Informe "code".');
  if (code.length > MAX_CODE_CHARS) return fail(`Código grande demais (limite ${MAX_CODE_CHARS} caracteres).`);
  const timeoutMs = clampInt(args?.timeout_ms, 100, 5000, 3000);

  const lines = [];
  const sandbox = Object.create(null);
  const hook = (...parts) => lines.push(parts.map(formatValue).join(' '));
  const logger = {};
  for (const m of CONSOLE_METHODS) logger[m] = hook;
  logger.clear = () => {
    lines.length = 0;
  };
  sandbox.console = logger;

  let context;
  try {
    context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  } catch {
    context = vm.createContext(sandbox);
  }

  const hasAwait = /\bawait\b/.test(code);
  const source = hasAwait ? `(async () => { ${code}\n })()` : code;

  let value;
  try {
    const raw = vm.runInContext(source, context, { timeout: timeoutMs, displayErrors: true });
    if (raw && typeof raw.then === 'function') {
      value = await Promise.race([
        raw,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Tempo limite de ${timeoutMs}ms excedido.`)), timeoutMs)),
      ]);
    } else {
      value = raw;
    }
  } catch (error) {
    const errText = error && error.stack ? String(error.stack).split('\n').slice(0, 4).join('\n') : String(error?.message ?? error);
    const prefix = lines.length ? `${lines.join('\n')}\n` : '';
    return fail(`${prefix}Erro na execução: ${errText}`);
  } finally {
    if (signal?.aborted) lines.push('(cancelado)');
  }

  const output = [];
  if (lines.length) output.push(lines.join('\n'));
  if (value !== undefined) output.push(`=> ${formatValue(value)}`);
  const content = output.join('\n').slice(0, 12000) || '(código executado sem saída)';
  const firstLine = lines[0] ?? (value !== undefined ? `=> ${formatValue(value)}` : 'sem saída');
  return { ok: true, content, summary: firstLine.slice(0, 120) };
}

// ---------- calculate ----------

const CALC_FUNCTIONS = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  sign: Math.sign,
  exp: Math.exp,
  ln: Math.log,
  log: Math.log10,
  log2: Math.log2,
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  pow: Math.pow,
  sum: (...a) => a.reduce((x, y) => x + y, 0),
};
const CALC_CONSTANTS = { pi: Math.PI, e: Math.E };

function evaluateMath(expr) {
  const src = String(expr ?? '').trim();
  if (!src) throw new Error('Expressão vazia.');
  if (src.length > 500) throw new Error('Expressão grande demais.');
  const tokens = [];
  const re = /\s*(\d+(?:\.\d+)?|\.\d+|[a-zA-Z_][a-zA-Z0-9_]*|\*\*|[()+\-*/%^,!])/y;
  let index = 0;
  while (index < src.length) {
    re.lastIndex = index;
    const m = re.exec(src);
    if (!m) throw new Error(`Caractere inválido perto de "${src.slice(index, index + 6)}".`);
    tokens.push(m[1]);
    index = re.lastIndex;
  }
  let pos = 0;
  const next = () => tokens[pos++];
  const eat = (t) => (tokens[pos] === t ? (pos += 1, true) : false);
  const expect = (t) => {
    if (!eat(t)) throw new Error(`Esperava "${t}".`);
  };

  function parseExpression() {
    let value = parseTerm();
    for (;;) {
      if (eat('+')) value += parseTerm();
      else if (eat('-')) value -= parseTerm();
      else return value;
    }
  }
  function parseTerm() {
    let value = parseUnary();
    for (;;) {
      if (eat('*')) value *= parseUnary();
      else if (eat('/')) {
        const d = parseUnary();
        value = value / d;
      } else if (eat('%')) value %= parseUnary();
      else return value;
    }
  }
  function parseUnary() {
    if (eat('-')) return -parseUnary();
    if (eat('+')) return parseUnary();
    return parsePower();
  }
  function parsePower() {
    const base = parsePostfix();
    if (eat('^') || eat('**')) return Math.pow(base, parseUnary());
    return base;
  }
  function parsePostfix() {
    let value = parsePrimary();
    while (eat('!')) {
      if (!Number.isInteger(value) || value < 0 || value > 170) throw new Error('Fatorial inválido (0 a 170).');
      let f = 1;
      for (let i = 2; i <= value; i += 1) f *= i;
      value = f;
    }
    return value;
  }
  function parsePrimary() {
    const t = next();
    if (t === undefined) throw new Error('Expressão incompleta.');
    if (t === '(') {
      const v = parseExpression();
      expect(')');
      return v;
    }
    if (/^(\d|\.)/.test(t)) return Number(t);
    if (/^[a-zA-Z_]/.test(t)) {
      const lower = t.toLowerCase();
      if (eat('(')) {
        const args = [];
        if (!eat(')')) {
          for (;;) {
            args.push(parseExpression());
            if (eat(')')) break;
            expect(',');
          }
        }
        const fn = CALC_FUNCTIONS[lower];
        if (!fn) throw new Error(`Função desconhecida: ${t}`);
        return fn(...args);
      }
      if (lower in CALC_CONSTANTS) return CALC_CONSTANTS[lower];
      throw new Error(`Nome desconhecido: ${t}`);
    }
    throw new Error(`Token inesperado: ${t}`);
  }

  const value = parseExpression();
  if (pos < tokens.length) throw new Error(`Sobra de tokens: "${tokens.slice(pos).join(' ')}"`);
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new Error('Resultado não é um número finito válido.');
  }
  return Number(value.toPrecision(13));
}

async function calculate(args) {
  const expression = String(args?.expression ?? '').trim();
  if (!expression) return fail('Informe "expression".');
  try {
    const value = evaluateMath(expression);
    const formatted = String(value);
    return { ok: true, content: `${expression} = ${formatted}`, summary: `${expression} = ${formatted}`.slice(0, 120) };
  } catch (error) {
    return fail(`Expressão inválida: ${error?.message ?? error}`);
  }
}

// ---------- current_time ----------

async function currentTime(args) {
  const tz = typeof args?.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : undefined;
  const now = new Date();
  let local = '';
  try {
    local = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'full',
      timeStyle: 'long',
      timeZone: tz,
    }).format(now);
  } catch {
    return fail(`Fuso horário inválido: ${tz}`);
  }
  const suffix = tz ? ` (${tz})` : '';
  return {
    ok: true,
    content: `UTC: ${now.toISOString()}\nLocal${suffix}: ${local}`,
    summary: now.toISOString(),
  };
}

// ---------- execução ----------

export async function executeTool(name, args, { signal } = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  try {
    switch (name) {
      case 'web_search':
        return await webSearch(safeArgs, signal);
      case 'http_request':
        return await httpRequest(safeArgs, signal);
      case 'run_javascript':
        return await runJavascript(safeArgs, signal);
      case 'calculate':
        return await calculate(safeArgs);
      case 'current_time':
        return await currentTime(safeArgs);
      default:
        return fail(`Ferramenta desconhecida: ${name}`);
    }
  } catch (error) {
    const message = error?.name === 'AbortError' ? 'tempo esgotado ou cancelado' : String(error?.message ?? error);
    return fail(`Falha em ${name}: ${message}`);
  }
}
