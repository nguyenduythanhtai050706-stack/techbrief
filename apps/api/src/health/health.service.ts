import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import type { HealthCheckResult } from './health.types';

@Injectable()
export class HealthService {
  constructor(private readonly database: DatabaseService) {}

  async check(): Promise<HealthCheckResult> {
    try {
      await this.database.query('SELECT 1');
      return { statusCode: 200, body: { status: 'ok', postgres: 'up' } };
    } catch {
      return {
        statusCode: 503,
        body: { status: 'degraded', postgres: 'down' },
      };
    }
  }
}
