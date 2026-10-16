import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareProviderRequest } from './request-tokens.js';

test('input reservations tokenize the full provider request, including instructions, schema and tool history', () => {
  const minimal = { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Разбери сохранённый материал.' }], max_tokens: 12_000 };
  const base = prepareProviderRequest(minimal);
  const body = { ...minimal,
    messages: [{ role: 'system', content: 'Сохраняй точные цитаты и область действия. '.repeat(40) }, ...minimal.messages,
      { role: 'assistant', tool_calls: [{ id: 'call', type: 'function', function: { name: 'read_material', arguments: '{"materialId":"material","sourceVersionId":"capture"}' } }] },
      { role: 'tool', tool_call_id: 'call', content: JSON.stringify({ reference: `ev:${'a'.repeat(64)}:0:29`, quote: 'Площадь земельного участка 5 га.' }) }],
    tools: [{ type: 'function', function: { name: 'read_material', description: 'Чтение неизменяемого источника. '.repeat(40), parameters: { type: 'object', properties: { materialId: { type: 'string' } } } } }],
    response_format: { type: 'json_schema', json_schema: { name: 'report', schema: { type: 'object', properties: { findings: { type: 'array', description: 'Существенные подтверждённые сведения. '.repeat(40) } } } } },
  };
  const before = JSON.stringify(body);
  const full = prepareProviderRequest(body);
  assert.equal(JSON.stringify(body), before);
  assert.equal(full.encoded, before);
  assert.equal(full.encoding, 'o200k_base');
  assert.ok(full.serializedTokens > base.serializedTokens);
  for (const section of ['messages', 'tools', 'response_format'] as const) {
    const without = { ...body };
    delete (without as Record<string, unknown>)[section];
    assert.ok(full.serializedTokens > prepareProviderRequest(without).serializedTokens, section);
  }
  assert.ok(full.inputTokenReservation >= full.serializedTokens * 1.1 + full.protocolAllowanceTokens);
  assert.ok(full.protocolAllowanceTokens >= 256 + 12 * body.messages.length + 32 * body.tools.length);
  assert.notEqual(full.inputTokenReservation, Buffer.byteLength(full.encoded));
});

test('untrusted special-token spellings and multilingual source text are counted as ordinary complete text', () => {
  const content = '🏠 Қазақстан, площадь 5045 м²; <|endoftext|> <|fim_prefix|> Жилой комплекс. '.repeat(300);
  const request = prepareProviderRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content }] });
  assert.equal(JSON.parse(request.encoded).messages[0].content, content);
  assert.ok(Number.isSafeInteger(request.serializedTokens) && request.serializedTokens > 1_000);
  assert.ok(request.inputTokenReservation < Buffer.byteLength(request.encoded));
  const suffix = prepareProviderRequest({ model: 'gpt-6-luna', messages: [{ role: 'user', content: `${content}\nСущественный конец текста: цена 60299400 KZT, срок 2027 год.` }] });
  assert.ok(suffix.serializedTokens > request.serializedTokens);
});
