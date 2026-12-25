import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ArticleDeduplicator } from './article-deduplicator';
import { ArticlePersistenceService } from './article-persistence.service';
import { ArticlesController } from './articles.controller';
import { ArticlesQueryService } from './articles-query.service';
import { ArticlesRepository } from './articles.repository';
import { ConfigModule } from '@nestjs/config';
import { ArticleBriefRepository } from './article-brief.repository';
import { ArticleBriefService } from './article-brief.service';
import { GeminiBriefService } from './gemini-brief.service';
import { ArticleEvidenceService } from './article-evidence.service';

@Module({
  imports: [ConfigModule, DatabaseModule],
  controllers: [ArticlesController],
  providers: [
    ArticleBriefRepository,
    ArticleBriefService,
    GeminiBriefService,
    ArticleEvidenceService,
    ArticleDeduplicator,
    ArticlesRepository,
    ArticlePersistenceService,
    ArticlesQueryService,
  ],
  exports: [ArticlePersistenceService, ArticleBriefService],
})
export class ArticlesModule {}
