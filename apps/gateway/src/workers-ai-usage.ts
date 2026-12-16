/**
 * Token counts reported by the Cloudflare Workers AI binding (`env.AI.run`).
 *
 * Non-streaming text generation returns an object. Native models use
 * `{ response, tool_calls, usage }`; OpenAI-compatible models use
 * `{ choices, usage }`. `usage` is optional and, when present, carries
 * `prompt_tokens`, `completion_tokens`, and `total_tokens`.
 * Prefix-cache reads are `usage.prompt_tokens_details.cached_tokens`, and
 * `prompt_tokens` already includes those cached tokens (OpenAI convention).
 *
 * `stream: true` returns an SSE ReadableStream. A native stream ends with a
 * chunk whose `usage` is populated, sometimes followed by an all-zero
 * terminator (`prompt_tokens` / `completion_tokens` / `total_tokens` all 0)
 * and then `data: [DONE]`. OpenAI-style streams put usage on a final chunk
 * when the request sets `stream_options.include_usage`.
 * Counts that are absent stay 0 — nothing is inferred from `total_tokens`.
 */

export interface WorkersAiTokenUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export function emptyWorkersAiUsage(): WorkersAiTokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
}

/** Ask OpenAI-compatible streams for a final usage chunk without dropping a caller's other stream options. */
export function workersAiRunInputs(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (record.stream !== true) return body;
  const existing =
    record.stream_options && typeof record.stream_options === 'object' && !Array.isArray(record.stream_options)
      ? (record.stream_options as Record<string, unknown>)
      : {};
  return {
    ...record,
    stream_options: { include_usage: true, ...existing },
  };
}

export function isWorkersAiEventStream(result: unknown): result is ReadableStream<Uint8Array> {
  if (!result || typeof result !== 'object') return false;
  if (typeof ReadableStream !== 'undefined' && result instanceof ReadableStream) return true;
  const maybe = result as { getReader?: unknown; tee?: unknown };
  return typeof maybe.getReader === 'function' && typeof maybe.tee === 'function';
}

/** Usage from a non-streaming binding result. A missing or all-zero `usage` stays zero. */
export function usageFromWorkersAiResult(result: unknown): WorkersAiTokenUsage {
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed.startsWith('{')) return emptyWorkersAiUsage();
    try {
      return usageFromWorkersAiResult(JSON.parse(trimmed));
    } catch {
      return emptyWorkersAiUsage();
    }
  }
  if (!result || typeof result !== 'object' || isWorkersAiEventStream(result)) return emptyWorkersAiUsage();
  const usage = (result as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object' || isAllZeroUsage(usage)) return emptyWorkersAiUsage();
  return snapshotUsage(usage);
}

export async function readWorkersAiEventStream(stream: ReadableStream<Uint8Array>): Promise<{
  usage: WorkersAiTokenUsage;
  responseContent: string;
}> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = emptyWorkersAiUsage();
  let responseContent = '';

  const consume = (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const applied = applySseLine(line, responseContent);
      responseContent = applied.responseContent;
      if (applied.usage) usage = applied.usage;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      consume(decoder.decode(value, { stream: true }));
    }
    consume(decoder.decode());
    if (buffer.trim()) {
      const applied = applySseLine(buffer, responseContent);
      responseContent = applied.responseContent;
      if (applied.usage) usage = applied.usage;
    }
  } catch {
    // Keep usage already seen. A failed read must not invent tokens.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The lock is already released when the stream closed cleanly.
    }
  }

  return { usage, responseContent };
}

function applySseLine(
  line: string,
  responseContent: string
): { usage?: WorkersAiTokenUsage; responseContent: string } {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return { responseContent };
  const dataStr = trimmed.replace(/^data:\s*/, '');
  if (!dataStr || dataStr === '[DONE]') return { responseContent };

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataStr);
  } catch {
    return { responseContent };
  }
  if (!parsed || typeof parsed !== 'object') return { responseContent };

  const record = parsed as Record<string, unknown>;
  let nextContent = responseContent;
  const text = sseText(record);
  if (text && nextContent.length < 50000) {
    nextContent = (nextContent + text).slice(0, 50000);
  }

  const usageObj = record.usage;
  if (!usageObj || typeof usageObj !== 'object' || isAllZeroUsage(usageObj)) {
    return { responseContent: nextContent };
  }
  return { usage: snapshotUsage(usageObj), responseContent: nextContent };
}

function sseText(parsed: Record<string, unknown>): string {
  if (typeof parsed.response === 'string') return parsed.response;
  const choices = parsed.choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== 'object') return '';
  const delta = (choices[0] as { delta?: { content?: unknown } }).delta;
  return typeof delta?.content === 'string' ? delta.content : '';
}

function snapshotUsage(usage: object): WorkersAiTokenUsage {
  const record = usage as Record<string, unknown>;
  return {
    promptTokens: finiteToken(record.prompt_tokens ?? record.input_tokens),
    completionTokens: finiteToken(record.completion_tokens ?? record.output_tokens),
    cacheReadInputTokens: readCachedTokens(record),
    cacheCreationInputTokens: finiteToken(record.cache_creation_input_tokens),
  };
}

/** True for the zero-valued SSE terminator some native Workers AI streams emit after the real usage chunk. */
function isAllZeroUsage(usage: object): boolean {
  const record = usage as Record<string, unknown>;
  const promptTokens = finiteToken(record.prompt_tokens ?? record.input_tokens);
  const completionTokens = finiteToken(record.completion_tokens ?? record.output_tokens);
  const cacheReadInputTokens = readCachedTokens(record);
  const cacheCreationInputTokens = finiteToken(record.cache_creation_input_tokens);
  const totalTokens =
    record.total_tokens === undefined || record.total_tokens === null
      ? promptTokens + completionTokens
      : finiteToken(record.total_tokens);
  return (
    promptTokens === 0 &&
    completionTokens === 0 &&
    cacheReadInputTokens === 0 &&
    cacheCreationInputTokens === 0 &&
    totalTokens === 0
  );
}

function readCachedTokens(record: Record<string, unknown>): number {
  const promptDetails = record.prompt_tokens_details;
  const inputDetails = record.input_tokens_details;
  const cached =
    record.cache_read_input_tokens ??
    (promptDetails && typeof promptDetails === 'object'
      ? (promptDetails as { cached_tokens?: unknown }).cached_tokens
      : undefined) ??
    (inputDetails && typeof inputDetails === 'object'
      ? (inputDetails as { cached_tokens?: unknown }).cached_tokens
      : undefined);
  return finiteToken(cached);
}

function finiteToken(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}
