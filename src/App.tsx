import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_SYSTEM_PROMPT } from '../shared/defaults.js';
import { renderMarkdown } from './markdown';
import { streamChat } from './api';

type Role = 'user' | 'assistant';

interface ToolStep {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  summary?: string;
}

interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  error?: boolean;
  streaming?: boolean;
  tools?: ToolStep[];
  notice?: string;
}

interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  messages: ChatMessage[];
}

interface Settings {
  systemPrompt: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  temperature: number;
  tools: boolean;
}

interface Health {
  configured: boolean;
  envKeyPresent: boolean;
  freeMode?: boolean;
  provider: { baseUrl: string; model: string };
}

const SETTINGS_KEY = 'iai.settings.v1';
const CONVERSATIONS_KEY = 'iai.conversations.v1';
const ACTIVE_KEY = 'iai.active.v1';

const defaultSettings: Settings = {
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  model: DEFAULT_MODEL,
  baseUrl: DEFAULT_BASE_URL,
  apiKey: '',
  temperature: 0.7,
  tools: true,
};

const SUGGESTIONS = [
  'Pesquisa na web o preço atual do dólar e me diz em reais com detalhe.',
  'Me explica o que esse erro significa e manda o fix pronto.',
  'Baixa o JSON de https://api.github.com/repos/nodejs/node e me diz a última versão publicada.',
  'Calcula 17% de 4.380 e me mostra o resultado.',
];

const TOOL_LABELS: Record<string, string> = {
  web_search: 'Busca web',
  http_request: 'HTTP',
  run_javascript: 'JavaScript',
  calculate: 'Cálculo',
  current_time: 'Data/hora',
};

