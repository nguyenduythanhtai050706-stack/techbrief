import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { POSTGRES_POOL } from './database.constants';
import { DatabaseService } from './database.service';
import { checkConnection, poolConfig } from './pool-config';
import { UsageService } from './usage.service';

@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: POSTGRES_POOL,
      inject: [ConfigService],
      useFactory: async (config: ConfigService): Promise<Pool> => {
        const pool = new Pool(poolConfig(config));
        pool.on('error', () => console.warn('DATABASE_IDLE_CONNECTION_ERROR'));
        if (config.get('NODE_ENV') === 'production') {
          try {
            await checkConnection(pool);
          } catch (error) {
            await pool.end();
            throw error;
          }
        }
        return pool;
      },
    },
    DatabaseService,
    UsageService,
  ],
  exports: [DatabaseService, UsageService],
})
export class DatabaseModule {}
