import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SnapshotService } from './snapshot.service';
import { UsageService, type WorkerBlock } from '../database/usage.service';
import { IngestionService } from '../ingestion/ingestion.service';

export type WorkerMode = 'bootstrap' | 'refresh' | 'rebuild';

export class WorkerError extends Error {
  constructor(
    code:
      | WorkerBlock
      | 'INVALID_MODE'
      | 'NO_FEED_ITEMS'
      | 'PERSIST_FAILED'
      | 'BRIEF_FAILED'
      | 'EXPORT_UNAVAILABLE',
  ) {
    super(code);
  }
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);

  constructor(
    private readonly ingestion: IngestionService,
    private readonly usage: UsageService,
    private readonly snapshots: SnapshotService,
    private readonly config: ConfigService,
  ) {}

  async run(mode: WorkerMode): Promise<void> {
    const directory = this.config.get<string>('SNAPSHOT_DIR')?.trim();
    if (
      !directory &&
      (mode === 'rebuild' || this.config.get('NODE_ENV') === 'production')
    ) {
      throw new WorkerError('EXPORT_UNAVAILABLE');
    }
    const status = await this.usage.startWorker();
    if (status !== 'ok') throw new WorkerError(status);
    if (mode !== 'rebuild') await this.ingest(mode);
    if (directory) await this.snapshots.writeSnapshot(mode, directory);
  }

  private async ingest(mode: WorkerMode): Promise<void> {
    const started = Date.now();
    // Count RSS time as well. Reserve the last three minutes for export.
    const { summary, sources, enrichment } = await this.ingestion.run(
      started + 6 * 60_000,
    );
    let inserted = 0;
    let duplicates = 0;
    let writeFailed = false;
    for (const source of sources) {
      if (source.status === 'ok') {
        inserted += source.insertedItems;
        duplicates += source.duplicateItems;
      } else if (source.error.code === 'PERSIST_FAILED') {
        writeFailed = true;
      }
    }
    this.logger.log(
      JSON.stringify({
        stage: 'ingestion',
        mode,
        durationMs: Date.now() - started,
        successfulSources: summary.successfulSources,
        failedSources: summary.failedSources,
        inserted,
        duplicates,
        aiStatus: enrichment?.status,
        aiError: enrichment?.error,
        aiRequests: enrichment?.requests ?? 0,
        briefs: enrichment?.processed,
        failedBriefs: enrichment?.failed,
      }),
    );
    if (enrichment?.status === 'disabled') {
      this.logger.warn('GEMINI_DISABLED: check the API key and quota settings');
    }
    if (writeFailed) throw new WorkerError('PERSIST_FAILED');
    // An unexpected brief failure can indicate a failed database write.
    if (enrichment?.error === 'BRIEF_FAILED')
      throw new WorkerError('BRIEF_FAILED');
    if (!summary.successfulSources || !summary.totalItems) {
      throw new WorkerError('NO_FEED_ITEMS');
    }
  }
}
