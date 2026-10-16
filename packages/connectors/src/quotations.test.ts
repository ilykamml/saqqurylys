import assert from 'node:assert/strict';
import test from 'node:test';
import { matchSourceTarget } from './entity-match.js';
import { publicAttributedQuotation } from './quotations.js';
import type { Provenance } from './types.js';

const sourceUrl = 'https://example.org/news/project-check';
const target = { projectId: 'quotation-project', projectName: 'PARK LINE', city: 'Усть-Каменогорск' };
const statement = 'В Усть-Каменогорске проверили ЖК «PARK LINE»';
const namesake = 'В селе Кедровое открылся эко-отель «PARK LINE».';
const text = `${namesake}\n\n${statement}; результаты опубликуют позднее.\n\nРедакция продолжает следить за строительными проектами региона. Встреча с представителями отрасли прошла на прошлой неделе. Участники обсудили работу строительной техники, благоустройство дворов, транспортное обслуживание и доступность общественных пространств. Отдельная часть обсуждения была посвящена ремонту существующих улиц и развитию городской инфраструктуры.`;

function quotation(evidence: Provenance[]) {
  return publicAttributedQuotation({ text, target, sourceUrl, title: 'Проверка строительства', authors: ['Тестовая редакция'], evidence });
}

test('a scoped housing clause remains quotable without admitting an adjacent namesake hotel', () => {
  const identity = matchSourceTarget(text, target, sourceUrl, 'publication');
  assert.equal(identity.status, 'matched');
  const result = quotation(identity.evidence)!;
  assert.equal(result.text, statement);
  const provenance = result.provenance as Provenance[];
  assert.deepEqual(provenance, [{ sourceUrl, locator: `text:offset:${text.indexOf(statement)}-${text.indexOf(statement) + statement.length}`, quote: statement }]);
});

test('a quotation rejects a mismatched source URL or forged source offsets', () => {
  const start = text.indexOf(statement);
  assert.equal(quotation([{ sourceUrl: 'https://other.example/news', locator: `text:offset:${start}-${start + statement.length}`, quote: statement }]), undefined);
  assert.equal(quotation([{ sourceUrl, locator: `text:offset:0-${statement.length}`, quote: statement }]), undefined);
});
