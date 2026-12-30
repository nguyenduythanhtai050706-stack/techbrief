import { HealthService } from './health.service';

describe('HealthService', () => {
  it('reports healthy when PostgreSQL responds', async () => {
    const database = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const service = new HealthService(database as never);

    await expect(service.check()).resolves.toEqual({
      statusCode: 200,
      body: { status: 'ok', postgres: 'up' },
    });
  });

  it('reports degraded when PostgreSQL fails', async () => {
    const database = {
      query: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };
    const service = new HealthService(database as never);

    await expect(service.check()).resolves.toEqual({
      statusCode: 503,
      body: { status: 'degraded', postgres: 'down' },
    });
  });
});
