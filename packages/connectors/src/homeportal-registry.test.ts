import assert from 'node:assert/strict';
import test from 'node:test';
import { HomeportalAdapter } from './adapters/homeportal.js';
import { homeportalLookup } from './homeportal-registry.js';
import type { DiscoveryInput, FetchedDocument, HttpClient, SourceAccess } from './types.js';

const checkedAt = '2026-10-17T04:00:00.000Z';
const input: DiscoveryInput = { target: { projectId: 'query-project', projectName: 'ЖК «Проверочный»', city: 'Оскемен' },
  region: { id: 'oskemen', name: 'Усть-Каменогорск', externalIds: { cityId: 73 } }, externalIds: { cityId: 73 } };
const available: SourceAccess = { status: 'available', message: 'OK', checkedAt, httpStatus: 200 };
function document(payload: unknown, status = 200): FetchedDocument {
  return { body: Buffer.from(JSON.stringify(payload)), url: 'https://api.homeportal.kz/api/v1/getobjects?page=1',
    requestedUrl: 'https://api.homeportal.kz/api/v1/getobjects?page=1', fetchedAt: checkedAt, status, contentType: 'application/json', headers: {} };
}
function native(rows: unknown[] = [], total = rows.length, lastPage = 1) {
  return { suceess: 1, message: 'Objects successfully retrieved', data: { objects: { data: rows, total, current_page: 1, last_page: lastPage } } };
}

test('ordinary adapter preserves the real request and original for an explicitly empty applicable registry check', async () => {
  const original = document(native());
  let requests = 0;
  const http: HttpClient = { async request(url, options) {
    requests++;
    assert.equal(url, original.url);
    assert.equal(options?.method, 'POST');
    assert.deepEqual(options?.json, { city_id: 73, search: 'Проверочный', is_paginate: 1 });
    return { access: available, document: original };
  } };
  const result = await new HomeportalAdapter('homeportal-search').discover(input, { http });
  assert.equal(requests, 1);
  assert.equal(result.access.status, 'available');
  assert.deepEqual(result.records, [], 'An empty search does not manufacture a source-published project');
  assert.equal(result.homeportalLookup?.state, 'not_found');
  assert.equal(result.homeportalLookup.document, original);
  assert.equal(result.homeportalLookup.checkedAt, checkedAt);
  assert.equal(result.homeportalLookup.query, 'Проверочный');
  assert.equal(result.homeportalLookup.cityId, '73');
});

test('found requires source-backed exact name and city, not a guarantee product', () => {
  for (const row of [
    { id: 1505, name: 'МЖК «Проверочный»', city_id: 73, authority: 'Разрешение МИО' },
    { id: 1505, name: 'ЖК «Проверочный»', address: 'г. Усть-Каменогорск, ул. Проверочная, 10', authority: 'Разрешение МИО' },
  ]) assert.equal(homeportalLookup(input, available, document(native([row])))?.state, 'found');
  for (const row of [
    { id: 1506, name: 'ЖК «Проверочный»', city_id: 1 },
    { id: 1506, name: 'ЖК «Проверочный»', address: 'г. Алматы, ул. Проверочная, 10' },
    { id: 1506, name: 'ЖК «Проверочный 2»', city_id: 73 },
    { id: 1506, name: 'Другой объект', city_id: 73 },
  ]) assert.equal(homeportalLookup(input, available, document(native([row])))?.state, 'incomplete');
});

test('failed, blocked, malformed and incomplete checks never become checked-not-found', () => {
  for (const status of ['not_found', 'unavailable', 'error'] as const) {
    assert.equal(homeportalLookup(input, { ...available, status, httpStatus: status === 'not_found' ? 404 : 500 })?.state, 'failed');
  }
  for (const status of ['forbidden', 'rate_limited', 'needs_authentication', 'needs_user_action', 'permission_required'] as const) {
    assert.equal(homeportalLookup(input, { ...available, status })?.state, 'blocked');
  }
  for (const payload of [{}, { success: false, ...native(), suceess: 0 }, { success: true, data: { objects: [] } },
    { success: true, data: { objects: { data: [] } } }, native([], 1, 1), native([], 0, 2)]) {
    assert.notEqual(homeportalLookup(input, available, document(payload))?.state, 'not_found');
  }
  assert.equal(homeportalLookup(input, available)?.state, 'incomplete');
  assert.equal(homeportalLookup(input, available, document(native(), 404))?.state, 'failed');
  assert.equal(homeportalLookup({ ...input, cursor: '2:0' }, available, document(native()))?.state, 'failed', 'A response from another page cannot certify the requested page');
  assert.equal(homeportalLookup(input, available, document(native([], 2, 2)))?.state, 'incomplete');
});

test('unperformed and inapplicable scope is unknown rather than absence', () => {
  const requests: DiscoveryInput[] = [
    { ...input, region: undefined },
    { ...input, externalIds: { cityId: 1 } },
    { ...input, query: 'Другой объект' },
    { ...input, target: { ...input.target, city: 'Алматы' } },
    { ...input, externalIds: { objectId: 1505, cityId: 73 } },
  ];
  for (const request of requests) assert.equal(homeportalLookup(request, available, document(native()))?.state, 'not_checked');
  assert.equal(homeportalLookup({}, available), undefined);
  for (const status of ['needs_configuration', 'no_coverage', 'unsupported'] as const) {
    assert.equal(homeportalLookup(input, { ...available, status })?.state, 'not_checked');
  }
});
