import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GeminiQuotaService } from '../src/articles/gemini-quota.service';
import { POSTGRES_POOL } from '../src/database/database.constants';
import { DatabaseService } from '../src/database/database.service';
import { UsageService } from '../src/database/usage.service';
import type { Pool } from 'pg';
import { createFeedParser } from '../src/ingestion/feed-parser';
import { RSS_PARSER } from '../src/ingestion/ingestion.constants';
import { GeminiBriefService } from '../src/articles/gemini-brief.service';
import { WorkerModule } from '../src/worker/worker.module';
import { SnapshotService } from '../src/worker/snapshot.service';
import { readBlock, readIndex } from '../src/worker/snapshot-format';
import { ArticlesRepository } from '../src/articles/articles.repository';
import { runWorker } from '../src/worker';
import { ReleaseState } from '../src/worker/release-state';

async function run() {
  const db = await PGlite.create();
  const temp = await mkdtemp(join(tmpdir(), 'worker-smoke-'));
  try {
    const dir = 'src/database/migrations';
    const migrations = (await readdir(dir))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (let pass = 0; pass < 2; pass++) {
      for (const file of migrations) {
        await db.exec(await readFile(`${dir}/${file}`, 'utf8'));
      }
      if (pass === 0) {
        await db.exec(`
          INSERT INTO worker_usage(bucket, used) VALUES ('fixture', 42);
          UPDATE worker_state SET pending_run = 'run-1', previous_deployment = 'deploy-1';
        `);
      }
    }
    assert.deepEqual(
      (
        await db.query(
          'SELECT pending_run, previous_deployment FROM worker_state',
        )
      ).rows,
      [{ pending_run: 'run-1', previous_deployment: 'deploy-1' }],
    );
    assert.deepEqual(
      (
        await db.query(
          "SELECT used::int FROM worker_usage WHERE bucket = 'fixture'",
        )
      ).rows,
      [{ used: 42 }],
    );
    await db.exec(
      'UPDATE worker_state SET pending_run = NULL, previous_deployment = NULL',
    );
    await db.exec('DELETE FROM sources WHERE id <> 1');
    let reads = 0;
    let closes = 0;
    const xml = (
      await readFile('test/fixtures/persistence-smoke-feed.xml', 'utf8')
    ).replace(
      '</item>',
      `
        <enclosure type="image/png" url="https://user:pass@example.test/pic.png"/>
      </item>
      <item><title>   </title><link>https://example.test/blank</link></item>
      <item><title>Private</title><link>https://user@example.test/private</link></item>
    `,
    );
    const rss = createFeedParser();
    const parser = {
      parseURL: () => {
        reads++;
        return rss.parseString(
          xml.replaceAll(
            '{{ARTICLE_URL}}',
            'https://example.test/post?utm_source=rss',
          ),
        );
      },
    };
    const pool = {
      query: db.query.bind(db),
      end: () => {
        closes++;
      },
    };
    const usage = new UsageService(
      new DatabaseService(pool as unknown as Pool),
    );
    const release = new ReleaseState(
      new DatabaseService(pool as unknown as Pool),
    );
    await release.begin('123-1', 'previous');
    await assert.rejects(release.begin('456-1', 'wrong'));
    await assert.rejects(release.finish('456-1'));
    assert.equal(await usage.startWorker(), 'RELEASE_PENDING');
    assert.deepEqual(
      (
        await db.query(
          'SELECT pending_run, previous_deployment FROM worker_state',
        )
      ).rows,
      [{ pending_run: '123-1', previous_deployment: 'previous' }],
    );
    await release.finish('123-1');
    assert.equal(await usage.reserve('oversize', 201, 200), false);
    assert.deepEqual(
      (await db.query("SELECT * FROM worker_usage WHERE bucket='oversize'"))
        .rows,
      [],
    );
    const race = await Promise.all([
      usage.reserve('race', 1, 1),
      usage.reserve('race', 1, 1),
    ]);
    assert.equal(race.filter(Boolean).length, 1);
    const limits = new ConfigService({
      GEMINI_RPM: '5',
      GEMINI_TPM: '5000',
      GEMINI_RPD: '1',
    });
    await new GeminiQuotaService(limits, usage).acquire(
      'fixture',
      Date.now() + 110_000,
    );
    await assert.rejects(
      new GeminiQuotaService(limits, usage).acquire(
        'second process',
        Date.now() + 110_000,
      ),
      /GEMINI_QUOTA_LIMIT/,
    );
    const month = new Date('2026-03-01T00:00:00Z');
    assert.equal(await usage.reserveRebuild(160_000_000, month), true);
    assert.equal(await usage.reserveRebuild(40_000_001, month), false);
    assert.equal(await usage.reserveRebuild(40_000_000, month), true);
    assert.equal(await usage.reserveRebuild(1, month), false);
    assert.equal(await usage.reserve('worker:2026-03', 199, 200), true);
    assert.equal(await usage.startWorker(month), 'ok');
    assert.equal(await usage.startWorker(month), 'WORKER_LIMIT');
    assert.equal(
      await usage.startWorker(new Date('2026-04-01T00:00:00Z')),
      'ok',
    );
    await db.exec("DELETE FROM worker_usage WHERE bucket LIKE 'worker:%'");
    for (const mode of ['bootstrap', 'refresh'] as const) {
      const context = await Test.createTestingModule({
        imports: [WorkerModule],
      })
        .overrideProvider(ConfigService)
        .useValue(
          new ConfigService({
            NODE_ENV: 'test',
            SNAPSHOT_DIR: mode === 'bootstrap' ? join(temp, 'first') : '',
            PAGES_PRODUCTION_ID: 'none',
          }),
        )
        .overrideProvider(POSTGRES_POOL)
        .useValue(pool)
        .overrideProvider(RSS_PARSER)
        .useValue(parser)
        .overrideProvider(GeminiBriefService)
        .useValue({ enabled: false })
        .compile();
      await context.init();
      await runWorker(context, mode);
    }
    assert.equal(closes, 2);
    assert.equal(reads, 2);
    assert.deepEqual(
      (await db.query('SELECT canonical_url FROM articles')).rows,
      [{ canonical_url: 'https://example.test/post' }],
    );
    assert.equal(
      (await db.query('SELECT article_id FROM article_sources')).rows.length,
      1,
    );
    const readSnapshot = async (dir: string) =>
      readIndex(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')));
    assert.equal((await readSnapshot(join(temp, 'first'))).items.length, 1);
    await db.exec(`
      INSERT INTO articles (canonical_url,title,summary,published_at,categories)
      SELECT 'https://example.test/story/'||n, 'TechBrief fixture '||n,
        'Sample story for testing the static feed and article reader.',
        '2030-01-01T12:00:00Z', CASE WHEN n%2=0 THEN '["AI","Products"]'::jsonb ELSE '["Technology"]'::jsonb END
      FROM generate_series(2,49) n;
      INSERT INTO article_sources(article_id,source_id,external_id)
      SELECT id,1,'fixture-'||id FROM articles WHERE id>1;
      UPDATE articles SET translations='{"en":{"title":"Static feed","summary":"A local preview."},"vi":{"title":"Bản tin tĩnh","summary":"Bản xem trước trên máy."}}'
      WHERE id=49;
    `);
    const repository = new ArticlesRepository(
      new DatabaseService(pool as unknown as Pool),
    );
    const snapshot = new SnapshotService(
      repository,
      usage,
      new ConfigService({ PAGES_PRODUCTION_ID: 'none' }),
    );
    const directory = process.env.WORKER_FIXTURE_DIR || join(temp, 'fixture');
    await snapshot.writeSnapshot('bootstrap', directory);
    const index = await readSnapshot(directory);
    assert.equal(index.items.length, 49);
    assert.deepEqual(Object.keys(index.blocks), ['0', '1']);
    assert.deepEqual(
      index.items.slice(0, 2).map((item) => item.id),
      [49, 48],
    );
    assert.deepEqual(index.items[1].categories, ['AI', 'Products']);
    const block = readBlock(
      JSON.parse(await readFile(join(directory, 'blocks', '1.json'), 'utf8')),
      [index.items[0]],
    );
    assert.equal(block[0].id, 49);
    assert.equal(block[0].translations?.vi.title, 'Bản tin tĩnh');
    const revision = async () =>
      (await repository.listExportIndex()).find((row) => row.id === 49)
        ?.revision;
    const before = await revision();
    await db.exec(
      "UPDATE articles SET last_seen_at=now()+interval '1 second' WHERE id=49",
    );
    const afterSource = await revision();
    assert.notEqual(afterSource, before);
    await db.exec(
      "UPDATE articles SET brief_generated_at=now()+interval '2 seconds' WHERE id=49",
    );
    assert.notEqual(await revision(), afterSource);
    // A missing source must roll back the article too, even on a fresh ID.
    const orphan = 'https://example.test/orphan';
    await assert.rejects(
      repository.persist({
        sourceId: -1,
        externalId: 'missing',
        url: orphan,
        canonicalUrl: orphan,
        title: 'Unpublished',
        contentFingerprint: null,
        summary: null,
        publishedAt: null,
        sourceText: null,
        sourceTextKind: 'unavailable',
        author: null,
        categories: [],
      }),
      { code: '23503' },
    );
    assert.deepEqual(
      (
        await db.query('SELECT id FROM articles WHERE canonical_url = $1', [
          orphan,
        ])
      ).rows,
      [],
    );
    console.log(
      'Worker smoke passed: repeatable migrations, persisted quota, two runs, one article, one source association, both pools closed, 49 stories in two verified blocks.',
    );
  } finally {
    await db.close();
    await rm(temp, { recursive: true, force: true });
  }
}
run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
