import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

export type WorkerBlock = 'RELEASE_PENDING' | 'STORAGE_LIMIT' | 'WORKER_LIMIT';

@Injectable()
export class UsageService {
  constructor(private readonly db: DatabaseService) {}

  async reserve(
    bucket: string,
    amount: number,
    limit: number,
  ): Promise<boolean> {
    if (
      !Number.isSafeInteger(amount) ||
      !Number.isSafeInteger(limit) ||
      amount <= 0 ||
      amount > limit
    )
      return false;

    // PostgreSQL checks the limit on the locked row even for competing runs.
    const result = await this.db.query(
      `INSERT INTO worker_usage (bucket, used)
       VALUES ($1, $2)
       ON CONFLICT (bucket) DO UPDATE SET used = worker_usage.used + EXCLUDED.used
       WHERE worker_usage.used <= $3::bigint - EXCLUDED.used
       RETURNING used`,
      [bucket, amount, limit],
    );
    return result.rows.length === 1;
  }

  reserveRebuild(bytes: number, now = new Date()): Promise<boolean> {
    return this.reserve(
      `rebuild:${now.toISOString().slice(0, 7)}`,
      bytes,
      200_000_000,
    );
  }

  async startWorker(now = new Date()): Promise<'ok' | WorkerBlock> {
    const { rows } = await this.db.query<{
      bytes: string;
      pending_run: string | null;
    }>(
      'SELECT pg_database_size(current_database()) AS bytes, pending_run FROM worker_state WHERE singleton',
    );
    const state = rows[0];
    if (!state || state.pending_run !== null) return 'RELEASE_PENDING';
    const bytes = Number(state.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes >= 800_000_000)
      return 'STORAGE_LIMIT';

    const month = now.toISOString().slice(0, 7);
    return (await this.reserve(`worker:${month}`, 1, 200))
      ? 'ok'
      : 'WORKER_LIMIT';
  }
}