function uid(): string {
  return `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...defaultSettings };
    const parsed = JSON.parse(raw);
    return {
      systemPrompt:
        typeof parsed.systemPrompt === 'string' && parsed.systemPrompt.trim()
          ? parsed.systemPrompt
          : defaultSettings.systemPrompt,
      model: typeof parsed.model === 'string' ? parsed.model : defaultSettings.model,
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : defaultSettings.baseUrl,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      temperature:
        typeof parsed.temperature === 'number' && parsed.temperature >= 0 && parsed.temperature <= 2
          ? parsed.temperature
          : defaultSettings.temperature,
      tools: parsed.tools !== false,
    };
  } catch {
    return { ...defaultSettings };
  }
}

function loadConversations(): Conversation[] {
  try {
    const raw = localStorage.getItem(CONVERSATIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
      .map((c) => ({
        id: c.id,
        title: typeof c.title === 'string' ? c.title : 'Conversa',
        createdAt: typeof c.createdAt === 'number' ? c.createdAt : Date.now(),
        messages: c.messages
          .filter((m: Partial<ChatMessage>) => m && (m.role === 'user' || m.role === 'assistant'))
          .map((m: ChatMessage) => ({
            id: typeof m.id === 'string' ? m.id : uid(),
            role: m.role,
            content: typeof m.content === 'string' ? m.content : '',
            error: m.error === true,
            streaming: false,
            tools: Array.isArray(m.tools)
              ? m.tools
                  .filter((t) => t && typeof t.id === 'string' && typeof t.name === 'string')
                  .map((t) => ({
                    id: t.id,
                    name: t.name,
                    args: t.args && typeof t.args === 'object' && !Array.isArray(t.args) ? t.args : {},
                    status: t.status === 'error' ? ('error' as const) : ('done' as const),
                    summary: typeof t.summary === 'string' ? t.summary : '',
                  }))
              : [],
          })),
      }));
  } catch {
    return [];
  }
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [conversations, setConversations] = useState<Conversation[]>(() => loadConversations());
  const [activeId, setActiveId] = useState<string | null>(() => localStorage.getItem(ACTIVE_KEY));
  const [health, setHealth] = useState<Health | null>(null);
  const [busy, setBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(conversations));
  }, [conversations]);

  useEffect(() => {
    if (activeId) localStorage.setItem(ACTIVE_KEY, activeId);
    else localStorage.removeItem(ACTIVE_KEY);
  }, [activeId]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/health')
      .then((res) => res.json())
      .then((data: Health) => {
        if (!cancelled) setHealth(data);
      })
      .catch(() => {
        /* health é opcional */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? null,
    [conversations, activeId],
  );

  const messages = activeConversation?.messages ?? [];
  const lastMessage = messages[messages.length - 1];
  const hasKey = Boolean(settings.apiKey.trim()) || Boolean(health?.envKeyPresent);
  const usingFree = !hasKey && Boolean(health?.freeMode);
  const activeModel = usingFree
    ? health?.provider.model || 'openai-fast'
    : settings.model.trim() || health?.provider.model || DEFAULT_MODEL;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeId, lastMessage?.content, lastMessage?.tools?.length, messages.length]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 180)}px`;
  }, [draft]);

  const patchConversation = useCallback((id: string, updater: (c: Conversation) => Conversation) => {
    setConversations((prev) => prev.map((c) => (c.id === id ? updater(c) : c)));
  }, []);

  const newChat = useCallback(() => {
    if (abortRef.current) abortRef.current.abort();
    setActiveId(null);
    setDraft('');
    setSidebarOpen(false);
    textareaRef.current?.focus();
  }, []);

  const selectConversation = useCallback(
    (id: string) => {
      if (abortRef.current) abortRef.current.abort();
      setActiveId(id);
      setSidebarOpen(false);
    },
    [],
  );

  const deleteConversation = useCallback(
    (id: string) => {
      if (activeId === id && abortRef.current) abortRef.current.abort();
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeId === id) setActiveId(null);
    },
    [activeId],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const copyText = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
  }, []);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy) return;

      const s = settings;
      const existing = conversations.find((c) => c.id === activeId) ?? null;
      const prior = existing
        ? existing.messages.filter((m) => !m.error && m.content.trim() && m.role === 'user')
        : [];
      const priorAssistant = existing
        ? existing.messages.filter((m) => !m.error && m.content.trim() && m.role === 'assistant')
        : [];

      const orderedHistory: { role: Role; content: string }[] = [];
      if (existing) {
        for (const m of existing.messages) {
          if (m.error || !m.content.trim() || m.streaming) continue;
          orderedHistory.push({ role: m.role, content: m.content });
        }
      }
      orderedHistory.push({ role: 'user', content: text });
      void prior;
      void priorAssistant;

      const convId = existing ? existing.id : uid();
      const userMessage: ChatMessage = { id: uid(), role: 'user', content: text };
      const assistantId = uid();
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        streaming: true,
        tools: [],
      };

      setDraft('');
      if (existing) {
        patchConversation(existing.id, (c) => ({
          ...c,
          messages: [...c.messages, userMessage, assistantMessage],
        }));
      } else {
        const conv: Conversation = {
          id: convId,
          title: text.replace(/\s+/g, ' ').slice(0, 48),
          createdAt: Date.now(),
          messages: [userMessage, assistantMessage],
        };
        setConversations((prev) => [conv, ...prev]);
        setActiveId(convId);
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);

      const appendDelta = (delta: string) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantId ? { ...m, content: m.content + delta, notice: undefined } : m,
                  ),
                }
              : c,
          ),
        );
      };

      const finishWithError = (message: string) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantId
                      ? { ...m, streaming: false, error: true, content: message }
                      : m,
                  ),
                }
              : c,
          ),
        );
      };

      const finishOk = () => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantId
                      ? {
                          ...m,
                          streaming: false,
                          notice: undefined,
                          tools: (m.tools ?? []).map((t) =>
                            t.status === 'running' ? { ...t, status: 'done' as const } : t,
                          ),
                        }
                      : m,
                  ),
                }
              : c,
          ),
        );
      };

      const patchTools = (updater: (steps: ToolStep[]) => ToolStep[]) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantId ? { ...m, tools: updater(m.tools ?? []) } : m,
                  ),
                }
              : c,
          ),
        );
      };

      const setNotice = (text: string) => {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantId ? { ...m, notice: text } : m,
                  ),
                }
              : c,
          ),
        );
      };

      try {
        await streamChat(
          {
            messages: orderedHistory,
            settings: {
              systemPrompt: s.systemPrompt,
              model: s.model.trim(),
              baseUrl: s.baseUrl.trim(),
              apiKey: s.apiKey.trim(),
              temperature: s.temperature,
              tools: s.tools,
            },
          },
          {
            onDelta: appendDelta,
            onError: (_code, message) => finishWithError(message),
            onDone: () => finishOk(),
            onNotice: setNotice,
            onToolCall: (call) => patchTools((steps) => [
              ...steps,
              { id: call.id || uid(), name: call.name, args: call.args, status: 'running', summary: '' },
            ]),
            onToolResult: (result) => patchTools((steps) => {
              let matched = false;
              const next = steps.map((step) => {
                if (!matched && step.id === result.id) {
                  matched = true;
                  return { ...step, status: result.ok ? ('done' as const) : ('error' as const), summary: result.summary };
                }
                return step;
              });
              return next;
            }),
          },
          controller.signal,
        );
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === convId
                ? {
                    ...c,
                    messages: c.messages.map((m) =>
                      m.id === assistantId
                        ? { ...m, streaming: false, content: m.content || '(interrompido)' }
                        : m,
                    ),
                  }
                : c,
            ),
          );
        } else {
          finishWithError('Não consegui falar com o servidor do app. Verifique se ele está no ar e tente de novo.');
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy(false);
      }
    },
    [activeId, busy, conversations, patchConversation, settings],
  );

  const onComposerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void send(draft);
      }
    },
    [draft, send],
  );

  const saveSettings = useCallback((next: Settings) => {
    setSettings({
      systemPrompt: next.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
      model: next.model.trim(),
      baseUrl: next.baseUrl.trim() || DEFAULT_BASE_URL,
      apiKey: next.apiKey.trim(),
      temperature: next.temperature,
      tools: next.tools !== false,
    });
  }, []);

  return (
    <div className="app">
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="brand">
          <span className="brand-mark">IAI</span>
          <span className="brand-sub">sua IA, suas regras</span>
        </div>

        <button type="button" className="btn primary block" onClick={newChat}>
          + Nova conversa
        </button>

        <div className="conv-list">
          {conversations.length === 0 ? (
            <p className="conv-empty">Nenhuma conversa ainda.</p>
          ) : (
            conversations.map((conv) => (
              <div
                key={conv.id}
                className={`conv-item ${conv.id === activeId ? 'active' : ''}`}
                onClick={() => selectConversation(conv.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') selectConversation(conv.id);
                }}
              >
                <span className="conv-title">{conv.title || 'Conversa'}</span>
                <button
                  type="button"
                  className="conv-del"
                  aria-label="Apagar conversa"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteConversation(conv.id);
                  }}
                >
                  ×
                </button>
              </div>
            ))
          )}
        </div>

        <div className="sidebar-foot">
          <button type="button" className="btn ghost block" onClick={() => setSettingsOpen(true)}>
            ⚙ Configurações
          </button>
        </div>
      </aside>

      {sidebarOpen && <div className="backdrop" onClick={() => setSidebarOpen(false)} />}

      <main className="main">
        <header className="topbar">
          <button
            type="button"
            className="btn icon mobile-only"
            aria-label="Abrir conversas"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            ☰
          </button>
          <div className="topbar-title">{activeConversation?.title || 'Nova conversa'}</div>
          <div className="model-badge" title="Modelo do provedor em uso">
            {activeModel}
          </div>
          <button
            type="button"
            className="btn icon"
            aria-label="Configurações"
            onClick={() => setSettingsOpen(true)}
          >
            ⚙
          </button>
        </header>

        {!hasKey && health?.freeMode && (
          <div className="banner">
            <span>
              Modo gratuito automático: usando <code>{health.provider.model}</code> sem chave de API.
              O provedor público limita a 1 resposta a cada 45s — o app espera e continua sozinho.
            </span>
            <button type="button" className="btn small primary" onClick={() => setSettingsOpen(true)}>
              Usar provedor próprio
            </button>
          </div>
        )}

        <div className="messages" ref={scrollRef}>
          {messages.length === 0 ? (
            <div className="empty">
              <h2>Manda o comando.</h2>
              <p>
                Sua IA responde direto, sem sermão, seguindo a persona que você definiu. O histórico
                fica salvo só neste navegador.
              </p>
              <div className="chips">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="chip"
                    onClick={() => {
                      setDraft(suggestion);
                      textareaRef.current?.focus();
                    }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((message) => (
              <MessageBubble key={message.id} message={message} onCopy={copyText} />
            ))
          )}
        </div>

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onComposerKeyDown}
            placeholder="Escreve o comando… (Enter envia, Shift+Enter quebra linha)"
            rows={1}
            autoFocus
          />
          {busy ? (
            <button type="button" className="btn danger" onClick={stop}>
              Parar
            </button>
          ) : (
            <button type="submit" className="btn primary" disabled={!draft.trim()}>
              Enviar
            </button>
          )}
        </form>
      </main>

      {settingsOpen && (
        <SettingsModal
          settings={settings}
          health={health}
          onSave={saveSettings}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}

function MessageBubble({
  message,
  onCopy,
}: {
  message: ChatMessage;
  onCopy: (text: string) => void;
}) {
  const isUser = message.role === 'user';
  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'} ${message.error ? 'error' : ''}`}>
      <div className="msg-role">{isUser ? 'Você' : 'IAI'}</div>
      {!isUser && message.tools && message.tools.length > 0 && (
        <div className="tool-steps">
          {message.tools.map((step) => (
            <ToolStepView key={step.id} step={step} />
          ))}
        </div>
      )}
      <div className="msg-body">
        {isUser ? (
          <p className="plain">{message.content}</p>
        ) : message.content ? (
          <div className="md">{renderMarkdown(message.content)}</div>
        ) : (
          <span className="typing">
            {message.streaming
              ? message.notice
                ? message.notice
                : message.tools?.some((t) => t.status === 'running')
                  ? 'usando ferramenta…'
                  : 'pensando…'
              : ''}
          </span>
        )}
        {message.streaming && message.content ? <span className="caret">▍</span> : null}
      </div>
      {message.content && !message.streaming && (
        <button type="button" className="copy" onClick={() => onCopy(message.content)}>
          copiar
        </button>
      )}
    </div>
  );
}

