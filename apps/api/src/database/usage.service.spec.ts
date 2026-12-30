import { UsageService } from './usage.service';

describe('UsageService', () => {
  it('reserves rebuild bytes separately from the UTC monthly job budget', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ used: 16000000 }] });
    const usage = new UsageService({ query } as never);
    await expect(
      usage.reserveRebuild(16_000_000, new Date('2026-05-01T00:00:00Z')),
    ).resolves.toBe(true);
    expect(query).toHaveBeenCalledWith(expect.any(String), [
      'rebuild:2026-05',
      16_000_000,
      200_000_000,
    ]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid amounts or limits (%s) before SQL',
    async (value) => {
      const query = jest.fn();
      const usage = new UsageService({ query } as never);
      await expect(usage.reserve('test', value, 10)).resolves.toBe(false);
      await expect(usage.reserve('test', 1, value)).resolves.toBe(false);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('checks storage before reserving a run in the UTC month', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({
        rows: [{ bytes: '799999999', pending_run: null }],
      })
      .mockResolvedValueOnce({ rows: [{ used: 200 }] });
    const usage = new UsageService({ query } as never);
    await expect(
      usage.startWorker(new Date('2026-05-01T00:00:00Z')),
    ).resolves.toBe('ok');
    expect(query).toHaveBeenLastCalledWith(expect.any(String), [
      'worker:2026-05',
      1,
      200,
    ]);
  });

  it.each([
    ['800000000', null, 'STORAGE_LIMIT'],
    ['800000001', null, 'STORAGE_LIMIT'],
    ['1', 'blocked', 'RELEASE_PENDING'],
  ])(
    'blocks a run for %s bytes and pending run %s',
    async (bytes, pending_run, code) => {
      const query = jest
        .fn()
        .mockResolvedValue({ rows: [{ bytes, pending_run }] });
      const usage = new UsageService({ query } as never);
      await expect(usage.startWorker()).resolves.toBe(code);
      expect(query).toHaveBeenCalledTimes(1);
    },
  );
});
