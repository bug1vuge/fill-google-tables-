import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { createLimiter, withRetry } from '../util/async';
import type { KeyValueStore } from '../util/cache';
import {
  CancelledError,
  FatalError,
  InvalidModelOutputError,
  TruncatedOutputError,
  errorMessage,
  isAbortError,
} from '../util/errors';
import { sha256, stableStringify } from '../util/hash';

export interface LlmSettings {
  apiKey: string;
  /** Optional proxy / gateway URL (must be Anthropic-compatible). */
  baseURL?: string;
  models: { extract: string; match: string; plan: string; verify?: string };
  maxConcurrency: number;
  /** Version of the web fetch server tool; see docs for newer versions. */
  webFetchTool?: string;
}

/**
 * Haiku everywhere keeps a full run at roughly $1. Matching quality on subtle
 * service variants is higher with Sonnet — switch the `match` model in settings.
 */
export const DEFAULT_MODELS = {
  extract: 'claude-haiku-5-5',
  match: 'claude-haiku-5-5',
  plan: 'claude-haiku-5-5',
  verify: 'claude-haiku-5-5',
} as const;

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  requests: number;
  cachedHits: number;
}

export interface ToolCallRequest<S extends z.ZodType> {
  model: string;
  system: string;
  /** User content: plain text or content blocks (images, documents). */
  content: string | Anthropic.ContentBlockParam[];
  toolName: string;
  toolDescription: string;
  schema: S;
  maxTokens: number;
  /** Extra data that must be part of the cache key (prompt version etc.). */
  cacheScope: string;
  signal?: AbortSignal;
}

export interface FetchedDocument {
  url: string;
  title?: string;
  kind: 'text' | 'pdf';
  /** Text content or base64-encoded PDF. */
  data: string;
}

const PROMPT_CACHE_MIN = 3000; // characters; short system prompts are not worth caching

/**
 * Thin, defensive wrapper around the Anthropic SDK.
 *
 * - bounded concurrency shared by the whole run;
 * - transport-level retries with backoff (SDK) + schema-level retries (here);
 * - fatal errors (bad key, no credits, permission) stop the run immediately;
 * - results of successful calls are cached by content hash (resume after crash).
 */
export class ClaudeClient {
  private sdk: Anthropic;
  private limit: ReturnType<typeof createLimiter>;
  readonly usage: UsageStats = { inputTokens: 0, outputTokens: 0, requests: 0, cachedHits: 0 };
  private fatal: FatalError | null = null;

  constructor(
    readonly settings: LlmSettings,
    private cache: KeyValueStore,
    private hooks: {
      onUsage?: (u: UsageStats) => void;
      onRetry?: (msg: string) => void;
      /** Custom fetch (tests, corporate environments). */
      fetch?: typeof globalThis.fetch;
    } = {},
  ) {
    if (!settings.apiKey.trim()) throw new FatalError('Не указан API-ключ Anthropic', 'no_api_key');
    this.sdk = new Anthropic({
      apiKey: settings.apiKey.trim(),
      baseURL: settings.baseURL?.trim() || undefined,
      dangerouslyAllowBrowser: true,
      maxRetries: 6,
      timeout: 10 * 60 * 1000,
      ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
    });
    this.limit = createLimiter(Math.max(1, settings.maxConcurrency));
  }

