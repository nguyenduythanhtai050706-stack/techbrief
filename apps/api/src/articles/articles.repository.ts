import { couponSql } from './publisher-filter';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import type {
  ArticleListQuery,
  ArticlePersistenceInput,
  ArticlePersistenceOutcome,
  ArticleRecord,
  ArticleSourceView,
  ArticleView,
} from './article.types';
import { isLikelySameStory } from './article-story-matcher';

interface ArticleViewRow {
  translations?: ArticleView['translations'];
  id: number;
  canonical_url: string;
  title: string;
  summary: string | null;
  published_at: Date | string | null;
  author: string | null;
  categories: string[];
  image_url?: string | null;
  created_at: Date | string;
  last_seen_at: Date | string;
  sources: ArticleSourceView[];
}

interface StoryMatchRow extends ArticleRecord {
  title: string;
}

export interface ExportRow {
  id: number;
  categories: string[];
  revision: string;
  hidden?: boolean;
}

const exportIndex = `SELECT id, effective_categories AS categories,
  (EXTRACT(EPOCH FROM GREATEST(created_at, last_seen_at, brief_generated_at))
    * 1000000)::bigint::text AS revision, (${couponSql}) AS hidden FROM articles article`;

@Injectable()
export class ArticlesRepository {
  constructor(private readonly database: DatabaseService) {}

  async listExportIndex(): Promise<ExportRow[]> {
    const result = await this.database.query<ExportRow>(
      exportIndex +
        ' ORDER BY COALESCE(published_at, created_at) DESC, id DESC',
    );
    return result.rows;
  }

  private async estimateBytes(sql: string, values: unknown[]): Promise<number> {
    // Include JSON keys and per-row overhead before moving data off Neon.
    const result = await this.database.query<{ bytes: string }>(
      `SELECT COALESCE(sum(octet_length(row_to_json(r)::text) + 64),0)::text AS bytes
       FROM (${sql}) r`,
      values,
    );
    return Number(result.rows[0].bytes);
  }

  estimateIndexBytes(): Promise<number> {
    return this.estimateBytes(exportIndex, []);
  }

  private exportSelection(): string {
    return this.articleSelect('WHERE article.id = ANY($1::int[])');
  }

  estimateArticleBytes(ids: number[]): Promise<number> {
    return this.estimateBytes(this.exportSelection(), [ids]);
  }

  async listByIds(ids: number[]): Promise<ArticleView[]> {
    const result = await this.database.query<ArticleViewRow>(
      this.exportSelection() + ' ORDER BY article.id',
      [ids],
    );
    return result.rows.map((row) => this.mapArticle(row));
  }

