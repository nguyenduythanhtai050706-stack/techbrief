import { FeedReaderService } from './feed-reader.service';

it('filters only WIRED coupon posts before enrichment', async () => {
  const parseURL = async () => ({
    items: [
      'www.wired.com/story/ulta-coupon/',
      'www.wired.com/story/lenovo-coupon-code/',
      'www.wired.com/story/disney-plus-discounts/',
      'wired.com/story/dell-promo-codes/',
      'wired.com/story/laptop-review/',
      'other.example/story/ulta-coupon/',
    ].map((path) => ({
      title: path.endsWith('discounts/') ? 'Disney Plus Promo Codes' : 'Shop',
      link: 'https://' + path,
    })),
  });
  const feed = await new FeedReaderService({ parseURL }).read(
    'https://www.wired.com/feed/rss',
  );
  expect(feed.items.map((item) => item.url)).toEqual([
    'https://wired.com/story/laptop-review/',
    'https://other.example/story/ulta-coupon/',
  ]);
});

describe('bounded feed retry', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('waits two seconds before recovering from an RSS parser timeout', async () => {
    const parseURL = jest
      .fn()
      .mockRejectedValueOnce(new Error('Request timed out after 10000ms'))
      .mockResolvedValueOnce({ items: [] });
    const result = expect(
      new FeedReaderService({ parseURL }).read('https://example.test/rss'),
    ).resolves.toEqual({ items: [], skippedItems: 0 });
    await jest.advanceTimersByTimeAsync(1999);
    expect(parseURL).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await result;
    expect(parseURL).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Status code 503', 'FETCH_FAILED', 2],
    ['Status code 429', 'FETCH_FAILED', 1],
    ['Unable to parse XML.', 'PARSE_FAILED', 1],
  ] as const)('bounds attempts for %s', async (message, code, attempts) => {
    const parseURL = jest.fn().mockRejectedValue(new Error(message));
    const result = expect(
      new FeedReaderService({ parseURL }).read('https://example.test/rss'),
    ).rejects.toMatchObject({ code });
    await jest.advanceTimersByTimeAsync(4000);
    await result;
    expect(parseURL).toHaveBeenCalledTimes(attempts);
  });
});

describe('FeedReaderService', () => {
  it('rejects blank titles and credentialed links, and drops credentialed images before storage', async () => {
    const link = 'https://example.test/story';
    const parseURL = jest.fn().mockResolvedValue({
      items: [
        { title: '  ', link },
        { title: 'Private', link: 'https://user:pass@example.test/private' },
        {
          title: 'Valid',
          link,
          enclosure: {
            type: 'image/png',
            url: 'https://user@example.test/image',
          },
        },
      ],
    });
    const result = await new FeedReaderService({ parseURL }).read(link);
    expect(result.skippedItems).toBe(2);
    expect(result.items).toMatchObject([{ title: 'Valid', imageUrl: null }]);
  });

  it('reads and normalizes one feed item', async () => {
    const parser = {
      parseURL: jest.fn().mockResolvedValue({
        items: [
          {
            guid: 'guid-1',
            link: 'https://example.com/article-1',
            title: 'Article 1',
          },
        ],
      }),
    };

    const service = new FeedReaderService(parser);

    await expect(service.read('https://example.com/feed.xml')).resolves.toEqual(
      {
        items: [
          {
            externalId: 'guid-1',
            title: 'Article 1',
            url: 'https://example.com/article-1',
            summary: null,
            sourceText: null,
            sourceTextKind: 'unavailable',
            imageUrl: null,
            publishedAt: null,
            author: null,
            categories: [],
          },
        ],
        skippedItems: 0,
      },
    );

    expect(parser.parseURL).toHaveBeenCalledWith(
      'https://example.com/feed.xml',
    );
  });
});

it('prefers encoded content and normalizes unsafe HTML for evidence', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/evidence',
          title: 'Evidence article',
          contentEncoded:
            '<style>.hidden{display:none}</style><p>Full &amp; useful text.</p><script>alert(1)</script>',
          content: '<p>Less complete content</p>',
          contentSnippet: 'Short excerpt',
        },
      ],
    }),
  };

  const result = await new FeedReaderService(parser).read(
    'https://example.com/feed.xml',
  );

  expect(result.items[0]).toMatchObject({
    summary: 'Short excerpt',
    sourceText: 'Full & useful text.',
    sourceTextKind: 'rss_full',
  });
});

it('falls back to a normalized excerpt and caps stored evidence', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/excerpt',
          title: 'Excerpt article',
          contentSnippet: `<p>${'word '.repeat(10_000)}</p>`,
        },
      ],
    }),
  };

  const result = await new FeedReaderService(parser).read(
    'https://example.com/feed.xml',
  );

  expect(result.items[0].sourceTextKind).toBe('rss_excerpt');
  expect(result.items[0].sourceText?.length).toBeLessThanOrEqual(32_000);
  expect(result.items[0].sourceText).not.toContain('<p>');
});

it('uses content when contentEncoded is present but empty', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/content-fallback',
          title: 'Content fallback',
          contentEncoded: '   ',
          content: '<p>Useful Atom content.</p>',
          contentSnippet: 'Short excerpt',
        },
      ],
    }),
  };

  const result = await new FeedReaderService(parser).read(
    'https://example.com/feed.xml',
  );

  expect(result.items[0]).toMatchObject({
    sourceText: 'Useful Atom content.',
    sourceTextKind: 'rss_full',
  });
});

