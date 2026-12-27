import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
const failures = [];
function check(name, condition, extra = '') {
  checks += 1;
  if (condition) {
    console.log(`ok ${checks} - ${name}`);
  } else {
    console.log(`fail ${checks} - ${name}${extra ? ` :: ${extra}` : ''}`);
    failures.push(name);
  }
}

// ---------- provedor simulado (OpenAI-compatível) ----------
let lastPayload = null;
let lastAuth = null;
let mockMode = 'stream';
let freeLimitCount = 0;
const payloadLog = [];

function sseHead(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}

function sseData(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function sendToolCalls(res, calls) {
  sseHead(res);
  calls.forEach((call, i) => {
    const args = JSON.stringify(call.arguments ?? {});
    sseData(res, {
      choices: [{ delta: { tool_calls: [{ index: i, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] } }],
    });
    const half = Math.ceil(args.length / 2);
    sseData(res, {
      choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: args.slice(0, half) } }] } }],
    });
    sseData(res, {
      choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: args.slice(half) } }] } }],
    });
  });
  sseData(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 11 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendTextStream(res, text) {
  sseHead(res);
  const mid = Math.max(1, Math.floor(text.length / 2));
  sseData(res, { choices: [{ delta: { content: text.slice(0, mid) } }] });
  sseData(res, { choices: [{ delta: { content: text.slice(mid) } }] });
  sseData(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 13 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, from: 'mock' }));
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    lastAuth = req.headers.authorization ?? null;
    if (mockMode === 'auth_error') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
      return;
    }
    try {
      lastPayload = JSON.parse(body || '{}');
    } catch {
      lastPayload = null;
    }
    payloadLog.push(lastPayload);

    if (mockMode === 'free_limit_once' && freeLimitCount === 0) {
      freeLimitCount += 1;
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'FREE_LIMIT',
            message:
              'Free limit reached: 1 reply every 45 seconds per network. Retry after 1s, or get unlimited replies with an API key.',
          },
        }),
      );
      return;
    }

    const msgs = Array.isArray(lastPayload?.messages) ? lastPayload.messages : [];
    const lastMsg = msgs[msgs.length - 1] ?? {};
    const hasTools = Array.isArray(lastPayload?.tools);

    if (mockMode === 'tools_unsupported' && hasTools) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'tools are not supported by this model' } }));
      return;
    }

    if (hasTools && lastMsg.role === 'user') {
      const content = String(lastMsg.content ?? '');
      if (content.includes('USE_CALC')) {
        sendToolCalls(res, [{ id: 'call_calc', name: 'calculate', arguments: { expression: '(2+3)^2 * sqrt(16)' } }]);
        return;
      }
      if (content.includes('USE_MULTI')) {
        sendToolCalls(res, [
          { id: 'call_pow', name: 'calculate', arguments: { expression: '2^10' } },
          { id: 'call_time', name: 'current_time', arguments: { timezone: 'America/Sao_Paulo' } },
        ]);
        return;
      }
      if (content.includes('USE_JS')) {
        sendToolCalls(res, [
          {
            id: 'call_js',
            name: 'run_javascript',
            arguments: { code: 'const n=[1,2,3];\nconsole.log(n.map(x=>x*2).join(","));\nn.length' },
          },
        ]);
        return;
      }
      if (content.includes('USE_PRIV')) {
        sendToolCalls(res, [
          { id: 'call_priv', name: 'http_request', arguments: { url: `http://127.0.0.1:${mock.address().port}/v1/health` } },
        ]);
        return;
      }
      if (content.includes('USE_BADJSON')) {
        sseHead(res);
        sseData(res, {
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { name: 'calculate', arguments: '{"expression":' } }] } }],
        });
        sseData(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
    }

    if (hasTools && lastMsg.role === 'tool') {
      const toolContents = msgs.filter((m) => m.role === 'tool').map((m) => m.content);
      sendTextStream(res, `FEITO: ${toolContents.join(' || ')}`);
      return;
    }

    sseHead(res);
    const parts = ['Olá', ' mundo', '!'];
    let index = 0;
    const tick = () => {
      if (index < parts.length) {
        sseData(res, { choices: [{ delta: { content: parts[index] } }] });
        index += 1;
        setTimeout(tick, 5);
      } else {
        sseData(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 7 } });
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    tick();
  });
});
await new Promise((resolve) => mock.listen(0, '0.0.0.0', resolve));
const mockPort = mock.address().port;
const mockBase = `http://127.0.0.1:${mockPort}/v1`;