  async list(
    query: ArticleListQuery,
  ): Promise<{ items: ArticleView[]; totalItems: number }> {
    const { where, values } = this.buildFilterClause(query);
    const total = await this.database.query<{ total_items: number }>(
      `SELECT COUNT(*)::int AS total_items
       FROM articles article
       ${where}`,
      values,
    );
    const paginationValues = [
      ...values,
      query.limit,
      (query.page - 1) * query.limit,
    ];
    const rows = await this.database.query<ArticleViewRow>(
      `${this.articleSelect(where)}
       ORDER BY COALESCE(article.published_at, article.created_at) DESC, article.id DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      paginationValues,
    );

    return {
      totalItems: total.rows[0]?.total_items ?? 0,
      items: rows.rows.map((row) => this.mapArticle(row)),
    };
  }

  async findById(id: number): Promise<ArticleView | null> {
    const result = await this.database.query<ArticleViewRow>(
      `${this.articleSelect(`WHERE article.id = $1 AND NOT (${couponSql})`)}`,
      [id],
    );

    return result.rows[0] ? this.mapArticle(result.rows[0]) : null;
  }

  async persist(
    input: ArticlePersistenceInput,
  ): Promise<ArticlePersistenceOutcome> {
    const existing = await this.findExisting(input);
    if (existing) {
      await this.markDuplicate(existing, input);
      return 'duplicate';
    }

    try {
      await this.insertWithSource(input);
      return 'inserted';
    } catch (error: unknown) {
      if ((error as { code?: string }).code !== '23505') throw error;
      const racedArticle = await this.findExisting(input);
      if (!racedArticle) throw error;
      await this.markDuplicate(racedArticle, input);
      return 'duplicate';
    }
  }

  private async findExisting(
    input: ArticlePersistenceInput,
  ): Promise<ArticleRecord | null> {
    const canonicalOrProvenance = await this.database.query<ArticleRecord>(
      `SELECT article.id, article.canonical_url, article.content_fingerprint
       FROM articles article
       WHERE article.canonical_url = $1
          OR EXISTS (
            SELECT 1 FROM article_sources provenance
            WHERE provenance.article_id = article.id
              AND provenance.source_id = $2
              AND provenance.external_id = $3
          )
       ORDER BY CASE WHEN article.canonical_url = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [input.canonicalUrl, input.sourceId, input.externalId],
    );
    if (canonicalOrProvenance.rows[0]) return canonicalOrProvenance.rows[0];
    if (input.contentFingerprint !== null) {
      const fingerprint = await this.database.query<ArticleRecord>(
        'SELECT id, canonical_url, content_fingerprint FROM articles WHERE content_fingerprint = $1 LIMIT 1',
        [input.contentFingerprint],
      );
      if (fingerprint.rows[0]) return fingerprint.rows[0];
    }
    if (input.publishedAt === null) return null;

    const candidates = await this.database.query<StoryMatchRow>(
      `SELECT article.id, article.canonical_url, article.content_fingerprint, article.title
       FROM articles article
       WHERE COALESCE(article.published_at, article.created_at)
         BETWEEN $1::timestamptz - INTERVAL '12 hours'
             AND $1::timestamptz + INTERVAL '12 hours'
         AND NOT EXISTS (
           SELECT 1 FROM article_sources same_source
           WHERE same_source.article_id = article.id
             AND same_source.source_id = $2
         )
       ORDER BY ABS(EXTRACT(EPOCH FROM (
         COALESCE(article.published_at, article.created_at) - $1::timestamptz
       ))) ASC
       LIMIT 50`,
      [input.publishedAt, input.sourceId],
    );

    return (
      candidates.rows.find((candidate) =>
        isLikelySameStory(input.title, candidate.title),
      ) ?? null
    );
  }

  private sourceValues(input: ArticlePersistenceInput) {
    return [
      input.sourceId,
      input.externalId,
      input.url,
      input.sourceText,
      input.sourceTextKind,
      input.sourceText
        ? createHash('sha256').update(input.sourceText).digest('hex')
        : null,
    ];
  }

  private async insertWithSource(
    input: ArticlePersistenceInput,
  ): Promise<void> {
    // A new article must never be visible without its first source.
    await this.database.query(
      `WITH inserted AS (
         INSERT INTO articles (
           canonical_url, content_fingerprint, title, summary, published_at, categories, author, image_url
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING id
       )
       INSERT INTO article_sources (
         article_id, source_id, external_id, article_url,
         source_text, source_text_kind, source_text_hash
       )
       SELECT id, $9, $10, $11, $12, $13, $14 FROM inserted`,
      [
        input.canonicalUrl,
        input.contentFingerprint,
        input.title,
        input.summary,
        input.publishedAt,
        JSON.stringify(input.categories),
        input.author,
        input.imageUrl ?? null,
        ...this.sourceValues(input),
      ],
    );
  }

  private async markDuplicate(
    article: ArticleRecord,
    input: ArticlePersistenceInput,
  ): Promise<void> {
    await this.database.query(
      'UPDATE articles SET last_seen_at = NOW() WHERE id = $1',
      [article.id],
    );
    await this.associate(article.id, input);
    if (input.categories.length > 0) {
      // Merge source labels atomically; the generated column classifies the union.
      await this.database.query(
        `UPDATE articles SET categories = (
          SELECT COALESCE(jsonb_agg(DISTINCT label), '[]'::jsonb)
          FROM jsonb_array_elements(
            (CASE WHEN jsonb_typeof(categories) = 'array' THEN categories ELSE '[]'::jsonb END)
            || $2::jsonb
          ) AS labels(label)
        ) WHERE id = $1`,
        [article.id, JSON.stringify(input.categories)],
      );
    }
    if (input.imageUrl) {
      await this.database.query(
        `UPDATE articles SET image_url = $2 WHERE id = $1 AND image_url IS DISTINCT FROM $2
          AND (image_url IS NULL OR
            ($2 !~* '^https?://(www[.])?engadget[.]com/img/' AND
             (canonical_url = $3 OR image_url ~* '^https?://(www[.])?engadget[.]com/img/')))`,
        [article.id, input.imageUrl, input.canonicalUrl],
      );
    }
  }

