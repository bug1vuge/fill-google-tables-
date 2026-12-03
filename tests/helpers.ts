import { ClaudeClient } from '../src/core/llm/client';
import { MemoryStore, type KeyValueStore } from '../src/core/util/cache';

export interface MockRequest {
  model: string;
  system?: unknown;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ name: string; type?: string }>;
  tool_choice?: unknown;
}

export type MockReply =
  | { tool: string; input: unknown; stopReason?: string }
  | { blocks: unknown[]; stopReason?: string }
  | { status: number; error: { type: string; message: string } };

/** Plain text of the first user message (string or text blocks). */
export function userText(req: MockRequest): string {
  const c = req.messages[0].content;
  if (typeof c === 'string') return c;
  return (c as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join('\n');
}

/**
 * Creates a ClaudeClient whose HTTP layer is replaced by `handler`.
 * Lets tests exercise the real SDK + retry + validation code paths offline.
 */
export function mockClient(
  handler: (req: MockRequest, callIndex: number) => MockReply | Promise<MockReply>,
  opts: { cache?: KeyValueStore; concurrency?: number } = {},
) {
  let calls = 0;
  const requests: MockRequest[] = [];
  const fetchImpl = async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as MockRequest;
    requests.push(req);
    const reply = await handler(req, calls++);
    if ('status' in reply)
      return new Response(JSON.stringify({ type: 'error', error: reply.error }), {
        status: reply.status,
        headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
      });
    const content =
      'tool' in reply
        ? [{ type: 'tool_use', id: `toolu_${calls}`, name: reply.tool, input: reply.input }]
        : reply.blocks;
    return new Response(
      JSON.stringify({
        id: `msg_${calls}`,
        type: 'message',
        role: 'assistant',
        model: req.model,
        content,
        stop_reason: reply.stopReason ?? 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const client = new ClaudeClient(
    {
      apiKey: 'sk-test',
      models: { extract: 'model-extract', match: 'model-match', plan: 'model-plan' },
      maxConcurrency: opts.concurrency ?? 4,
    },
    opts.cache ?? new MemoryStore(),
    { fetch: fetchImpl as unknown as typeof fetch },
  );
  return { client, requests, calls: () => calls };
}
