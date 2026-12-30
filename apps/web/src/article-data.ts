import {
  blockId, groupItems, readBlock, readIndex,
  type IndexItem, type PublicArticle, type SnapshotIndex,
} from '../../api/src/worker/snapshot-format.ts';

const pageSize = 12;
class StaleBlock extends Error {}

async function download(path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch('/data/' + path, { signal, cache: 'no-cache' });
  if (!response.ok) throw new Error('error');
  return response;
}

async function withIndex<T>(signal: AbortSignal, load: (index: SnapshotIndex) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await download('index.json', signal);
      const index = readIndex(await response.json());
      signal.throwIfAborted();
      return await load(index);
    } catch (error) {
      signal.throwIfAborted();
      // A Pages deployment may have switched between the index and block GETs.
      if (error instanceof StaleBlock && attempt === 0) continue;
      throw new Error('error', { cause: error });
    }
  }
}

export function createStaticReader() {
  const cache = new Map<string, { hash: string; articles: PublicArticle[] }>();
  let feedVersion: string | undefined;

  async function select(index: SnapshotIndex, rows: IndexItem[], signal: AbortSignal) {
    const groups = groupItems(index.items);
    const keys = new Set(rows.map(row => blockId(row.id)));
    const selected = new Map<number, PublicArticle>();
    await Promise.all(Array.from(keys, async key => {
      const hash = index.blocks[key].sha256;
      const block = cache.get(key);
      let value: unknown = block?.articles;
      if (block?.hash !== hash) {
        const response = await download('blocks/' + key + '.json', signal);
        const bytes = await response.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        if (actual !== hash) throw new StaleBlock();
        value = JSON.parse(new TextDecoder().decode(bytes));
      }
      // The index may have changed even when the cached bytes haven't.
      const articles = readBlock(value, groups.get(key)!);
      signal.throwIfAborted();
      cache.set(key, { hash, articles });
      for (const article of articles) selected.set(article.id, article);
    }));
    signal.throwIfAborted();
    return rows.map(row => selected.get(row.id)!);
  }

  function listArticles(page: number, category: string, signal: AbortSignal) {
    return withIndex(signal, async index => {
      const filtered = category
        ? index.items.filter(row => row.categories.includes(category))
        : index.items;
      const replace = page === 1 || feedVersion !== index.generatedAt;
      const rows = filtered.slice(replace ? 0 : (page - 1) * pageSize, page * pageSize);
      const items = await select(index, rows, signal);
      signal.throwIfAborted();
      feedVersion = index.generatedAt;
      return { items, totalPages: Math.ceil(filtered.length / pageSize), replace };
    });
  }

  async function readArticle(id: string, signal: AbortSignal) {
    const article = await withIndex(signal, async index => {
      const row = index.items.find(item => item.id === Number(id));
      return row && (await select(index, [row], signal))[0];
    });
    if (!article) throw new Error('missing');
    return article;
  }

  return { listArticles, readArticle };
}

export const { listArticles, readArticle } = createStaticReader();