// ---------- aplicação ----------
function startApp(extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: root,
      env: {
        ...process.env,
        PORT: '0',
        NODE_ENV: 'production',
        ALLOW_PRIVATE_UPSTREAM: '1',
        LLM_API_KEY: '',
        OPENAI_API_KEY: '',
        LLM_BASE_URL: '',
        LLM_MODEL: '',
        LLM_FREE_BASE_URL: '',
        LLM_FREE_MODEL: '',
        LLM_FREE_DISABLE: '',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`servidor não subiu a tempo. stdout=${out} stderr=${err}`));
    }, 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const match = out.match(/listening on http:\/\/0\.0\.0\.0:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]), url: `http://127.0.0.1:${match[1]}` });
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString();
    });
    child.on('exit', (code) => {
      if (!/listening on/.test(out)) {
        clearTimeout(timer);
        reject(new Error(`servidor saiu com código ${code}. stderr=${err}`));
      }
    });
  });
}

function parseEvents(text) {
  return text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => {
      try {
        return JSON.parse(line.slice(5).trim());
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function postChat(base, body) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get('content-type') || '',
    text,
    events: parseEvents(text),
    finalText: parseEvents(text)
      .filter((e) => e.type === 'delta')
      .map((e) => e.text)
      .join(''),
  };
}

const servers = [];
let exitCode = 0;

try {
  // Servidor com chave vinda das variáveis de ambiente
  const app = await startApp({
    LLM_API_KEY: 'test-key-123',
    LLM_BASE_URL: mockBase,
    LLM_MODEL: 'mock-model',
  });
  servers.push(app.child);

  // 1. health
  const healthRes = await fetch(`${app.url}/api/health`);
  const health = await healthRes.json();
  check('GET /api/health responde ok', healthRes.status === 200 && health.ok === true);
  check('health reporta provedor configurado via env', health.configured === true && health.envKeyPresent === true);
  check('health expõe modelo/base sem vazar a chave', health.provider?.model === 'mock-model' && !JSON.stringify(health).includes('test-key-123'));
  check(
    'health lista as ferramentas disponíveis',
    Array.isArray(health.tools) &&
      ['web_search', 'http_request', 'run_javascript', 'calculate', 'current_time'].every((n) => health.tools.includes(n)),
    JSON.stringify(health.tools),
  );

  // 2. streaming com chave de ambiente
  const r1 = await postChat(app.url, { messages: [{ role: 'user', content: 'diga oi' }] });
  const text1 = r1.finalText;
  check('POST /api/chat responde SSE', r1.status === 200 && r1.contentType.includes('text/event-stream'));
  check('streaming entrega os deltas em ordem', text1 === 'Olá mundo!', `recebido="${text1}"`);
  check('evento done é enviado no fim', r1.events.some((e) => e.type === 'done'));

  // 3. payload enviado ao provedor (persona padrão + histórico + auth)
  check('upstream recebe Authorization com a chave de env', lastAuth === 'Bearer test-key-123', `auth=${lastAuth}`);
  check('upstream recebe model da env', lastPayload?.model === 'mock-model');
  check('upstream recebe stream=true', lastPayload?.stream === true);
  check(
    'persona padrão vai como mensagem de sistema obediente ao dono',
    lastPayload?.messages?.[0]?.role === 'system' &&
      /minha IA pessoal/i.test(lastPayload.messages[0].content) &&
      /Você me obedece/i.test(lastPayload.messages[0].content),
  );
  check(
    'histórico do usuário é repassado',
    lastPayload?.messages?.[1]?.role === 'user' && lastPayload?.messages?.[1]?.content === 'diga oi',
  );
  check(
    'pedido ao provedor inclui as definições das ferramentas',
    Array.isArray(lastPayload?.tools) &&
      lastPayload.tools.every((t) => t.type === 'function' && t.function?.name) &&
      lastPayload.tools.some((t) => t.function.name === 'web_search') &&
      lastPayload.tools.some((t) => t.function.name === 'run_javascript'),
  );

  // 4. configurações do painel sobrepõem env
  const r2 = await postChat(app.url, {
    messages: [{ role: 'user', content: 'teste painel' }],
    settings: {
      apiKey: 'client-key-999',
      model: 'modelo-do-painel',
      baseUrl: mockBase,
      systemPrompt: 'PERSONA PERSONALIZADA DO DONO',
      temperature: 0.2,
    },
  });
  check('conversa com configurações do painel funciona', r2.finalText === 'Olá mundo!');
  check('chave do painel prevalece sobre a env', lastAuth === 'Bearer client-key-999', `auth=${lastAuth}`);
  check('modelo do painel prevalece', lastPayload?.model === 'modelo-do-painel');
  check('persona do painel prevalece', lastPayload?.messages?.[0]?.content === 'PERSONA PERSONALIZADA DO DONO');
  check('temperatura do painel é aplicada', lastPayload?.temperature === 0.2);

  // 5. erro de autenticação do provedor vira evento amigável
  mockMode = 'auth_error';
  const r3 = await postChat(app.url, { messages: [{ role: 'user', content: 'oi' }] });
  const errEvent = r3.events.find((e) => e.type === 'error');
  check(
    'erro 401 do provedor é mapeado para invalid_key',
    Boolean(errEvent) && errEvent.code === 'invalid_key' && /401/.test(errEvent.message),
    JSON.stringify(errEvent),
  );
  mockMode = 'stream';

  // 6. URL base privada é bloqueada quando não permitida
  const appStrict = await startApp({
    LLM_API_KEY: 'test-key-123',
    LLM_BASE_URL: mockBase,
    LLM_MODEL: 'mock-model',
    ALLOW_PRIVATE_UPSTREAM: '0',
  });
  servers.push(appStrict.child);
  const r4 = await postChat(appStrict.url, {
    messages: [{ role: 'user', content: 'oi' }],
    settings: { baseUrl: 'http://169.254.169.254/latest', apiKey: 'x' },
  });
  const errEvent4 = r4.events.find((e) => e.type === 'error');
  check(
    'URL base em faixa privada/metadata é recusada',
    Boolean(errEvent4) && errEvent4.code === 'bad_base_url',
    JSON.stringify(errEvent4),
  );

  // 7. sem chave: usa automaticamente o provedor público gratuito
  const appNoKey = await startApp({ LLM_FREE_BASE_URL: mockBase, LLM_FREE_MODEL: 'free-mock' });
  servers.push(appNoKey.child);
  const healthNoKey = await (await fetch(`${appNoKey.url}/api/health`)).json();
  check(
    'health sem chave reporta modo gratuito',
    healthNoKey.configured === true && healthNoKey.freeMode === true && healthNoKey.provider?.model === 'free-mock',
    JSON.stringify(healthNoKey),
  );
  lastPayload = null;
  lastAuth = null;
  const r5 = await postChat(appNoKey.url, { messages: [{ role: 'user', content: 'oi' }] });
  check('sem chave responde usando o provedor gratuito', r5.finalText === 'Olá mundo!', r5.finalText);
  check('provedor gratuito não recebe Authorization', lastAuth === null, `auth=${lastAuth}`);
  check('modelo do provedor gratuito é usado', lastPayload?.model === 'free-mock');
  check(
    'ferramentas continuam disponíveis no modo gratuito',
    Array.isArray(lastPayload?.tools) && lastPayload.tools.length === 5,
    JSON.stringify(lastPayload?.tools?.length),
  );

  // 7b. limite gratuito (HTTP 402 FREE_LIMIT): espera e tenta de novo automaticamente
  mockMode = 'free_limit_once';
  freeLimitCount = 0;
  const rFreeLimit = await postChat(appNoKey.url, { messages: [{ role: 'user', content: 'oi limite' }] });
  mockMode = 'stream';
  const noticeEvent = rFreeLimit.events.find((e) => e.type === 'notice');
  check(
    'limite gratuito emite aviso de espera automática',
    Boolean(noticeEvent) && /\d+s/.test(noticeEvent.text),
    JSON.stringify(noticeEvent),
  );
  check(
    'após esperar, a resposta chega sem erro',
    rFreeLimit.finalText === 'Olá mundo!' && !rFreeLimit.events.some((e) => e.type === 'error'),
    JSON.stringify(rFreeLimit.events),
  );
  check('limite gratuito fez duas tentativas no provedor', freeLimitCount === 1, `count=${freeLimitCount}`);

  // 8. validações de entrada
  const r6 = await postChat(app.url, { messages: [] });
  check('mensagens vazias retornam 400', r6.status === 400);

  // 9. loop de ferramentas: cálculo
  payloadLog.length = 0;
  const rToolCalc = await postChat(app.url, { messages: [{ role: 'user', content: 'USE_CALC por favor' }] });
  const calcCall = rToolCalc.events.find((e) => e.type === 'tool_call' && e.name === 'calculate');
  check(
    'tool_call emitido com nome e argumentos',
    Boolean(calcCall) && calcCall.args?.expression === '(2+3)^2 * sqrt(16)',
    JSON.stringify(rToolCalc.events.filter((e) => e.type === 'tool_call')),
  );
  const calcResult = rToolCalc.events.find((e) => e.type === 'tool_result' && e.name === 'calculate');
  check('tool_result ok com resumo', Boolean(calcResult) && calcResult.ok === true && calcResult.id === 'call_calc', JSON.stringify(calcResult));
  check('resposta final incorpora o resultado da ferramenta', /FEITO:.*=\s*100\b/.test(rToolCalc.finalText), rToolCalc.finalText);
  check(
    'evento done reporta ferramentas usadas',
    (rToolCalc.events.find((e) => e.type === 'done')?.tools ?? []).includes('calculate'),
  );
  const secondRequest = payloadLog[1];
  const assistantWithCalls = (secondRequest?.messages ?? []).find(
    (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
  );
  check(
    'mensagem assistant com tool_calls é reenviada ao provedor',
    Boolean(assistantWithCalls) && assistantWithCalls.tool_calls[0]?.function?.name === 'calculate',
    JSON.stringify(secondRequest?.messages?.map((m) => m.role)),
  );
  const toolMessage = (secondRequest?.messages ?? []).find((m) => m.role === 'tool');
  check(
    'resultado da ferramenta volta como mensagem role=tool',
    Boolean(toolMessage) && toolMessage.tool_call_id === 'call_calc' && /100/.test(toolMessage.content),
    JSON.stringify(toolMessage),
  );

  // 10. várias ferramentas na mesma rodada
  payloadLog.length = 0;
  const rMulti = await postChat(app.url, { messages: [{ role: 'user', content: 'USE_MULTI agora' }] });
  const multiResults = rMulti.events.filter((e) => e.type === 'tool_result');
  check(
    'duas ferramentas executadas na mesma rodada',
    multiResults.length === 2 &&
      multiResults[0].name === 'calculate' &&
      multiResults[1].name === 'current_time' &&
      multiResults.every((r) => r.ok === true),
    JSON.stringify(multiResults),
  );
  check('saída das duas ferramentas chega na resposta', /1024/.test(rMulti.finalText) && /UTC:/.test(rMulti.finalText), rMulti.finalText);

  // 11. execução de JavaScript
  const rJs = await postChat(app.url, { messages: [{ role: 'user', content: 'USE_JS' }] });
  check('run_javascript devolve console.log e valor final', /2,4,6/.test(rJs.finalText) && /=> 3/.test(rJs.finalText), rJs.finalText);

  // 12. chamada HTTP real (servidor local) pela ferramenta
  const rHttp = await postChat(app.url, { messages: [{ role: 'user', content: 'USE_PRIV' }] });
  const httpResult = rHttp.events.find((e) => e.type === 'tool_result' && e.name === 'http_request');
  check('http_request faz a requisição e devolve o corpo', Boolean(httpResult) && httpResult.ok === true && /HTTP 200/.test(rHttp.finalText), rHttp.finalText);

  // 13. argumentos malformados não derrubam o loop
  const rBad = await postChat(app.url, { messages: [{ role: 'user', content: 'USE_BADJSON' }] });
  const badResult = rBad.events.find((e) => e.type === 'tool_result');
  check(
    'argumentos malformados viram erro de ferramenta e a conversa continua',
    Boolean(badResult) && badResult.ok === false && /JSON/.test(badResult.summary) && /FEITO:/.test(rBad.finalText),
    JSON.stringify(badResult),
  );

  // 14. provedor sem suporte a ferramentas: repete sem tools
  payloadLog.length = 0;
  mockMode = 'tools_unsupported';
  const rNoSupport = await postChat(app.url, { messages: [{ role: 'user', content: 'oi sem tool calling' }] });
  mockMode = 'stream';
  check(
    'provedor sem function calling: nova tentativa sem ferramentas e resposta normal',
    rNoSupport.finalText === 'Olá mundo!' &&
      payloadLog.length === 2 &&
      Array.isArray(payloadLog[0]?.tools) &&
      payloadLog[1]?.tools === undefined,
    `payloads=${payloadLog.length} tools=${JSON.stringify(payloadLog.map((p) => Array.isArray(p?.tools)))}`,
  );

  // 15. desligar ferramentas nas configurações
  payloadLog.length = 0;
  await postChat(app.url, {
    messages: [{ role: 'user', content: 'oi desligado' }],
    settings: { tools: false },
  });
  check('tools:false não envia ferramentas ao provedor', payloadLog[0]?.tools === undefined);

  // 16. ferramentas diretas: bloqueios e busca web sem rede externa
  delete process.env.ALLOW_PRIVATE_UPSTREAM;
  delete process.env.TAVILY_API_KEY;
  delete process.env.SEARCH_API_KEY;
  delete process.env.BRAVE_SEARCH_API_KEY;
  const toolsMod = await import('../tools.js');
  const calcUnit = await toolsMod.executeTool('calculate', { expression: '2+3*4' });
  check('calculate (direto) devolve 14', calcUnit.ok === true && /=\s*14\b/.test(calcUnit.content), calcUnit.content);
  const badExpr = await toolsMod.executeTool('calculate', { expression: 'process.exit(1)' });
  check('calculate recusa expressão não matemática', badExpr.ok === false, badExpr.content);
  const blockedPrivate = await toolsMod.executeTool('http_request', { url: 'http://127.0.0.1:3000/' });
  check('http_request bloqueia endereço privado por padrão', blockedPrivate.ok === false && /privados/.test(blockedPrivate.content), blockedPrivate.content);
  const badScheme = await toolsMod.executeTool('http_request', { url: 'file:///etc/passwd' });
  check('http_request recusa esquema não http', badScheme.ok === false, badScheme.content);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      `<html><body><a class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent('https://exemplo.com/a')}">Exemplo A</a><a class="result__snippet">Resumo A</a><a class="result__a" href="https://exemplo.com/b">Exemplo B</a></body></html>`,
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  let searchUnit;
  try {
    searchUnit = await toolsMod.executeTool('web_search', { query: 'teste' });
  } finally {
    globalThis.fetch = realFetch;
  }
  check(
    'web_search extrai título, URL e trecho do DuckDuckGo',
    searchUnit.ok === true && /Exemplo A/.test(searchUnit.content) && /https:\/\/exemplo\.com\/a/.test(searchUnit.content) && /Resumo A/.test(searchUnit.content),
    searchUnit.content,
  );

  // 17. front-end compilado e fallback SPA
  const indexFile = path.join(root, 'dist', 'index.html');
  if (fs.existsSync(indexFile)) {
    const rootRes = await fetch(`${app.url}/`);
    const rootHtml = await rootRes.text();
    check('GET / serve o index compilado', rootRes.status === 200 && rootHtml.includes('<div id="root">'));
    const spaRes = await fetch(`${app.url}/conversa/qualquer`);
    const spaHtml = await spaRes.text();
    check('rota desconhecida cai no index (SPA)', spaRes.status === 200 && spaHtml.includes('<div id="root">'));
    const api404 = await fetch(`${app.url}/api/nao-existe`);
    check('rota de API desconhecida retorna 404 JSON', api404.status === 404);
  } else {
    console.log('skip - dist/index.html ausente (rode "npm run build" antes para checar o front)');
  }
} catch (error) {
  console.error(`fail - erro inesperado: ${error?.stack || error}`);
  failures.push('erro inesperado');
} finally {
  for (const child of servers) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignora */
    }
  }
  mock.close();
}

console.log(`\n${checks - failures.length}/${checks} verificações passaram`);
exitCode = failures.length ? 1 : 0;
process.exit(exitCode);