  /** Cheap request to validate the key and model names before a long run. */
  async ping(model: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.sdk.messages.create(
        { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] },
        { signal, maxRetries: 2 },
      );
    } catch (e) {
      throw this.classify(e) ?? e;
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const ids: string[] = [];
    for await (const m of this.sdk.models.list({ limit: 100 }, { signal })) ids.push(m.id);
    return ids;
  }

  /**
   * Forces the model to answer through a single tool whose input is validated with zod.
   * Invalid payloads are retried with the validation error fed back to the model.
   */
  async callTool<S extends z.ZodType>(req: ToolCallRequest<S>): Promise<z.infer<S>> {
    const key = await sha256(
      stableStringify({ v: 1, scope: req.cacheScope, model: req.model, system: req.system, content: req.content }),
    );
    const cached = await this.cache.get<z.infer<S>>(`llm:${key}`);
    if (cached !== undefined) {
      this.usage.cachedHits++;
      this.hooks.onUsage?.(this.usage);
      return cached;
    }

    const inputSchema = z.toJSONSchema(req.schema, { target: 'draft-7' }) as Anthropic.Tool.InputSchema;
    delete (inputSchema as Record<string, unknown>)['$schema'];

    let lastValidationError: string | null = null;
    const result = await withRetry(
      async (attempt) => {
        const messages: Anthropic.MessageParam[] = [{ role: 'user', content: req.content }];
        if (attempt > 0 && lastValidationError) {
          messages[0] = {
            role: 'user',
            content: [
              ...(typeof req.content === 'string' ? [{ type: 'text' as const, text: req.content }] : req.content),
              {
                type: 'text',
                text: `Предыдущий ответ не прошёл проверку схемы: ${lastValidationError}. Верни корректные данные через инструмент ${req.toolName}.`,
              },
            ],
          };
        }
        const msg = await this.request(
          {
            model: req.model,
            max_tokens: req.maxTokens,
            system:
              req.system.length >= PROMPT_CACHE_MIN
                ? [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }]
                : req.system,
            messages,
            tools: [{ name: req.toolName, description: req.toolDescription, input_schema: inputSchema }],
            tool_choice: { type: 'tool', name: req.toolName },
          },
          req.signal,
        );
        if (msg.stop_reason === 'max_tokens') throw new TruncatedOutputError();
        const block = msg.content.find(
          (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === req.toolName,
        );
        if (!block) throw new InvalidModelOutputError('нет вызова инструмента');
        const parsed = req.schema.safeParse(block.input);
        if (!parsed.success) {
          lastValidationError = parsed.error.issues
            .slice(0, 5)
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; ');
          throw new InvalidModelOutputError(lastValidationError);
        }
        return parsed.data;
      },
      {
        retries: 2,
        signal: req.signal,
        shouldRetry: (e) => e instanceof InvalidModelOutputError,
        onRetry: (e) => this.hooks.onRetry?.(`Повтор запроса к модели: ${errorMessage(e)}`),
      },
    );
    await this.cache.set(`llm:${key}`, result);
    return result;
  }

  /**
   * Downloads a URL through Claude's server-side web fetch tool. This bypasses
   * browser CORS restrictions and works for HTML pages and PDFs.
   */
  async fetchUrl(url: string, signal?: AbortSignal): Promise<FetchedDocument> {
    const key = `fetch:${await sha256(url)}:${new Date().toISOString().slice(0, 10)}`;
    const cached = await this.cache.get<FetchedDocument>(key);
    if (cached) return cached;

    const msg = await this.request(
      {
        model: this.settings.models.extract,
        max_tokens: 256,
        system:
          'Ты загрузчик документов. Получи документ по ссылке пользователя инструментом web_fetch ровно один раз и ответь одним словом "OK". Ничего не пересказывай.',
        messages: [{ role: 'user', content: `Загрузи документ: ${url}` }],
        tools: [
          {
            type: this.settings.webFetchTool ?? 'web_fetch_20250910',
            name: 'web_fetch',
            max_uses: 2,
            max_content_tokens: 150_000,
          } as unknown as Anthropic.ToolUnion,
        ],
      },
      signal,
    );

    let lastError = 'модель не выполнила загрузку';
    for (const block of msg.content as unknown as Array<Record<string, unknown>>) {
      if (block.type !== 'web_fetch_tool_result') continue;
      const content = block.content as Record<string, unknown>;
      if (content.type !== 'web_fetch_result') {
        lastError = `ошибка загрузки: ${String(content.error_code ?? content.type)}`;
        continue;
      }
      const doc = content.content as { source?: { type: string; media_type?: string; data: string }; title?: string };
      if (!doc?.source?.data) continue;
      const result: FetchedDocument = {
        url: String(content.url ?? url),
        title: doc.title,
        kind: doc.source.type === 'base64' && doc.source.media_type === 'application/pdf' ? 'pdf' : 'text',
        data: doc.source.data,
      };
      await this.cache.set(key, result);
      return result;
    }
    throw new Error(`Не удалось загрузить ${url}: ${lastError}`);
  }

  private async request(
    params: Anthropic.MessageCreateParamsNonStreaming,
    signal?: AbortSignal,
  ): Promise<Anthropic.Message> {
    return this.limit(async () => {
      if (this.fatal) throw this.fatal;
      try {
        const msg = await this.sdk.messages.create(params, { signal });
        this.usage.requests++;
        this.usage.inputTokens +=
          msg.usage.input_tokens +
          (msg.usage.cache_read_input_tokens ?? 0) +
          (msg.usage.cache_creation_input_tokens ?? 0);
        this.usage.outputTokens += msg.usage.output_tokens;
        this.hooks.onUsage?.(this.usage);
        return msg;
      } catch (e) {
        if (isAbortError(e) || signal?.aborted) throw new CancelledError();
        const fatal = this.classify(e);
        if (fatal) {
          // A disabled web fetch only breaks URL sources, not the whole run.
          if (fatal.code !== 'web_fetch_disabled') this.fatal = fatal;
          throw fatal;
        }
        throw e;
      }
    }, signal);
  }

  /** Maps SDK errors that make any further request pointless to FatalError. */
  private classify(e: unknown): FatalError | null {
    if (e instanceof Anthropic.AuthenticationError)
      return new FatalError('Неверный API-ключ Anthropic (401). Проверьте ключ в настройках.', 'auth', { cause: e });
    if (e instanceof Anthropic.PermissionDeniedError)
      return new FatalError('Нет доступа к API (403). Проверьте права ключа и организации.', 'permission', {
        cause: e,
      });
    if (e instanceof Anthropic.NotFoundError)
      return new FatalError(`Модель не найдена (404). Проверьте название модели: ${errorMessage(e)}`, 'model', {
        cause: e,
      });
    if (e instanceof Anthropic.BadRequestError && /credit balance|billing/i.test(e.message))
      return new FatalError('На счёте Anthropic недостаточно средств.', 'billing', { cause: e });
    if (e instanceof Anthropic.BadRequestError && /web.?fetch.*(not enabled|disabled)/i.test(e.message))
      return new FatalError(
        'В организации Anthropic выключен инструмент web fetch — включите его в Console → Settings → Capabilities или загрузите файл вручную.',
        'web_fetch_disabled',
        { cause: e },
      );
    return null;
  }
}
