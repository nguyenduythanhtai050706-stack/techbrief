import { Test } from '@nestjs/testing';
import { SchedulerRegistry } from '@nestjs/schedule';
import { AppModule } from '../src/app.module';
import { POSTGRES_POOL } from '../src/database/database.constants';
import { UsageService } from '../src/database/usage.service';
import { IngestionService } from '../src/ingestion/ingestion.service';
import { WorkerModule } from '../src/worker/worker.module';
import { runWorker } from '../src/worker';

describe('worker lifecycle', () => {
  it('closes the pool even when there are no registered sources', async () => {
    const pool = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      end: jest.fn(),
    };
    const context = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(POSTGRES_POOL)
      .useValue(pool)
      .overrideProvider(UsageService)
      .useValue({ startWorker: () => Promise.resolve('ok') })
      .compile();
    await context.init();
    expect(() => context.get(SchedulerRegistry)).toThrow();
    await expect(runWorker(context, 'refresh')).rejects.toThrow(
      'NO_FEED_ITEMS',
    );
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('keeps cron available in the local HTTP application', async () => {
    const context = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(IngestionService)
      .useValue({ run: jest.fn() })
      .compile();
    try {
      await context.init();
      const jobs = context.get(SchedulerRegistry).getCronJobs();
      expect(jobs.has('techbrief-ingestion')).toBe(
        process.env.INGESTION_SCHEDULER_ENABLED !== 'false',
      );
    } finally {
      await context.close();
    }
  });
});