  private async associate(
    articleId: number,
    input: ArticlePersistenceInput,
  ): Promise<void> {
    await this.database.query(
      `INSERT INTO article_sources (
        article_id, source_id, external_id, article_url,
        source_text, source_text_kind, source_text_hash
      )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (article_id, source_id, external_id)
       DO UPDATE SET
         last_seen_at = NOW(),
         article_url = EXCLUDED.article_url,
         source_text = CASE
           WHEN EXCLUDED.source_text_hash IS NOT NULL
             AND article_sources.source_text_hash IS DISTINCT FROM EXCLUDED.source_text_hash
             THEN EXCLUDED.source_text
           ELSE article_sources.source_text
         END,
         source_text_kind = CASE
           WHEN EXCLUDED.source_text_hash IS NOT NULL
             AND article_sources.source_text_hash IS DISTINCT FROM EXCLUDED.source_text_hash
             THEN EXCLUDED.source_text_kind
           ELSE article_sources.source_text_kind
         END,
         source_text_hash = CASE
           WHEN EXCLUDED.source_text_hash IS NOT NULL
             AND article_sources.source_text_hash IS DISTINCT FROM EXCLUDED.source_text_hash
             THEN EXCLUDED.source_text_hash
           ELSE article_sources.source_text_hash
         END`,
      [articleId, ...this.sourceValues(input)],
    );
  }

  private buildFilterClause(query: ArticleListQuery): {
    where: string;
    values: unknown[];
  } {
    const conditions: string[] = ['NOT (' + couponSql + ')'];
    const values: unknown[] = [];

    if (query.sourceId !== null) {
      values.push(query.sourceId);
      conditions.push(
        `EXISTS (SELECT 1 FROM article_sources article_source_filter
         WHERE article_source_filter.article_id = article.id
           AND article_source_filter.source_id = $${values.length})`,
      );
    }
    if (query.from !== null) {
      values.push(query.from);
      conditions.push(
        `COALESCE(article.published_at, article.created_at) >= $${values.length}`,
      );
    }
    if (query.to !== null) {
      values.push(query.to);
      conditions.push(
        `COALESCE(article.published_at, article.created_at) <= $${values.length}`,
      );
    }
    if (query.category) {
      values.push(query.category);
      conditions.push(`article.effective_categories ? $${values.length}`);
    }

    return {
      where: conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`,
      values,
    };
  }

  private articleSelect(where: string): string {
    return `SELECT
      article.id,
      article.canonical_url,
      article.title,
      article.summary,
      article.published_at,
      article.author,
      article.effective_categories AS categories,
      article.translations,
      article.image_url,
      article.created_at,
      article.last_seen_at,
      COALESCE(
        jsonb_agg(
          jsonb_build_object('id', source.id, 'name', source.name, 'url', source.url)
          ORDER BY source.id ASC
        ) FILTER (WHERE source.id IS NOT NULL),
        '[]'::jsonb
      ) AS sources
    FROM articles article
    LEFT JOIN (
      SELECT DISTINCT article_id, source_id FROM article_sources
    ) article_source ON article_source.article_id = article.id
    LEFT JOIN sources source ON source.id = article_source.source_id
    ${where}
    GROUP BY article.id`;
  }

  private mapArticle(row: ArticleViewRow): ArticleView {
    return {
      id: row.id,
      canonicalUrl: row.canonical_url,
      title: row.title,
      summary: row.summary,
      ...(row.translations ? { translations: row.translations } : {}),
      publishedAt: this.toIsoString(row.published_at),
      author: row.author,
      categories: row.categories,
      imageUrl: row.image_url ?? null,
      createdAt: this.toIsoString(row.created_at),
      lastSeenAt: this.toIsoString(row.last_seen_at),
      sources: row.sources,
    };
  }

  private toIsoString(value: Date | string): string;
  private toIsoString(value: Date | string | null): string | null;
  private toIsoString(value: Date | string | null): string | null {
    if (value === null) return null;
    return value instanceof Date ? value.toISOString() : value;
  }
}
