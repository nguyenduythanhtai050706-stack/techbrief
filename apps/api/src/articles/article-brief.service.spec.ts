import { ArticleBriefService } from './article-brief.service';
import { ConfigService } from '@nestjs/config';
import { GeminiQuotaService } from './gemini-quota.service';
import { IngestionService } from '../ingestion/ingestion.service';
import { WorkerService } from '../worker/worker.service';

const input = { id: 1, title: 'Test', summary: 'Excerpt', input_hash: 'hash' };
const packet = {
  articleId: 1,
  title: 'Test',
  evidenceLevel: 'limited',
  chunks: [
    {
      id: 'E1',
      text: 'Grounded evidence.',
      sources: [
        {
          sourceId: 1,
          sourceName: 'Source',
          sourceUrl: 'https://source.example/story',
        },
      ],
      hash: 'evidence-hash',
    },
  ],
  hash: 'packet-hash',
};
const brief = {
  schemaVersion: 2,
  en: { title: 'Test', feedSummary: 'Short', summary: 'Short', keyPoints: [] },
  vi: { title: 'Thử', feedSummary: 'Ngắn', summary: 'Ngắn', keyPoints: [] },
  evidence: [],
  evidenceLevel: 'limited',
  categories: ['Products'],
};
function setup() {
  const repository = {
    claim: jest.fn().mockResolvedValueOnce(input).mockResolvedValue(null),
    save: jest.fn().mockResolvedValue(true),
    fail: jest.fn(),
  };
  const gemini = {
    enabled: true,
    requests: 0,
    model: 'test-model',
    generateV2: jest.fn().mockResolvedValue(brief),
  };

  const evidence = { create: jest.fn().mockResolvedValue(packet) };
  return {
    repository,
    gemini,
    evidence,
    service: new ArticleBriefService(
      repository as never,
      gemini as never,
      evidence as never,
    ),
  };
}
describe('ArticleBriefService', () => {
  it.each([0, 330_000])(
    'keeps time for worker export at 1 RPM after %i ms of RSS',
    async (rssMs) => {
      jest.useFakeTimers({ now: 0 });
      try {
        const { service, repository, gemini } = setup();
        repository.claim.mockReset().mockResolvedValue(input);
        const reserve = jest.fn().mockResolvedValue(true);
        const quota = new GeminiQuotaService(
          new ConfigService({
            GEMINI_RPM: '1',
            GEMINI_TPM: '10000',
            GEMINI_RPD: '100',
          }),
          { reserve } as never,
        );
        gemini.generateV2.mockImplementation(
          async (_packet: unknown, deadline: number) => {
            await quota.acquire('test', deadline);
            return brief;
          },
        );
        const ingestion = new IngestionService(
          {
            list: () => [{ id: 1, name: 'Feed', url: 'https://example.org' }],
          } as never,
          {
            read: () =>
              new Promise((resolve) =>
                setTimeout(
                  () => resolve({ items: [{}], skippedItems: 0 }),
                  rssMs,
                ),
              ),
          } as never,
          { persist: () => 'inserted' } as never,
          service,
        );
        const exportTime = jest.fn(() => Date.now());
        const worker = new WorkerService(
          ingestion,
          { startWorker: () => 'ok' } as never,
          { writeSnapshot: exportTime } as never,
          new ConfigService({ SNAPSHOT_DIR: 'out' }),
        );
        const result = worker.run('refresh');
        await jest.advanceTimersByTimeAsync(1_000_000);
        await result;
        expect(exportTime).toHaveBeenCalledTimes(1);
        expect(exportTime.mock.results[0].value).toBeLessThanOrEqual(360_000);
        expect(reserve).toHaveBeenCalledTimes(rssMs ? 0 : 6);
        if (rssMs) expect(repository.claim).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('honours a bounded batch larger than ten', async () => {
    const { service, repository } = setup();
    repository.claim.mockReset().mockResolvedValue(input);
    await expect(service.run(50)).resolves.toMatchObject({ processed: 50 });
    expect(repository.claim).toHaveBeenCalledTimes(50);
  });

  it('defers a locally limited request and preserves previous translations', async () => {
    const { service, gemini, repository } = setup();
    gemini.generateV2.mockRejectedValue(new Error('GEMINI_QUOTA_LIMIT'));
    await expect(service.run()).resolves.toMatchObject({
      error: 'GEMINI_QUOTA_LIMIT',
    });
    expect(repository.claim).toHaveBeenCalledTimes(1);
    expect(repository.save).not.toHaveBeenCalled();
  });
  it('resumes a pending translation without regenerating the summary', async () => {
    const { service, gemini, repository } = setup();
    repository.claim
      .mockReset()
      .mockResolvedValueOnce({
        ...input,
        body_text: 'A device.',
        body_only: true,
      })
      .mockResolvedValue(null);
    const saveBody = jest.fn().mockResolvedValue(true);
    Object.assign(repository, { saveBody });
    Object.assign(gemini, {
      translateBody: async () => ({ en: 'A device.', vi: 'Một thiết bị.' }),
    });
    await service.run();
    expect(gemini.generateV2).not.toHaveBeenCalled();
    expect(saveBody).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      expect.any(String),
      { en: 'A device.', vi: 'Một thiết bị.' },
    );
  });

  it('stores a brief with the matching claim', async () => {
    const { service, gemini, repository } = setup();
    await expect(service.run()).resolves.toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(repository.save).toHaveBeenCalledWith(
      input,
      expect.any(String),
      'test-model',
      brief,
    );
    expect(gemini.generateV2).toHaveBeenCalledWith(packet, expect.any(Number));
  });
  it('does not call AI if no pending rows exist', async () => {
    const { service, repository, gemini } = setup();
    repository.claim.mockReset().mockResolvedValue(null);
    await service.run();
    expect(gemini.generateV2).not.toHaveBeenCalled();
  });
  it('continues after a transient failure but stops at two consecutive outages', async () => {
    const { service, repository, gemini } = setup();
    repository.claim.mockResolvedValue({ id: 1, title: 'Story' });
    gemini.generateV2.mockRejectedValue(new Error('GEMINI_HTTP_503'));
    await expect(service.run()).resolves.toMatchObject({
      failed: 2,
      status: 'partial',
    });
    expect(repository.claim).toHaveBeenCalledTimes(2);
  });
  it('gives longer sources a turn before returning to newest-first selection', async () => {
    const { service, repository } = setup();
    await service.run();
    expect(repository.claim).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      true,
    );
    expect(repository.claim).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      false,
    );
  });
  it('stops on quota and records a deferred retry', async () => {
    const { service, repository, gemini } = setup();
    gemini.generateV2.mockRejectedValue(new Error('GEMINI_HTTP_429'));
    await expect(service.run()).resolves.toMatchObject({
      status: 'partial',
      failed: 1,
      error: 'GEMINI_HTTP_429',
    });
    expect(repository.claim).toHaveBeenCalledTimes(1);
    expect(repository.fail).toHaveBeenCalledWith(
      1,
      expect.any(String),
      'GEMINI_HTTP_429',
    );
    expect(repository.save).not.toHaveBeenCalled();
  });
  it('does not spend provider quota when no evidence chunk is available', async () => {
    const { service, repository, gemini, evidence } = setup();
    evidence.create.mockResolvedValue({ ...packet, chunks: [] });

    await expect(service.run()).resolves.toMatchObject({
      status: 'partial',
      failed: 1,
      error: 'INVALID_BRIEF_EVIDENCE',
    });
    expect(gemini.generateV2).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenCalledWith(
      1,
      expect.any(String),
      'INVALID_BRIEF_EVIDENCE',
    );
  });
  it('skips when the provider is not configured', async () => {
    const { service, repository, gemini } = setup();
    gemini.enabled = false;
    await expect(service.run()).resolves.toMatchObject({ status: 'disabled' });
    expect(repository.claim).not.toHaveBeenCalled();
  });
});
