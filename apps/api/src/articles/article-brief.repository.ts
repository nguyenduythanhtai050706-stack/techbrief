import { couponSql } from './publisher-filter';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import type { ArticleBriefV2 } from './article-brief.types';

export interface BriefInput {
  id: number;
  title: string;
  summary: string | null;
  input_hash: string;
  body_only?: boolean;
  body_text?: string | null;
}
export const BRIEF_SCHEMA_VERSION = 2;
export const BRIEF_PROMPT_VERSION = 'day-20-bilingual-body';
const inputHash = `md5(
  article.title || E'\\n' ||
  COALESCE((
    SELECT string_agg(
      COALESCE(provenance.source_text_hash, md5(COALESCE(provenance.source_text, article.summary, '')))::text,
      E'\\n' ORDER BY provenance.source_id, provenance.external_id
    )
    FROM article_sources provenance
    WHERE provenance.article_id = article.id
  ), md5(COALESCE(article.summary, ''))) ||
  E'\\n' || '${BRIEF_PROMPT_VERSION}'
)`;

@Injectable()
export class ArticleBriefRepository {
  constructor(private readonly database: DatabaseService) {}

  async claim(token: string, preferLong = false): Promise<BriefInput | null> {
    const result = await this.database.query<BriefInput>(
      `
      WITH candidate AS (
        SELECT article.id FROM articles AS article
        WHERE (
            ((translations #>> '{vi,body}' IS NULL OR translations #>> '{en,body}' IS NULL) AND EXISTS (
              SELECT 1 FROM article_sources src WHERE src.article_id = article.id
                AND length(trim(src.source_text)) > 0
            ))
            OR brief_input_hash IS DISTINCT FROM ${inputHash}
            OR brief_schema_version IS DISTINCT FROM ${BRIEF_SCHEMA_VERSION}
            OR brief_prompt_version IS DISTINCT FROM '${BRIEF_PROMPT_VERSION}'
          )
          AND (brief_lease_until IS NULL OR brief_lease_until < NOW())
          AND (brief_retry_at IS NULL OR brief_retry_at <= NOW())
          AND NOT (${couponSql})
          AND canonical_url ~ '^https?://'
        ORDER BY (brief_input_hash = ${inputHash}) IS TRUE DESC,
          (translations IS NULL) DESC,
          ($2::boolean AND EXISTS (
          SELECT 1 FROM article_sources AS src
          WHERE src.article_id = article.id AND length(src.source_text) >= 800
        )) DESC, COALESCE(published_at, created_at) DESC, id DESC
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE articles AS article SET brief_claim = $1, brief_lease_until = NOW() + INTERVAL '2 minutes'
      WHERE article.id = (SELECT id FROM candidate)
      RETURNING id, title, summary, ${inputHash} AS input_hash,
        (translations IS NOT NULL AND brief_input_hash = ${inputHash} AND brief_prompt_version = '${BRIEF_PROMPT_VERSION}' AND brief_schema_version = ${BRIEF_SCHEMA_VERSION}) AS body_only,
        (SELECT src.source_text FROM article_sources src WHERE src.article_id = article.id
         AND length(trim(src.source_text)) > 0
         ORDER BY (src.article_url = article.canonical_url) DESC NULLS LAST,
           length(src.source_text) DESC, src.source_id, src.external_id LIMIT 1) AS body_text`,
      [token, preferLong],
    );
    return result.rows[0] ?? null;
  }

  async save(
    input: BriefInput,
    token: string,
    model: string,
    brief: ArticleBriefV2,
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE articles AS article SET
      translations = $3::jsonb, ai_categories = $4::jsonb, brief_input_hash = $5,
      brief_model = $6, brief_schema_version = $7, brief_prompt_version = $8,
      brief_generated_at = NOW(), brief_error = NULL,
      brief_retry_at = NULL, brief_claim = NULL, brief_lease_until = NULL
      WHERE article.id = $1 AND brief_claim = $2 AND ${inputHash} = $5 RETURNING article.id`,
      [
        input.id,
        token,
        JSON.stringify({
          schemaVersion: brief.schemaVersion,
          en: brief.en,
          vi: brief.vi,
          evidence: brief.evidence,
          evidenceLevel: brief.evidenceLevel,
        }),
        JSON.stringify(brief.categories),
        input.input_hash,
        model,
        BRIEF_SCHEMA_VERSION,
        BRIEF_PROMPT_VERSION,
      ],
    );
    return result.rows.length > 0;
  }

  async saveBody(
    input: BriefInput,
    token: string,
    body: { en: string; vi: string },
  ): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE articles AS article SET
        translations = jsonb_set(jsonb_set(translations, '{en,body}', to_jsonb($3::text)), '{vi,body}', to_jsonb($4::text)),
        brief_generated_at = NOW(), brief_error = NULL, brief_retry_at = NULL,
        brief_claim = NULL, brief_lease_until = NULL
        WHERE article.id = $1 AND brief_claim = $2 AND brief_input_hash = $5 AND ${inputHash} = $5
        RETURNING article.id`,
      [input.id, token, body.en, body.vi, input.input_hash],
    );
    return result.rows.length > 0;
  }

  async fail(id: number, token: string, code: string): Promise<void> {
    await this.database.query(
      `UPDATE articles SET brief_claim = NULL, brief_lease_until = NULL,
      brief_error = $3, brief_retry_at = NOW() + INTERVAL '1 hour'
      WHERE id = $1 AND brief_claim = $2`,
      [id, token, code],
    );
  }
}
