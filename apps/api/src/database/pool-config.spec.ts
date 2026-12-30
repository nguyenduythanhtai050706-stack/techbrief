import { ConfigService } from '@nestjs/config';
import { poolConfig, checkConnection } from './pool-config';

const direct =
  'postgresql://user:fake%40password@ep-demo.us-east-2.aws.neon.tech/techbrief';
const production = (url: string) =>
  new ConfigService({ NODE_ENV: 'production', DATABASE_URL: url });

describe('database connection', () => {
  it('keeps development on the local PostgreSQL settings', () => {
    expect(
      poolConfig(
        new ConfigService({
          NODE_ENV: 'development',
          POSTGRES_HOST: 'postgres',
          POSTGRES_PORT: '5433',
        }),
      ),
    ).toMatchObject({ host: 'postgres', port: 5433 });
  });

  it('requires authenticated TLS and bounded direct connections', () => {
    expect(
      poolConfig(
        production(direct + '?sslmode=verify-full&channel_binding=require'),
      ),
    ).toMatchObject({
      host: 'ep-demo.us-east-2.aws.neon.tech',
      user: 'user',
      password: 'fake@password',
      database: 'techbrief',
      ssl: { rejectUnauthorized: true },
      max: 2,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    });
  });

  it.each([
    '',
    'not a url',
    direct,
    direct + '?sslmode=require',
    direct.replace('ep-demo.', 'ep-demo-pooler.') + '?sslmode=verify-full',
    direct.replace('.tech/', '.tech.example/') + '?sslmode=verify-full',
    direct.replace('postgresql:', 'https:') + '?sslmode=verify-full',
    direct + '?sslmode=verify-full&sslmode=disable',
    direct + '?sslmode=verify-full&host=example.org',
    direct + '?sslmode=verify-full&ssl=no-verify',
  ])(
    'rejects invalid production settings #%# without printing the URL',
    (url) => {
      expect(() => poolConfig(production(url))).toThrow(
        /^INVALID_DATABASE_URL$/,
      );
    },
  );

  afterEach(() => {
    jest.useRealTimers();
  });

  it('waits two seconds, then retries the initial connection only once', async () => {
    jest.useFakeTimers();
    const connect = jest.fn().mockRejectedValue({ code: 'ECONNRESET' });
    const result = expect(
      checkConnection({ connect } as never),
    ).rejects.toThrow('DATABASE_UNAVAILABLE');
    await jest.advanceTimersByTimeAsync(1_999);
    expect(connect).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await result;
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('releases a successful connection and never retries authentication errors', async () => {
    const release = jest.fn();
    const connect = jest
      .fn()
      .mockResolvedValueOnce({ release })
      .mockRejectedValue({ code: '28P01' });
    await checkConnection({ connect } as never);
    expect(release).toHaveBeenCalledTimes(1);
    await expect(checkConnection({ connect } as never)).rejects.toThrow(
      'DATABASE_UNAVAILABLE',
    );
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
