import { ConfigService } from '@nestjs/config';
import { GeminiQuotaService } from './gemini-quota.service';

const defaults = { GEMINI_RPM: '2', GEMINI_TPM: '10', GEMINI_RPD: '5' };
function setup(overrides = {}) {
  const reserve = jest.fn().mockResolvedValue(true);
  const quota = new GeminiQuotaService(
    new ConfigService({ ...defaults, ...overrides }),
    { reserve } as never,
  );
  return { quota, reserve };
}

describe('Gemini quota', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-07-05T06:59:59Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  it.each([
    { GEMINI_RPM: '' },
    { GEMINI_RPM: '0' },
    { GEMINI_TPM: '-1' },
    { GEMINI_RPD: '10.5' },
    { GEMINI_RPD: '100oops' },
    { GEMINI_RPD: '1e3' },
  ])('disables unconfigured or invalid limits %j', async (overrides) => {
    const { quota, reserve } = setup(overrides);
    expect(quota.configured).toBe(false);
    await expect(quota.acquire('a', Date.now() + 110_000)).rejects.toThrow(
      'GEMINI_QUOTA_LIMIT',
    );
    expect(reserve).not.toHaveBeenCalled();
  });

  it('spaces calls and uses the Pacific date after the wait', async () => {
    const { quota, reserve } = setup();
    await quota.acquire('a', Date.now() + 110_000);
    const next = quota.acquire('b', Date.now() + 110_000);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(reserve).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await next;
    expect(reserve.mock.calls).toEqual([
      ['gemini:2026-07-04', 1, 5],
      ['gemini:2026-07-05', 1, 5],
    ]);
  });

  it('counts UTF-8 input over a rolling minute including corrections', async () => {
    const { quota, reserve } = setup();
    await quota.acquire('ááá', Date.now() + 110_000);
    const next = quota.acquire('12345', Date.now() + 110_000);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(reserve).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await next;
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it('rejects an oversized payload or a wait beyond the lease before billing a call', async () => {
    const { quota, reserve } = setup();
    await expect(
      quota.acquire('12345678901', Date.now() + 110_000),
    ).rejects.toThrow('GEMINI_QUOTA_LIMIT');
    await quota.acquire('a', Date.now() + 110_000);
    await expect(quota.acquire('b', Date.now() + 50_000)).rejects.toThrow(
      'GEMINI_QUOTA_LIMIT',
    );
    expect(reserve).toHaveBeenCalledTimes(1);
  });
  it('stops when another process spent the last daily request', async () => {
    const { quota, reserve } = setup();
    reserve.mockResolvedValue(false);
    await expect(quota.acquire('a', Date.now() + 110_000)).rejects.toThrow(
      'GEMINI_QUOTA_LIMIT',
    );
  });
});
