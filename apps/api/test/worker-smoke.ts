import { strict as assert } from 'node:assert';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { Test } from '@nestjs/testing';
import { POSTGRES_POOL } from '../src/database/database.constants';
import { createFeedParser } from '../src/ingestion/feed-parser';
import { RSS_PARSER } from '../src/ingestion/ingestion.constants';
import { GeminiBriefService } from '../src/articles/gemini-brief.service';
import { WorkerModule } from '../src/worker/worker.module';
import { runWorker } from '../src/worker';

async function run() {
  const db = await PGlite.create();
  try {
    const dir = 'src/database/migrations';
    for (const file of (await readdir(dir))
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      await db.exec(await readFile(`${dir}/${file}`, 'utf8'));
    }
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
      'Worker smoke passed: two runs, one article, one source association, both pools closed.',
    );
  } finally {
    await db.close();
  }
}
run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
