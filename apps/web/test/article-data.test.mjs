import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createStaticReader } from '../src/article-data.ts';

function fixture(top = 49) {
  const items = Array.from({ length: top - 23 }, (_, offset) => {
    const id = top - offset;
    return { id, categories: id % 2 ? ['AI', 'Products'] : ['Technology'] };
  });
  const blocks = {};
  const files = {};
  for (const key of [0, 1]) {
    const articles = items.filter(({ id }) => Math.floor((id - 1) / 48) === key)
      .map(item => ({
        ...item, title: 'Tin ' + item.id, canonicalUrl: 'https://example.test/' + item.id,
        summary: null, publishedAt: null, sources: [{ id: 1, name: 'Sample' }],
      })).reverse();
    const body = JSON.stringify(articles);
    files['/data/blocks/' + key + '.json'] = body;
    blocks[key] = { revision: String(top), sha256: createHash('sha256').update(body).digest('hex') };
  }
  files['/data/index.json'] = JSON.stringify({
    schemaVersion: 1, generatedAt: new Date(top * 1000).toISOString(), items, blocks,
  });
  return files;
}

function setup(t) {
  const files = fixture();
  const calls = [];
  const controller = new AbortController();
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    return new Response(files[url], { status: files[url] ? 200 : 404 });
  });
  return { ...createStaticReader(), files, calls, controller, signal: controller.signal, request };
}

test('filters before pagination, orders by index, and loads each block once', async t => {
  const { listArticles, signal, calls } = setup(t);
  const first = await listArticles(1, 'AI', signal);
  assert.equal(first.totalPages, 2);
  assert.equal(first.items.length, 12);
  assert.deepEqual(first.items.slice(0, 2).map(a => a.id), [49, 47]);
  const secondPage = await listArticles(2, 'AI', signal);
  assert.equal(secondPage.items.length, 1);
  assert.equal(secondPage.items[0].id, 25);
  assert.equal(secondPage.replace, false);
  const other = await listArticles(1, 'Technology', signal);
  assert.equal(other.items[0].id, 48);
  assert.equal(other.replace, true);
  assert.equal(calls.filter(([url]) => url.includes('/blocks/')).length, 2);
  for (const [url, options] of calls) {
    assert.ok(url.startsWith('/data/'));
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.signal, signal);
  }
});

test('direct links load only the correct block and absent IDs are missing', async t => {
  const { readArticle, calls, signal } = setup(t);
  assert.equal((await readArticle('49', signal)).title, 'Tin 49');
  assert.equal(calls[1][0], '/data/blocks/1.json');
  assert.equal((await readArticle('48', signal)).title, 'Tin 48');
  assert.equal(calls[3][0], '/data/blocks/0.json');
  await assert.rejects(readArticle('99', signal), /^Error: missing$/);
  assert.equal(calls.length, 5);
});

test('a deploy between pages replaces all visible rows, even after opening a detail', async t => {
  const { files, listArticles, readArticle, signal } = setup(t);
  await listArticles(1, '', signal);
  Object.assign(files, fixture(50));
  await readArticle('50', signal);
  const next = await listArticles(2, '', signal);
  assert.equal(next.replace, true);
  assert.deepEqual(next.items.map(a => a.id), Array.from({ length: 24 }, (_, i) => 50 - i));
});

test('a stale block retries the index once and never caches corrupt data', async t => {
  const { readArticle, files, signal, calls } = setup(t);
  files['/data/blocks/1.json'] = '[]';
  await assert.rejects(readArticle('49', signal), /^Error: error$/);
  assert.equal(calls.length, 4);
  Object.assign(files, fixture());
  assert.equal((await readArticle('49', signal)).id, 49);
});

test('a new index cannot assign a cached article to a different category', async t => {
  const { listArticles, files, signal } = setup(t);
  await listArticles(1, 'AI', signal);
  const index = JSON.parse(files['/data/index.json']);
  index.generatedAt = new Date(9000).toISOString();
  index.items[0].categories = ['Technology'];
  files['/data/index.json'] = JSON.stringify(index);
  await assert.rejects(listArticles(1, 'Technology', signal), /^Error: error$/);
});

test('recovers when a new block arrives before the new index', async t => {
  const { readArticle, files, signal, request } = setup(t);
  request.mock.mockImplementationOnce(async () => new Response(files['/data/index.json']));
  request.mock.mockImplementationOnce(async () => {
    Object.assign(files, fixture(50));
    return new Response(files['/data/blocks/1.json']);
  }, 1);
  assert.equal((await readArticle('49', signal)).id, 49);
  assert.equal(request.mock.callCount(), 4);
});

test('HTML fallback and HTTP errors allow a manual retry', async t => {
  const { listArticles, readArticle, files, signal } = setup(t);
  files['/data/index.json'] = '<!doctype html>';
  await assert.rejects(listArticles(1, '', signal), /^Error: error$/);
  delete files['/data/index.json'];
  await assert.rejects(readArticle('49', signal), /^Error: error$/);
  Object.assign(files, fixture());
  assert.equal((await listArticles(1, '', signal)).items.length, 12);
});

test('a cancelled read never returns rows or retries', async t => {
  const { readArticle, signal, controller, request } = setup(t);
  request.mock.mockImplementationOnce(async () => {
    controller.abort();
    return new Response(fixture()['/data/index.json']);
  });
  await assert.rejects(readArticle('49', signal), { name: 'AbortError' });
  assert.equal(request.mock.callCount(), 1);
});
