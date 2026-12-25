import { WorkerService } from './worker.service';

function setup(successfulSources: number, totalItems: number, error?: string) {
  const run = jest.fn().mockResolvedValue({
    summary: { successfulSources, totalItems, failedSources: error ? 1 : 0 },
    sources: [
      ...(successfulSources
        ? [{ status: 'ok', insertedItems: totalItems, duplicateItems: 0 }]
        : []),
      ...(error ? [{ status: 'error', error: { code: error } }] : []),
    ],
  });
  const startWorker = jest.fn().mockResolvedValue('ok');
  return {
    worker: new WorkerService({ run } as never, { startWorker } as never),
    run,
    startWorker,
  };
}

describe('WorkerService', () => {
  it.each(['WORKER_LIMIT', 'STORAGE_LIMIT', 'RELEASE_PENDING'])(
    'skips RSS and AI when blocked by %s',
    async (code) => {
      const { worker, run, startWorker } = setup(1, 1);
      startWorker.mockResolvedValue(code);
      await expect(worker.run('refresh')).rejects.toThrow(code);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each(['bootstrap', 'refresh'] as const)(
    '%s runs ingestion once even if one feed is unavailable',
    async (mode) => {
      const { worker, run } = setup(1, 2, 'FETCH_FAILED');
      await worker.run(mode);
      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [0, 0, undefined],
    [0, 0, 'FETCH_FAILED'],
    [1, 0, undefined],
  ] as const)(
    'rejects empty ingestion (%i sources, %i items, %s)',
    async (count, items, error) => {
      await expect(
        setup(count, items, error).worker.run('refresh'),
      ).rejects.toThrow('NO_FEED_ITEMS');
    },
  );

  it('blocks a partial write even with other successful sources', async () => {
    await expect(
      setup(1, 1, 'PERSIST_FAILED').worker.run('refresh'),
    ).rejects.toThrow('PERSIST_FAILED');
  });

  it('stops on an internal brief failure but tolerates a provider quota error', async () => {
    const { worker, run } = setup(1, 1);
    const result = {
      summary: { successfulSources: 1, totalItems: 1, failedSources: 0 },
      sources: [{ status: 'ok', insertedItems: 1, duplicateItems: 0 }],
    };
    run.mockResolvedValueOnce({
      ...result,
      enrichment: { status: 'partial', error: 'BRIEF_FAILED' },
    });
    run.mockResolvedValueOnce({
      ...result,
      enrichment: { status: 'partial', error: 'GEMINI_HTTP_429' },
    });
    await expect(worker.run('refresh')).rejects.toThrow('BRIEF_FAILED');
    await expect(worker.run('refresh')).resolves.toBeUndefined();
  });

  it('does not ingest or call Gemini for rebuild', async () => {
    const { worker, run } = setup(1, 1);
    await expect(worker.run('rebuild')).rejects.toThrow('EXPORT_UNAVAILABLE');
    expect(run).not.toHaveBeenCalled();
  });
});
