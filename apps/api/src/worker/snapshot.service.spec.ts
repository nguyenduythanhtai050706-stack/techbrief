import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotService } from './snapshot.service';

function requestUrl(input: Parameters<typeof fetch>[0]) {
  return input instanceof Request ? input.url : new URL(input).href;
}

const draft = (id: number) => ({
  id,
  categories: ['AI', 'Products'],
  title: 'Story ' + id,
  summary: null,
  imageUrl: null,
  publishedAt: null,
  canonicalUrl: 'https://news.example/' + id,
  author: 'PRIVATE',
  source_text: 'PRIVATE',
  sources: [{ id: 1, name: 'Desk', url: 'https://private.example/PRIVATE' }],
});
const translation = { title: 'Story', summary: 'Summary', extra: 'PRIVATE' };
const locale = {
  ...translation,
  feedSummary: 'Preview',
  body: 'Article body',
  keyPoints: ['one', 'two', 'three'].map((text) => ({
    text,
    evidenceIds: ['E1'],
    extra: 'PRIVATE',
  })),
};
const translations = {
  schemaVersion: 2,
  en: locale,
  vi: locale,
  evidenceLevel: 'rich',
  evidence: [
    {
      id: 'E1',
      sourceId: 1,
      sourceName: 'Desk',
      sourceUrl: 'https://news.example/49',
      text: 'PRIVATE',
    },
  ],
};
const articles = [
  { ...draft(49), translations },
  { ...draft(48), translations: { en: translation, vi: translation } },
  draft(1),
];
const rows = articles.map(({ id, categories }) => ({
  id,
  categories,
  revision: '1234',
}));
const digest = (body: string) =>
  createHash('sha256').update(body).digest('hex');
const old = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  items: rows.map(({ id, categories }) => ({ id, categories })),
  blocks: {
    '0': { revision: '1234', sha256: '0'.repeat(64) },
    '1': { revision: '1234', sha256: '1'.repeat(64) },
  },
};

function setup(config: Record<string, string> = {}) {
  const repo = {
    listExportIndex: jest.fn().mockResolvedValue(rows),
    estimateIndexBytes: jest.fn().mockResolvedValue(300),
    estimateArticleBytes: jest.fn().mockResolvedValue(3000),
    listByIds: jest.fn((ids: number[]) =>
      Promise.resolve(articles.filter((a) => ids.includes(a.id))),
    ),
  };
  const reserveRebuild = jest.fn().mockResolvedValue(true);
  const service = new SnapshotService(
    repo as never,
    { reserveRebuild } as never,
    new ConfigService({
      NODE_ENV: 'test',
      PAGES_PRODUCTION_ID: 'none',
      PAGES_ORIGIN: 'https://techbrief.pages.dev',
      ...config,
    }),
  );
  return { repo, reserveRebuild, service };
}

