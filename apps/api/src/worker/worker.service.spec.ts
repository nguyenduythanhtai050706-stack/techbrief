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
  return { worker: new WorkerService({ run } as never), run };
}

describe('WorkerService', () => {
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

  it('does not ingest or call Gemini for rebuild', async () => {
    const { worker, run } = setup(1, 1);
    await expect(worker.run('rebuild')).rejects.toThrow('EXPORT_UNAVAILABLE');
    expect(run).not.toHaveBeenCalled();
  });
});
