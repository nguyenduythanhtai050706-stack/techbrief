import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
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
import { runWorker } from '../src/worker';

async function run() {
  const db = await PGlite.create();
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
    const xml = await readFile(
      'test/fixtures/persistence-smoke-feed.xml',
      'utf8',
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
    console.log(
      'Worker smoke passed: repeatable migrations, persisted quota, two runs, one article, one source association, both pools closed.',
    );
  } finally {
    await db.close();
  }
}
run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
