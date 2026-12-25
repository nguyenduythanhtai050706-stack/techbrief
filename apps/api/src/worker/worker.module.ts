import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { IngestionModule } from '../ingestion/ingestion.module';
import { WorkerService } from './worker.service';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), IngestionModule],
  providers: [WorkerService],
})
export class WorkerModule {}
