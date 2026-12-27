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

const mock = http.createServer((req, res) => {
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
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const parts = ['Olá', ' mundo', '!'];
    let index = 0;
    const tick = () => {
      if (index < parts.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parts[index] } }] })}\n\n`);
        index += 1;
        setTimeout(tick, 5);
      } else {
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 7 } })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    tick();
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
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

  // 2. streaming com chave de ambiente
  const r1 = await postChat(app.url, { messages: [{ role: 'user', content: 'diga oi' }] });
  const text1 = r1.events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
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
  const text2 = r2.events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  check('conversa com configurações do painel funciona', text2 === 'Olá mundo!');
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

  // 7. sem chave nenhuma: erro claro (e sem chamar o provedor)
  const appNoKey = await startApp({});
  servers.push(appNoKey.child);
  const healthNoKey = await (await fetch(`${appNoKey.url}/api/health`)).json();
  check('health reporta não configurado sem chave', healthNoKey.configured === false);
  lastPayload = null;
  const r5 = await postChat(appNoKey.url, { messages: [{ role: 'user', content: 'oi' }] });
  const errEvent5 = r5.events.find((e) => e.type === 'error');
  check(
    'sem chave retorna erro orientando a configurar',
    Boolean(errEvent5) && errEvent5.code === 'missing_key' && /LLM_API_KEY/.test(errEvent5.message),
    JSON.stringify(errEvent5),
  );
  check('sem chave não chama o provedor', lastPayload === null);

  // 8. validações de entrada
  const r6 = await postChat(app.url, { messages: [] });
  check('mensagens vazias retornam 400', r6.status === 400);

  // 9. front-end compilado e fallback SPA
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