function previewArgs(args?: Record<string, unknown>): string {
  if (!args) return '';
  const keys = Object.keys(args);
  if (keys.length === 0) return '';
  const value = args[keys[0]];
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

function ToolStepView({ step }: { step: ToolStep }) {
  const icon = step.status === 'running' ? '…' : step.status === 'error' ? '✗' : '✓';
  const argsText = previewArgs(step.args);
  return (
    <div className={`tool-step ${step.status}`} title={step.summary || ''}>
      <span className="tool-icon">{icon}</span>
      <span className="tool-name">{TOOL_LABELS[step.name] ?? step.name}</span>
      {argsText && <span className="tool-args">{argsText}</span>}
      {step.summary && <span className="tool-summary">{step.summary}</span>}
    </div>
  );
}

function SettingsModal({
  settings,
  health,
  onSave,
  onClose,
}: {
  settings: Settings;
  health: Health | null;
  onSave: (next: Settings) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Settings>({ ...settings });

  const field = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label="Configurações">
        <div className="modal-head">
          <h2>Configurações</h2>
          <button type="button" className="btn icon" aria-label="Fechar" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="modal-body">
          <label className="field">
            <span className="field-label">Persona e instruções (mensagem de sistema)</span>
            <textarea
              rows={10}
              value={draft.systemPrompt}
              onChange={(event) => field('systemPrompt', event.target.value)}
            />
            <span className="field-hint">
              Vai em toda conversa como instrução do seu assistente. O provedor do modelo ainda
              aplica as próprias políticas — o que o app controla é a camada de instruções, e ela é
              toda sua.{' '}
              <button
                type="button"
                className="link"
                onClick={() => field('systemPrompt', DEFAULT_SYSTEM_PROMPT)}
              >
                restaurar padrão
              </button>
            </span>
          </label>

          <div className="field-row">
            <label className="field">
              <span className="field-label">Modelo</span>
              <input
                type="text"
                value={draft.model}
                placeholder={DEFAULT_MODEL}
                onChange={(event) => field('model', event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Temperatura ({draft.temperature.toFixed(1)})</span>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={draft.temperature}
                onChange={(event) => field('temperature', Number(event.target.value))}
              />
            </label>
          </div>

          <label className="field toggle-field">
            <input
              type="checkbox"
              checked={draft.tools}
              onChange={(event) => field('tools', event.target.checked)}
            />
            <span>
              <span className="field-label">Ferramentas da IA</span>
              <span className="field-hint">
                Liga as ferramentas do servidor: busca web, requisição HTTP, execução de JavaScript,
                calculadora e data/hora. A IA escolhe e executa sozinha, inclusive em sequência.
              </span>
            </span>
          </label>

          <label className="field">
            <span className="field-label">URL base do provedor (compatível com OpenAI)</span>
            <input
              type="text"
              value={draft.baseUrl}
              placeholder={DEFAULT_BASE_URL}
              onChange={(event) => field('baseUrl', event.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">
              Chave de API {health?.envKeyPresent ? '(já configurada nas variáveis de ambiente)' : ''}
            </span>
            <input
              type="password"
              value={draft.apiKey}
              placeholder={health?.envKeyPresent ? 'opcional — env já configurada' : 'sk-…'}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => field('apiKey', event.target.value)}
            />
            <span className="field-hint">
              Opcional: sem chave, o app usa automaticamente o provedor público gratuito
              (Pollinations, modelo <code>openai-fast</code>), que suporta todas as ferramentas e
              espera sozinho quando o limite gratuito pede pausa. A chave fica salva apenas neste
              navegador e é enviada só para o servidor deste app. Se <code>LLM_API_KEY</code> estiver
              nas variáveis de ambiente, pode deixar em branco.
            </span>
          </label>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              onSave(draft);
              onClose();
            }}
          >
            Salvar
          </button>
        </div>
      </div>
    </div>
  );
}
