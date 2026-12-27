export interface ToolCallEvent {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent {
  id: string;
  name: string;
  ok: boolean;
  summary: string;
}

export interface StreamHandlers {
  onDelta: (text: string) => void;
  onError: (code: string, message: string) => void;
  onDone: (usage: unknown) => void;
  onToolCall?: (call: ToolCallEvent) => void;
  onToolResult?: (result: ToolResultEvent) => void;
  onNotice?: (text: string) => void;
}

/**
 * Envia o histórico para /api/chat e consome o stream SSE do servidor.
 * Lança AbortError se o sinal for cancelado.
 */
export async function streamChat(body: unknown, handlers: StreamHandlers, signal: AbortSignal): Promise<void> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  const contentType = response.headers.get('content-type') ?? '';

  if (!contentType.includes('text/event-stream')) {
    let message = `Falha na requisição (HTTP ${response.status}).`;
    try {
      const payload = await response.json();
      if (typeof payload?.error === 'string' && payload.error) message = payload.error;
    } catch {
      /* sem corpo JSON */
    }
    handlers.onError('http_error', message);
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    handlers.onError('no_body', 'O servidor respondeu sem corpo.');
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;

  while (!finished) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;

      let event: {
        type?: string;
        text?: string;
        code?: string;
        message?: string;
        usage?: unknown;
        id?: string;
        name?: string;
        args?: Record<string, unknown>;
        ok?: boolean;
        summary?: string;
      };
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }

      if (event.type === 'delta' && typeof event.text === 'string') {
        handlers.onDelta(event.text);
      } else if (event.type === 'notice' && typeof event.text === 'string') {
        handlers.onNotice?.(event.text);
      } else if (event.type === 'tool_call' && typeof event.name === 'string') {
        handlers.onToolCall?.({
          id: event.id ?? '',
          name: event.name,
          args: event.args && typeof event.args === 'object' ? event.args : {},
        });
      } else if (event.type === 'tool_result' && typeof event.name === 'string') {
        handlers.onToolResult?.({
          id: event.id ?? '',
          name: event.name,
          ok: event.ok !== false,
          summary: typeof event.summary === 'string' ? event.summary : '',
        });
      } else if (event.type === 'error') {
        handlers.onError(event.code ?? 'error', event.message ?? 'Erro desconhecido do servidor.');
        finished = true;
        break;
      } else if (event.type === 'done') {
        handlers.onDone(event.usage ?? null);
        finished = true;
        break;
      }
    }

    if (finished) {
      try {
        await reader.cancel();
      } catch {
        /* ignora */
      }
    }
  }

  if (!finished) handlers.onDone(null);
}
