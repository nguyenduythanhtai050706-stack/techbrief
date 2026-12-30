import type { ConfigService } from '@nestjs/config';
import type { Pool, PoolConfig } from 'pg';

export function poolConfig(config: ConfigService): PoolConfig {
  if (config.get('NODE_ENV') !== 'production') {
    return {
      host: config.get<string>('POSTGRES_HOST', 'localhost'),
      port: Number(config.get<string>('POSTGRES_PORT', '5432')),
      database: config.get<string>('POSTGRES_DB', 'techbrief'),
      user: config.get<string>('POSTGRES_USER', 'techbrief'),
      password: config.get<string>(
        'POSTGRES_PASSWORD',
        'techbrief_dev_password',
      ),
    };
  }

  try {
    const url = new URL(config.get<string>('DATABASE_URL', ''));
    const host = url.hostname.toLowerCase();
    const params = url.searchParams;
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$/.test(host) ||
      host.split('.')[0].endsWith('-pooler') ||
      (url.port && url.port !== '5432') ||
      !url.username ||
      !url.password ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.hash ||
      params.getAll('sslmode').length !== 1 ||
      params.get('sslmode') !== 'verify-full' ||
      [...params.keys()].some(
        (key) => !['sslmode', 'channel_binding'].includes(key),
      ) ||
      params.getAll('channel_binding').some((value) => value !== 'require')
    ) {
      throw new Error();
    }

    // Pass decoded fields only. pg connection strings can override TLS settings.
    const options = {
      host,
      port: 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
      ssl: { rejectUnauthorized: true },
      enableChannelBinding: true,
      max: 2,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    };
    return options;
  } catch {
    // URL parsing errors can contain the original credentials.
    throw new Error('INVALID_DATABASE_URL');
  }
}

export async function checkConnection(pool: Pool): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const client = await pool.connect();
      client.release();
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const transient =
        [
          'EAI_AGAIN',
          'ETIMEDOUT',
          'ECONNREFUSED',
          'ECONNRESET',
          '57P03',
          '08006',
        ].includes(code ?? '') ||
        (error instanceof Error &&
          /timeout expired|connection timeout|timeout exceeded/i.test(
            error.message,
          ));
      if (!transient || attempt === 1) throw new Error('DATABASE_UNAVAILABLE');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}
