import { wiredCoupon } from '../articles/publisher-filter';
import { Inject, Injectable } from '@nestjs/common';
import { RSS_PARSER } from './ingestion.constants';
import type {
  FeedErrorCode,
  FeedParser,
  FeedReadResult,
  NormalizedArticlePreview,
  ParsedFeedItem,
} from './ingestion.types';
import { normalizeSourceText } from './source-text';

@Injectable()
export class FeedReaderError extends Error {
  constructor(public readonly code: FeedErrorCode) {
    super(code);
    this.name = 'FeedReaderError';
  }
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&#(\d+);?/g, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 10)),
    )
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function getHtmlImageUrls(html: string | undefined): string[] {
  if (!html) return [];

  const urls: string[] = [];
  const imageTags = html.match(/<img\b[^>]*>/gi) ?? [];

  for (const tag of imageTags) {
    for (const attribute of ['src', 'data-src']) {
      const match = tag.match(
        new RegExp(
          `\\b${attribute}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s>]+))`,
          'i',
        ),
      );
      const value = match?.[1] ?? match?.[2] ?? match?.[3];
      if (value) urls.push(decodeHtmlAttribute(value));
    }
  }

  return urls;
}

// Engadget gallery URLs can serve a WAF challenge to embedded images.
export function preferredImage(
  candidates: Array<string | null | undefined>,
): string | null {
  const urls = candidates.filter(
    (url): url is string => !!url && isAbsoluteHttpUrl(url),
  );
  return (
    urls.find(
      (url) => !/^https?:\/\/(?:www\.)?engadget\.com\/img\//i.test(url),
    ) ??
    urls[0] ??
    null
  );
}

export function pageImage(
  html: string,
  original?: string | null,
  base?: string,
) {
  const urls = [original];
  for (const tag of html.match(/<meta\s[^>]*>/gi) ?? []) {
    if (
      !/\s(?:name|property)=["'](?:og:image(?::secure_url)?|twitter:image)["']/i.test(
        tag,
      )
    )
      continue;
    const url = tag.match(/\scontent=["']([^"']+)["']/i)?.[1];
    if (url) urls.push(decodeHtmlAttribute(url));
  }
  const article = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  urls.push(...getHtmlImageUrls(article));
  return preferredImage(
    urls.map((url) => {
      if (!url || !base) return url;
      try {
        return new URL(url, base).href;
      } catch {
        return null;
      }
    }),
  );
}

function getImageUrl(item: ParsedFeedItem): string | null {
  const candidates = [
    ...(item.mediaThumbnail ?? []).map((entry) => entry.$?.url),
    ...(item.mediaContent ?? [])
      .filter(({ $: attributes }) =>
        attributes?.type
          ? attributes.type.toLowerCase().startsWith('image/')
          : attributes?.medium === 'image',
      )
      .map((entry) => entry.$?.url),
    item.enclosure?.type?.toLowerCase().startsWith('image/')
      ? item.enclosure.url
      : undefined,
    ...getHtmlImageUrls(item.contentEncoded),
    ...getHtmlImageUrls(item.content),
  ];
  return preferredImage(candidates);
}

export class FeedReaderService {
  constructor(@Inject(RSS_PARSER) private readonly parser: FeedParser) {}

  private async fetchFeed(
    url: string,
    retry = true,
  ): ReturnType<FeedParser['parseURL']> {
    try {
      return await this.parser.parseURL(url);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // rss-parser reports HTTP failures and its own timer only via message.
      const message = error instanceof Error ? error.message : '';
      const transient =
        [
          'EAI_AGAIN',
          'ETIMEDOUT',
          'ECONNREFUSED',
          'ECONNRESET',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(code ?? '') ||
        /^Request timed out after \d+ms$/.test(message) ||
        /^Status code (408|500|502|503|504)$/.test(message);
      if (transient && retry) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return this.fetchFeed(url, false);
      }
      if (
        transient ||
        code === 'ENOTFOUND' ||
        /^Status code \d{3}$/.test(message)
      ) {
        throw new FeedReaderError('FETCH_FAILED');
      }

      throw new FeedReaderError('PARSE_FAILED');
    }
  }

  async read(url: string): Promise<FeedReadResult> {
    const feed = await this.fetchFeed(url);
    if (!Array.isArray(feed.items)) {
      throw new FeedReaderError('INVALID_FEED');
    }

    const items: NormalizedArticlePreview[] = [];
    let skippedItems = 0;

    for (const item of feed.items.slice(0, 50)) {
      if (
        typeof item.title !== 'string' ||
        !item.title.trim() ||
        !item.link ||
        !isAbsoluteHttpUrl(item.link) ||
        wiredCoupon(item.link, item.title)
      ) {
        skippedItems += 1;
        continue;
      }

      const parsedDate = item.isoDate ? new Date(item.isoDate) : null;
      const publishedAt =
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toISOString()
          : null;
      const fullSourceText =
        normalizeSourceText(item.contentEncoded) ??
        normalizeSourceText(item.content);
      const excerptSourceText = normalizeSourceText(item.contentSnippet);
      const sourceText = fullSourceText ?? excerptSourceText;

      items.push({
        externalId: item.guid || item.link,
        title: item.title,
        url: item.link,
        summary: item.contentSnippet ?? item.content ?? null,
        sourceText,
        sourceTextKind: fullSourceText
          ? 'rss_full'
          : excerptSourceText
            ? 'rss_excerpt'
            : 'unavailable',
        publishedAt,
        author: item.creator ?? item.author ?? null,
        categories: item.categories ?? [],
        imageUrl: getImageUrl(item),
      });
    }

    return { items, skippedItems };
  }
}