it('uses contentSnippet as the summary', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-2',
          title: 'Article 2',
          contentSnippet: 'Short summary',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 2',
        summary: 'Short summary',
      },
    ],
  });
});

it('normalizes isoDate to publishedAt', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-3',
          title: 'Article 3',
          isoDate: '2026-08-10T08:00:00Z',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 3',
        publishedAt: '2026-08-10T08:00:00.000Z',
      },
    ],
  });
});

it('falls back to author when creator is absent', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-5',
          title: 'Article 5',
          author: 'Grace Hopper',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 5',
        author: 'Grace Hopper',
      },
    ],
  });
});

it('keeps feed categories', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-6',
          title: 'Article 6',
          categories: ['AI', 'Cloud'],
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 6',
        categories: ['AI', 'Cloud'],
      },
    ],
  });
});

it('skips an item without a title', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-7',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(service.read('https://example.com/feed.xml')).resolves.toEqual({
    items: [],
    skippedItems: 1,
  });
});

it('normalizes multiple valid feed items', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          guid: 'guid-8',
          link: 'https://example.com/article-8',
          title: 'Article 8',
        },
        {
          guid: 'guid-9',
          link: 'https://example.com/article-9',
          title: 'Article 9',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  const result = await service.read('https://example.com/feed.xml');

  expect(result.items).toHaveLength(2);
  expect(result.items.map((item) => item.title)).toEqual([
    'Article 8',
    'Article 9',
  ]);
  expect(result.skippedItems).toBe(0);
});

it('uses null for an invalid isoDate', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-10',
          title: 'Article 10',
          isoDate: 'not-a-date',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 10',
        publishedAt: null,
      },
    ],
  });
});

it('returns at most 50 valid items', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: Array.from({ length: 51 }, (_, index) => ({
        guid: `guid-${index}`,
        link: `https://example.com/article-${index}`,
        title: `Article ${index}`,
      })),
    }),
  };

  const service = new FeedReaderService(parser);

  const result = await service.read('https://example.com/feed.xml');

  expect(result.items).toHaveLength(50);
  expect(result.skippedItems).toBe(0);
});

it('maps a network failure to FETCH_FAILED', async () => {
  const networkError = Object.assign(new Error('DNS lookup failed'), {
    code: 'ENOTFOUND',
  });

  const parser = {
    parseURL: jest.fn().mockRejectedValue(networkError),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'FETCH_FAILED',
  });
});

it('maps a parser failure to PARSE_FAILED', async () => {
  const parser = {
    parseURL: jest.fn().mockRejectedValue(new Error('malformed XML')),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'PARSE_FAILED',
  });
});

it('uses creator as the author', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/article-4',
          title: 'Article 4',
          creator: 'Ada Lovelace',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Article 4',
        author: 'Ada Lovelace',
      },
    ],
  });
});

it('maps a parsed feed without an items array to INVALID_FEED', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({}),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'INVALID_FEED',
  });
});

it('uses content as the summary when contentSnippet is absent', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: 'https://example.com/atom-1',
          title: 'Atom article',
          content: '<p>Atom body</p>',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/atom.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        title: 'Atom article',
        summary: '<p>Atom body</p>',
      },
    ],
  });
});

it('skips an item with a relative link', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          link: '/article-1',
          title: 'Relative article',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(service.read('https://example.com/feed.xml')).resolves.toEqual({
    items: [],
    skippedItems: 1,
  });
});

it('falls back to the link when guid is empty', async () => {
  const parser = {
    parseURL: jest.fn().mockResolvedValue({
      items: [
        {
          guid: '',
          link: 'https://example.com/article-1',
          title: 'Article 1',
        },
      ],
    }),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).resolves.toMatchObject({
    items: [
      {
        externalId: 'https://example.com/article-1',
      },
    ],
  });
});

it('maps a timeout to FETCH_FAILED', async () => {
  const timeoutError = Object.assign(new Error('request timed out'), {
    code: 'ETIMEDOUT',
  });

  const parser = {
    parseURL: jest.fn().mockRejectedValue(timeoutError),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'FETCH_FAILED',
  });
});

it('maps a refused connection to FETCH_FAILED', async () => {
  const refusedError = Object.assign(new Error('connection refused'), {
    code: 'ECONNREFUSED',
  });

  const parser = {
    parseURL: jest.fn().mockRejectedValue(refusedError),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'FETCH_FAILED',
  });
});
it('maps a reset connection to FETCH_FAILED', async () => {
  const resetError = Object.assign(new Error('connection reset'), {
    code: 'ECONNRESET',
  });

  const parser = {
    parseURL: jest.fn().mockRejectedValue(resetError),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'FETCH_FAILED',
  });
});

it('maps an Undici connection timeout to FETCH_FAILED', async () => {
  const timeoutError = Object.assign(new Error('connection timed out'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });

  const parser = {
    parseURL: jest.fn().mockRejectedValue(timeoutError),
  };

  const service = new FeedReaderService(parser);

  await expect(
    service.read('https://example.com/feed.xml'),
  ).rejects.toMatchObject({
    code: 'FETCH_FAILED',
  });
});
