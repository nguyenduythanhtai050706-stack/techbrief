// Shared by the static reader and the exporter. Keep this module browser-safe.
export type IndexItem = { id: number; categories: string[] };
export type BlockInfo = { revision: string; sha256: string };
export type SnapshotIndex = {
  schemaVersion: 1;
  generatedAt: string;
  items: IndexItem[];
  blocks: Record<string, BlockInfo>;
};

export function blockId(id: number): string {
  return String(Math.floor((id - 1) / 48));
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('INVALID_SNAPSHOT');
}
function text(value: string) {
  check(typeof value === 'string' && value.trim());
  return value;
}
function positive(id: number) {
  check(Number.isSafeInteger(id) && id > 0);
  return id;
}
function link(value: string) {
  const url = new URL(text(value));
  check(
    (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password,
  );
  return value;
}

export function groupItems(items: IndexItem[]) {
  check(Array.isArray(items) && items.length);
  const groups = new Map<string, IndexItem[]>();
  const ids = new Set<number>();
  for (const item of items) {
    const key = blockId(positive(item.id));
    check(!ids.has(item.id));
    ids.add(item.id);
    check(
      Array.isArray(item.categories) &&
        item.categories.length &&
        item.categories.every((c) =>
          ['AI', 'Products', 'Technology'].includes(c),
        ),
    );
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

export function readIndex(value: unknown): SnapshotIndex {
  const index = value as SnapshotIndex;
  check(
    index?.schemaVersion === 1 &&
      Number.isFinite(Date.parse(text(index.generatedAt))),
  );
  const groups = groupItems(index.items);
  check(
    index.blocks &&
      !Array.isArray(index.blocks) &&
      Object.keys(index.blocks).length === groups.size,
  );
  for (const key of groups.keys()) {
    const info = index.blocks[key];
    check(
      info &&
        /^\d+$/.test(text(info.revision)) &&
        /^[a-f0-9]{64}$/.test(text(info.sha256)),
    );
  }
  return index;
}

type Locale = { title: string; summary: string };
type Detail = Locale & {
  body?: string;
  feedSummary: string;
  keyPoints: { text: string; evidenceIds: string[] }[];
};
type Translations =
  | Record<'en' | 'vi', Locale>
  | {
      schemaVersion: 2;
      en: Detail;
      vi: Detail;
      evidenceLevel: 'rich' | 'limited';
      evidence: {
        id: string;
        sourceId: number;
        sourceName: string;
        sourceUrl: string;
      }[];
    };
export type PublicArticle = IndexItem & {
  canonicalUrl: string;
  title: string;
  summary: string | null;
  imageUrl?: string | null;
  publishedAt: string | null;
  sources: { id: number; name: string }[];
  translations?: Translations;
};

function translations(value: Translations): Translations {
  const basic = (locale: Locale) => ({
    title: text(locale.title),
    summary: text(locale.summary),
  });
  if (!('schemaVersion' in value))
    return { en: basic(value.en), vi: basic(value.vi) };
  check(
    value.schemaVersion === 2 &&
      ['rich', 'limited'].includes(value.evidenceLevel),
  );
  check(Array.isArray(value.evidence) && value.evidence.length);
  const evidence = value.evidence.map((e) => ({
    id: text(e.id),
    sourceId: positive(e.sourceId),
    sourceName: text(e.sourceName),
    sourceUrl: link(e.sourceUrl),
  }));
  const ids = new Set(evidence.map((e) => e.id));
  const detail = (locale: Detail) => {
    check(
      Array.isArray(locale.keyPoints) &&
        locale.keyPoints.length >=
          (value.evidenceLevel === 'limited' ? 1 : 3) &&
        locale.keyPoints.length <= 5,
    );
    const keyPoints = locale.keyPoints.map((point) => {
      check(
        Array.isArray(point.evidenceIds) &&
          point.evidenceIds.length &&
          point.evidenceIds.every((id) => ids.has(id)),
      );
      return { text: text(point.text), evidenceIds: point.evidenceIds };
    });
    return {
      ...basic(locale),
      ...(locale.body !== undefined ? { body: text(locale.body) } : {}),
      feedSummary: text(locale.feedSummary),
      keyPoints,
    };
  };
  return {
    schemaVersion: 2,
    en: detail(value.en),
    vi: detail(value.vi),
    evidenceLevel: value.evidenceLevel,
    evidence,
  };
}

// Reconstruct nested objects as well as the top level to exclude private fields.
export function publicArticle(article: PublicArticle): PublicArticle {
  check(article.summary === null || typeof article.summary === 'string');
  check(
    article.publishedAt === null ||
      Number.isFinite(Date.parse(text(article.publishedAt))),
  );
  check(Array.isArray(article.sources) && article.sources.length);
  return {
    id: positive(article.id),
    canonicalUrl: link(article.canonicalUrl),
    title: text(article.title),
    summary: article.summary,
    imageUrl: article.imageUrl == null ? null : link(article.imageUrl),
    publishedAt: article.publishedAt,
    categories: article.categories,
    sources: article.sources.map((s) => ({
      id: positive(s.id),
      name: text(s.name),
    })),
    ...(article.translations !== undefined
      ? { translations: translations(article.translations) }
      : {}),
  };
}

export function readBlock(
  value: unknown,
  expected: IndexItem[],
): PublicArticle[] {
  check(Array.isArray(value) && value.length === expected.length);
  const remaining = new Map(expected.map((item) => [item.id, item.categories]));
  return (value as PublicArticle[]).map((row) => {
    check(
      remaining.has(row.id) &&
        JSON.stringify(remaining.get(row.id)) ===
          JSON.stringify(row.categories),
    );
    remaining.delete(row.id);
    return publicArticle(row);
  });
}
