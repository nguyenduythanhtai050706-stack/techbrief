import { Injectable, Logger } from '@nestjs/common';
import { IngestionService } from '../ingestion/ingestion.service';

export type WorkerMode = 'bootstrap' | 'refresh' | 'rebuild';

export class WorkerError extends Error {
  constructor(
    code:
      | 'INVALID_MODE'
      | 'NO_FEED_ITEMS'
      | 'PERSIST_FAILED'
      | 'EXPORT_UNAVAILABLE',
  ) {
    super(code);
  }
}

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);

  constructor(private readonly ingestion: IngestionService) {}

  async run(mode: WorkerMode): Promise<void> {
    if (mode === 'rebuild') throw new WorkerError('EXPORT_UNAVAILABLE');

    const started = Date.now();
    const { summary, sources, enrichment } = await this.ingestion.run();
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
        briefs: enrichment?.processed,
        failedBriefs: enrichment?.failed,
      }),
    );
    if (writeFailed) throw new WorkerError('PERSIST_FAILED');
    if (!summary.successfulSources || !summary.totalItems) {
      throw new WorkerError('NO_FEED_ITEMS');
    }
  }
}
