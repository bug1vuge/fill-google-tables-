import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MemoryStore } from '../src/core/util/cache';
import { FatalError } from '../src/core/util/errors';
import { guessMapping } from '../src/core/llm/plan';
import { mockClient } from './helpers';

const schema = z.object({ value: z.number() });
const call = (client: ReturnType<typeof mockClient>['client'], content = 'q') =>
  client.callTool({
    model: 'm',
    system: 's',
    content,
    toolName: 't',
    toolDescription: 'd',
    schema,
    maxTokens: 100,
    cacheScope: 'test',
  });

describe('ClaudeClient.callTool', () => {
  it('forces the tool and validates its input', async () => {
    const { client, requests } = mockClient(() => ({ tool: 't', input: { value: 42 } }));
    await expect(call(client)).resolves.toEqual({ value: 42 });
    expect(requests[0].tool_choice).toEqual({ type: 'tool', name: 't' });
  });

  it('re-asks the model when the payload does not match the schema', async () => {
    const { client, requests } = mockClient((_r, i) => ({
      tool: 't',
      input: i === 0 ? { value: 'oops' } : { value: 1 },
    }));
    await expect(call(client)).resolves.toEqual({ value: 1 });
    expect(JSON.stringify(requests[1].messages)).toContain('не прошёл проверку схемы');
  });

  it('retries transient API errors (429/529)', async () => {
    const { client, calls } = mockClient((_r, i) =>
      i < 2
        ? { status: i === 0 ? 429 : 529, error: { type: 'overloaded_error', message: 'busy' } }
        : { tool: 't', input: { value: 7 } },
    );
    await expect(call(client)).resolves.toEqual({ value: 7 });
    expect(calls()).toBe(3);
  });

  it('caches results so repeated runs are free', async () => {
    const cache = new MemoryStore();
    const a = mockClient(() => ({ tool: 't', input: { value: 5 } }), { cache });
    await call(a.client);
    const b = mockClient(() => ({ tool: 't', input: { value: 6 } }), { cache });
    await expect(call(b.client)).resolves.toEqual({ value: 5 });
    expect(b.calls()).toBe(0);
    expect(b.client.usage.cachedHits).toBe(1);
  });

  it('stops everything on an invalid API key', async () => {
    const { client, calls } = mockClient(() => ({
      status: 401,
      error: { type: 'authentication_error', message: 'bad key' },
    }));
    await expect(call(client, 'a')).rejects.toBeInstanceOf(FatalError);
    await expect(call(client, 'b')).rejects.toThrow(/API-ключ/);
    expect(calls()).toBe(1); // the second call never reaches the network
  });

  it('reports exhausted credits as fatal', async () => {
    const { client } = mockClient(() => ({
      status: 400,
      error: { type: 'invalid_request_error', message: 'Your credit balance is too low' },
    }));
    await expect(call(client)).rejects.toThrow(/недостаточно средств/);
  });
});

describe('ClaudeClient.fetchUrl (web fetch tool)', () => {
  it('returns text documents', async () => {
    const { client, requests } = mockClient(() => ({
      stopReason: 'end_turn',
      blocks: [
        { type: 'server_tool_use', id: 'srv1', name: 'web_fetch', input: { url: 'https://h.ru/p' } },
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 'srv1',
          content: {
            type: 'web_fetch_result',
            url: 'https://h.ru/p',
            content: {
              type: 'document',
              source: { type: 'text', media_type: 'text/plain', data: 'B01.001.001 Прием 2 000,00' },
              title: 'Цены',
            },
          },
        },
        { type: 'text', text: 'OK' },
      ],
    }));
    const doc = await client.fetchUrl('https://h.ru/p');
    expect(doc).toMatchObject({ kind: 'text', title: 'Цены', data: 'B01.001.001 Прием 2 000,00' });
    expect(requests[0].tools?.[0]).toMatchObject({ type: 'web_fetch_20250910', name: 'web_fetch' });
    expect(JSON.stringify(requests[0].messages)).toContain('https://h.ru/p');
  });

  it('returns PDFs as base64', async () => {
    const { client } = mockClient(() => ({
      stopReason: 'end_turn',
      blocks: [
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 's',
          content: {
            type: 'web_fetch_result',
            url: 'u',
            content: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
          },
        },
      ],
    }));
    await expect(client.fetchUrl('https://h.ru/a.pdf')).resolves.toMatchObject({ kind: 'pdf', data: 'JVBERi0=' });
  });

  it('surfaces fetch errors', async () => {
    const { client } = mockClient(() => ({
      stopReason: 'end_turn',
      blocks: [
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 's',
          content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' },
        },
      ],
    }));
    await expect(client.fetchUrl('https://h.ru/x')).rejects.toThrow(/url_not_accessible/);
  });
});

describe('source → column mapping', () => {
  const columns = [
    { index: 5, header: 'Александровская' },
    { index: 6, header: 'Георгиевская' },
    { index: 7, header: 'Мариинская' },
    { index: 9, header: '26 больница' },
  ];
  it('guesses from file names and document text', () => {
    expect(
      guessMapping(columns, [
        { id: 'a', name: 'прайс.docx', preview: 'СПб ГБУЗ «Городская Мариинская больница»' },
        { id: 'b', name: 'price.xlsx', preview: 'СПб ГБУЗ «Городская больница № 26»' },
        { id: 'c', name: 'Александровская.pdf', preview: 'Прейскурант направления неврологии' },
        { id: 'd', name: 'x.pdf', preview: 'Городская больница Святого Великомученика Георгия' },
        { id: 'e', name: 'unknown.pdf', preview: 'Прейскурант' },
      ]),
    ).toEqual({ a: 7, b: 9, c: 5, d: 6, e: null });
  });
});
