import { Inject, Injectable, Optional } from '@nestjs/common';
import { pageImage } from './feed-reader.service';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { NormalizedArticlePreview } from './ingestion.types';
import { ArticleContentExtractor } from './article-content-extractor';

export const ARTICLE_EVIDENCE_NETWORK = Symbol('ARTICLE_EVIDENCE_NETWORK');
export const MIN_USEFUL_SOURCE_LENGTH = 800;
const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 1_000_000;

export interface ArticleEvidenceNetwork {
  fetch: typeof globalThis.fetch;
  lookup: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>;
}

function hostAllowed(target: string, registered: string): boolean {
  const normalize = (hostname: string) =>
    hostname.replace(/^(?:www|feeds?|rss)\./i, '');
  const normalizedTarget = normalize(target);
  const normalizedRegistered = normalize(registered);
  return (
    normalizedTarget === normalizedRegistered ||
    normalizedTarget.endsWith(`.${normalizedRegistered}`) ||
    normalizedRegistered.endsWith(`.${normalizedTarget}`)
  );
}

async function readLimitedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let html = '';
  let remaining = MAX_RESPONSE_BYTES;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return html + decoder.decode();
    const offset = Math.max(0, html.length - 16);
    html += decoder.decode(value.subarray(0, remaining), { stream: true });
    remaining -= value.byteLength;
    // Ignore large hydration payloads and comments after the main story.
    const end = html.indexOf('</article>', offset);
    if (end >= 0 && /<article\b/i.test(html)) {
      await reader.cancel();
      return html.slice(0, end + '</article>'.length);
    }
    if (remaining < 0) {
      await reader.cancel();
      throw new Error('PAGE_TOO_LARGE');
    }
  }
}

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  )
    return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  const ipv4 = mapped ?? (isIP(normalized) === 4 ? normalized : null);
  if (!ipv4) return false;
  const [a, b] = ipv4.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

@Injectable()
export class ArticleEvidenceFetcher {
  private readonly network: ArticleEvidenceNetwork;

  constructor(
    private readonly extractor: ArticleContentExtractor,
    @Optional()
    @Inject(ARTICLE_EVIDENCE_NETWORK)
    network?: ArticleEvidenceNetwork,
  ) {
    this.network = network ?? {
      fetch: globalThis.fetch,
      lookup: async (hostname) =>
        lookup(hostname, { all: true, verbatim: true }),
    };
  }

  async enrich(
    preview: NormalizedArticlePreview,
    registeredSourceUrl: string,
  ): Promise<NormalizedArticlePreview> {
    if (
      preview.imageUrl &&
      !/^https?:\/\/(?:www\.)?engadget\.com\/img\//i.test(preview.imageUrl) &&
      (preview.sourceText?.length ?? 0) >= MIN_USEFUL_SOURCE_LENGTH &&
      !preview.sourceText?.endsWith('...')
    ) {
      return preview;
    }

    try {
      const feed = new URL(registeredSourceUrl);
      const registeredHost =
        feed.href === 'https://feeds.feedburner.com/tinhte/'
          ? 'tinhte.vn'
          : feed.hostname.toLowerCase();
      let current = new URL(preview.url);

      for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
        await this.assertSafeUrl(current, registeredHost);
        const response = await this.network.fetch(current, {
          headers: { 'User-Agent': 'TechBrief/0.1' },
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        });

        if (response.status >= 300 && response.status < 400) {
          if (redirect === MAX_REDIRECTS) throw new Error('TOO_MANY_REDIRECTS');
          const location = response.headers.get('location');
          if (!location) throw new Error('INVALID_REDIRECT');
          current = new URL(location, current);
          continue;
        }

        if (
          response.status !== 200 ||
          response.headers.has('x-amzn-waf-action')
        )
          throw new Error('PAGE_FETCH_FAILED');
        const contentType =
          response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!contentType.startsWith('text/html'))
          throw new Error('UNSUPPORTED_CONTENT');
        const declaredLength = Number(
          response.headers.get('content-length') ?? 0,
        );
        if (declaredLength > MAX_RESPONSE_BYTES)
          throw new Error('PAGE_TOO_LARGE');
        const html = await readLimitedBody(response);
        const imageUrl = pageImage(html, preview.imageUrl, current.href);
        const enriched =
          imageUrl && imageUrl !== preview.imageUrl
            ? { ...preview, imageUrl }
            : preview;
        const extracted = this.extractor.extract(html);
        if (!extracted || extracted.length <= (preview.sourceText?.length ?? 0))
          return enriched;
        return { ...enriched, sourceText: extracted, sourceTextKind: 'page' };
      }
    } catch {
      return preview;
    }

    return preview;
  }

  private async assertSafeUrl(url: URL, registeredHost: string): Promise<void> {
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error('INVALID_PROTOCOL');
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'localhost' || !hostAllowed(hostname, registeredHost)) {
      throw new Error('UNREGISTERED_HOST');
    }
    const addresses = await this.network.lookup(hostname);
    if (
      addresses.length === 0 ||
      addresses.some(({ address }) => isPrivateAddress(address))
    ) {
      throw new Error('PRIVATE_ADDRESS');
    }
  }
}
