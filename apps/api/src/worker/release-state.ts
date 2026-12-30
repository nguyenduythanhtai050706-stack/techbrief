import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { DatabaseService } from '../database/database.service';
import { checkConnection, poolConfig } from '../database/pool-config';

export class ReleaseState {
  constructor(private readonly db: DatabaseService) {}

  async begin(runId: string, previousDeployment: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE worker_state SET pending_run = $1, previous_deployment = $2
       WHERE singleton AND pending_run IS NULL RETURNING singleton`,
      [runId, previousDeployment === 'none' ? null : previousDeployment],
    );
    if (result.rows.length !== 1) throw new Error('RELEASE_PENDING');
  }

  async finish(runId: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE worker_state SET pending_run = NULL, previous_deployment = NULL
       WHERE singleton AND pending_run = $1 RETURNING singleton`,
      [runId],
    );
    if (result.rows.length !== 1) throw new Error('RELEASE_NOT_OWNED');
  }
}

async function main() {
  const command = process.argv[2];
  const runId =
    process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT;
  const previous = process.env.PAGES_PRODUCTION_ID ?? '';
  if (
    process.env.NODE_ENV !== 'production' ||
    !/^\d+-\d+$/.test(runId) ||
    !/^[a-zA-Z0-9-]+$/.test(previous)
  )
    throw new Error();
  const pool = new Pool(poolConfig(new ConfigService()));
  pool.on('error', () => console.warn('DATABASE_IDLE_CONNECTION_ERROR'));
  try {
    await checkConnection(pool);
    const state = new ReleaseState(new DatabaseService(pool));
    if (command === 'begin') await state.begin(runId, previous);
    else if (command === 'finish') await state.finish(runId);
    else throw new Error();
    console.log(JSON.stringify({ stage: command, runId, previous }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('RELEASE_STATE_FAILED');
    process.exitCode = 1;
  });
}