describe('verified snapshots', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'techbrief-'));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });
  const output = () => join(dir, 'data');
  it('projects V1/V2 and checksums exact bytes across gaps and group boundaries', async () => {
    const { service } = setup();
    await service.writeSnapshot('bootstrap', output());
    const index = JSON.parse(
      await readFile(join(output(), 'index.json'), 'utf8'),
    ) as typeof old;
    expect(index.items).toEqual(old.items);
    expect(Object.keys(index.blocks)).toEqual(['0', '1']);
    for (const key of ['0', '1'] as const) {
      const body = await readFile(
        join(output(), 'blocks', key + '.json'),
        'utf8',
      );
      expect(body).not.toContain('PRIVATE');
      if (key === '1') expect(body).toContain('Article body');
      expect(index.blocks[key].sha256).toBe(digest(body));
      expect(body).toContain('Summary');
    }
    await expect(
      service.writeSnapshot('bootstrap', output()),
    ).rejects.toThrow();
  });
  it('omits known coupon ids without treating them as lost records', async () => {
    const { service, repo } = setup();
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => Response.json(old));
    repo.listExportIndex.mockResolvedValue(
      rows.map((row) => ({ ...row, hidden: row.id === 49 })),
    );
    await service.writeSnapshot('refresh', output());
    const index = JSON.parse(
      await readFile(join(output(), 'index.json'), 'utf8'),
    );
    expect(index.items.map((item: { id: number }) => item.id)).toEqual([48, 1]);
  });

  it('reuses a valid group, refreshes changed rows and repairs a corrupt cache from SQL', async () => {
    const { service, repo } = setup();
    await service.writeSnapshot('bootstrap', output());
    const previous = await readFile(join(output(), 'index.json'), 'utf8');
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (url) => {
        const path = new URL(requestUrl(url)).pathname;
        return new Response(
          path.endsWith('index.json')
            ? previous
            : await readFile(join(dir, path), 'utf8'),
        );
      });
    repo.listByIds.mockClear();
    repo.listExportIndex.mockResolvedValue(
      rows.map((row) => (row.id === 49 ? { ...row, revision: '1235' } : row)),
    );
    await service.writeSnapshot('refresh', join(dir, 'next'));
    expect(repo.listByIds).toHaveBeenCalledTimes(1);
    expect(repo.listByIds).toHaveBeenCalledWith([49]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://techbrief.pages.dev/data/blocks/0.json',
      expect.objectContaining({ redirect: 'error' }),
    );
    fetchMock.mockImplementation((url) =>
      Promise.resolve(
        new Response(requestUrl(url).endsWith('index.json') ? previous : '[]'),
      ),
    );
    repo.listByIds.mockClear();
    await service.writeSnapshot('refresh', join(dir, 'repaired'));
    expect(repo.listByIds.mock.calls.flat(2).sort()).toEqual([1, 48, 49]);
  });
  it('only retries the previous index once after two seconds', async () => {
    jest.useFakeTimers();
    const request = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('offline'));
    const { service, repo } = setup();
    const result = expect(
      service.writeSnapshot('refresh', output()),
    ).rejects.toThrow('SNAPSHOT_DOWNLOAD_FAILED');
    await jest.advanceTimersByTimeAsync(1999);
    expect(request).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await result;
    expect(request).toHaveBeenCalledTimes(2);
    expect(repo.listExportIndex).not.toHaveBeenCalled();
  });
  it('blocks shrinkage, missing history and unsafe origins', async () => {
    const request = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json(old))
      .mockResolvedValueOnce(new Response('<html>'));
    const { service, repo } = setup();
    repo.listExportIndex.mockResolvedValue(rows.slice(1));
    await expect(service.writeSnapshot('refresh', output())).rejects.toThrow(
      'SNAPSHOT_LOST_ID',
    );
    await expect(service.writeSnapshot('rebuild', output())).rejects.toThrow();
    await expect(
      setup({
        PAGES_ORIGIN: 'https://x.pages.dev.invalid',
      }).service.writeSnapshot('refresh', output()),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('requires a verified empty Pages project for the first production deployment', async () => {
    const { service } = setup({
      NODE_ENV: 'production',
      PAGES_PRODUCTION_ID: 'already-live',
    });
    await expect(
      service.writeSnapshot('bootstrap', output()),
    ).rejects.toThrow();
  });
  it('reserves 16 MB only for a manual rebuild, before loading articles', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation((url) =>
        Promise.resolve(
          Response.json(requestUrl(url).endsWith('index.json') ? old : []),
        ),
      );
    const { service, repo, reserveRebuild } = setup();
    repo.estimateArticleBytes.mockResolvedValue(15_999_700);
    await expect(service.writeSnapshot('refresh', output())).rejects.toThrow(
      'SNAPSHOT_BUDGET estimatedBytes=16000000',
    );
    reserveRebuild.mockResolvedValueOnce(false);
    await expect(
      service.writeSnapshot('rebuild', join(dir, 'denied')),
    ).rejects.toThrow('SNAPSHOT_BUDGET');
    expect(repo.listByIds).not.toHaveBeenCalled();
    await service.writeSnapshot('rebuild', join(dir, 'allowed'));
    expect(reserveRebuild).toHaveBeenCalledWith(300);
    expect(reserveRebuild).toHaveBeenCalledWith(15_999_700);
  });
  it('refuses an empty or duplicated index, incomplete blocks, bad links or orphan evidence', async () => {
    const { service, repo } = setup();
    for (const invalid of [[], [...rows, rows[0]]]) {
      repo.listExportIndex.mockResolvedValueOnce(invalid);
      await expect(
        service.writeSnapshot('bootstrap', output()),
      ).rejects.toThrow();
    }
    const invalidArticles = [
      articles.slice(1),
      [
        { ...articles[0], canonicalUrl: 'javascript:bad' },
        ...articles.slice(1),
      ],
      [
        { ...articles[0], translations: { ...translations, evidence: [] } },
        ...articles.slice(1),
      ],
    ];
    for (const [i, bad] of invalidArticles.entries()) {
      repo.listByIds.mockResolvedValueOnce(bad);
      await expect(
        service.writeSnapshot('bootstrap', join(dir, 'bad' + i)),
      ).rejects.toThrow();
    }
  });
});
