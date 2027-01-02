import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArticlesRepository } from '../articles/articles.repository';
import { UsageService } from '../database/usage.service';
import {
  blockId,
  groupItems,
  publicArticle,
  readBlock,
  readIndex,
  type SnapshotIndex,
  type IndexItem,
} from './snapshot-format';
import type { WorkerMode } from './worker.service';

// Only these codes and a numeric estimate may reach production logs.
export class SnapshotError extends Error {
  constructor(
    code:
      | 'SNAPSHOT_DOWNLOAD_FAILED'
      | 'SNAPSHOT_BOOTSTRAP_DENIED'
      | 'INVALID_PAGES_ORIGIN'
      | 'SNAPSHOT_BUDGET'
      | 'SNAPSHOT_LOST_ID'
      | 'SNAPSHOT_FILE_LIMIT'
      | 'SNAPSHOT_INCOMPLETE'
      | 'SNAPSHOT_CHECKSUM',
    bytes?: number,
  ) {
    super(
      Number.isSafeInteger(bytes) ? code + ' estimatedBytes=' + bytes : code,
    );
  }
}

const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const maxFileBytes = 20 * 1024 * 1024;
const parse = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8'));
const file = (key: string) => 'blocks/' + key + '.json';

async function download(url: string): Promise<Buffer> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > maxFileBytes) break;
        return bytes;
      }
      await response.body?.cancel();
      if (response.status !== 408 && response.status < 500) break;
    } catch {
      // Retry transient transport errors only. Never log URLs or response data.
    }
    if (attempt === 0)
      await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new SnapshotError('SNAPSHOT_DOWNLOAD_FAILED');
}

@Injectable()
export class SnapshotService {
  private readonly logger = new Logger(SnapshotService.name);
  constructor(
    private readonly repository: ArticlesRepository,
    private readonly usage: UsageService,
    private readonly config: ConfigService,
  ) {}

  private async previous(mode: WorkerMode) {
    const origin = this.config.get<string>('PAGES_ORIGIN') ?? '';
    const production = this.config.get('NODE_ENV') === 'production';
    if (mode === 'bootstrap') {
      // The deploy job checks the Pages API with a separate, scoped token.
      const deployment = this.config.get<string>('PAGES_PRODUCTION_ID');
      if ((production || deployment || origin) && deployment !== 'none')
        throw new SnapshotError('SNAPSHOT_BOOTSTRAP_DENIED');
      return;
    }
    if (!/^https:\/\/[a-z0-9-]+\.pages\.dev$/.test(origin))
      throw new SnapshotError('INVALID_PAGES_ORIGIN');
    const base = origin + '/data/';
    const index = readIndex(parse(await download(base + 'index.json')));
    return { index, base };
  }

  private async reuse(url: string, sha256: string, expected: IndexItem[]) {
    try {
      const bytes = await download(url);
      if (hash(bytes) !== sha256) return;
      return readBlock(parse(bytes), expected);
    } catch {
      // A broken previous block is recoverable from PostgreSQL within budget.
      return;
    }
  }

  async writeSnapshot(mode: WorkerMode, directory: string): Promise<void> {
    const previous = await this.previous(mode);
    const indexBytes = await this.repository.estimateIndexBytes();
    const rebuild = mode === 'rebuild';
    const limit = rebuild ? 200_000_000 : 15_000_000;
    if (
      !Number.isSafeInteger(indexBytes) ||
      indexBytes < 0 ||
      indexBytes > limit
    )
      throw new SnapshotError('SNAPSHOT_BUDGET', indexBytes);
    if (
      rebuild &&
      indexBytes > 0 &&
      !(await this.usage.reserveRebuild(indexBytes))
    )
      throw new SnapshotError('SNAPSHOT_BUDGET', indexBytes);
    const allRows = await this.repository.listExportIndex();
    const rows = allRows.filter((row) => !row.hidden);
    const items = rows.map(({ id, categories }) => ({ id, categories }));
    const groups = groupItems(items);
    const ids = new Set(allRows.map((item) => item.id));
    if (previous?.index.items.some((item) => !ids.has(item.id)))
      throw new SnapshotError('SNAPSHOT_LOST_ID');
    const index: SnapshotIndex = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      items,
      blocks: {},
    };
    for (const row of rows) {
      const key = blockId(row.id);
      if (
        !index.blocks[key] ||
        BigInt(row.revision) > BigInt(index.blocks[key].revision)
      ) {
        index.blocks[key] = { revision: row.revision, sha256: '' };
      }
    }

    // The caller supplies a fresh staging directory. Never overwrite a prior run.
    await mkdir(directory);
    await mkdir(join(directory, 'blocks'));
    const save = async (key: string, value: unknown) => {
      const data = Buffer.from(JSON.stringify(value));
      if (data.length > maxFileBytes)
        throw new SnapshotError('SNAPSHOT_FILE_LIMIT');
      await writeFile(join(directory, file(key)), data, { flag: 'wx' });
      index.blocks[key].sha256 = hash(data);
    };
    const changed: number[] = [];
    for (const [key, expected] of groups) {
      const old = previous?.index.blocks[key];
      if (
        !rebuild &&
        previous &&
        old?.revision === index.blocks[key].revision
      ) {
        const cached = await this.reuse(
          previous.base + file(key),
          old.sha256,
          expected,
        );
        if (cached) {
          await save(key, cached);
          continue;
        }
      }
      changed.push(...expected.map((item) => item.id));
    }

    const articleBytes = changed.length
      ? await this.repository.estimateArticleBytes(changed)
      : 0;
    const bytes = indexBytes + articleBytes;
    if (
      !Number.isSafeInteger(articleBytes) ||
      articleBytes < 0 ||
      bytes > limit ||
      (rebuild &&
        articleBytes > 0 &&
        !(await this.usage.reserveRebuild(articleBytes)))
    )
      throw new SnapshotError('SNAPSHOT_BUDGET', bytes);
    if (changed.length) {
      const articles = await this.repository.listByIds(changed);
      const byId = new Map(articles.map((article) => [article.id, article]));
      if (byId.size !== changed.length || articles.length !== changed.length)
        throw new SnapshotError('SNAPSHOT_INCOMPLETE');
      for (const [key, expected] of groups) {
        if (index.blocks[key].sha256) continue;
        const block = expected.map(({ id }) => {
          const article = byId.get(id);
          if (!article) throw new SnapshotError('SNAPSHOT_INCOMPLETE');
          return publicArticle(article);
        });
        await save(key, block);
      }
    }
    for (const [key, expected] of groups) {
      const data = await readFile(join(directory, file(key)));
      if (hash(data) !== index.blocks[key].sha256)
        throw new SnapshotError('SNAPSHOT_CHECKSUM');
      readBlock(parse(data), expected);
    }
    const manifest = Buffer.from(JSON.stringify(readIndex(index)));
    if (manifest.length > maxFileBytes || groups.size + 1 > 19_000)
      throw new SnapshotError('SNAPSHOT_FILE_LIMIT');
    const path = join(directory, 'index.json');
    await writeFile(path, manifest, { flag: 'wx' });
    if (!(await readFile(path)).equals(manifest))
      throw new SnapshotError('SNAPSHOT_CHECKSUM');
    this.logger.log(
      JSON.stringify({
        stage: 'snapshot',
        mode,
        articles: items.length,
        updated: changed.length,
        estimatedBytes: bytes,
        files: groups.size + 1,
      }),
    );
  }
}
