import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { WorkerService } from './worker.service';
import { ArticlesModule } from '../articles/articles.module';
import { SnapshotService } from './snapshot.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    ArticlesModule,
    IngestionModule,
  ],
  providers: [WorkerService, SnapshotService],
})
export class WorkerModule {}
