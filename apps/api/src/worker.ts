import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module';
import { WorkerError, WorkerService } from './worker/worker.service';
import { SnapshotError } from './worker/snapshot.service';

export async function runWorker(
  context: INestApplicationContext,
  mode: string,
): Promise<void> {
  try {
    if (mode !== 'refresh' && mode !== 'bootstrap' && mode !== 'rebuild') {
      throw new WorkerError('INVALID_MODE');
    }
    await context.get(WorkerService).run(mode);
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  const context = await NestFactory.createApplicationContext(WorkerModule, {
    abortOnError: false,
    logger: ['log', 'warn'],
  });
  await runWorker(context, process.argv[2] ?? 'refresh');
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof WorkerError || error instanceof SnapshotError
        ? error.message
        : 'WORKER_FAILED',
    );
    process.exitCode = 1;
  });
}
