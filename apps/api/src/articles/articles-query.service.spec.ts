import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ListArticlesDto } from './dto/list-articles.dto';
import { ArticlesQueryService } from './articles-query.service';
import type { ArticleListPage, ArticleView } from './article.types';

const article: ArticleView = {
  id: 42,
  canonicalUrl: 'https://news.example/article-42',
  title: 'Persisted article',
  summary: null,
  publishedAt: null,
  author: null,
  categories: ['AI'],
  createdAt: '2026-08-11T08:00:00.000Z',
  lastSeenAt: '2026-08-11T09:00:00.000Z',
  sources: [],
};

const page: ArticleListPage = {
  items: [article],
  page: 1,
  limit: 20,
  totalItems: 1,
  totalPages: 1,
  nextCursor: null,
};

const createRepository = () => ({
  list: jest.fn(),
  findById: jest.fn(),
});

describe('ArticlesQueryService', () => {
  it('reads fresh results on every request with normalized filters', async () => {
    const repository = createRepository();
    repository.list
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ items: [], totalItems: 0 });
    const service = new ArticlesQueryService(repository as never);

    await expect(
      service.list({ page: 1, limit: 20 } as ListArticlesDto),
    ).resolves.toEqual(page);
    expect(repository.list).toHaveBeenCalledWith({
      page: 1,
      limit: 20,
      sourceId: null,
      from: null,
      to: null,
    });
    await expect(
      service.list({ page: 1, limit: 20 } as ListArticlesDto),
    ).resolves.toMatchObject({ items: [], totalPages: 0 });
    expect(repository.list).toHaveBeenCalledTimes(2);
  });

  it('queries a filtered page and calculates total pages', async () => {
    const repository = createRepository();
    repository.list.mockResolvedValue({ items: [article], totalItems: 41 });
    const service = new ArticlesQueryService(repository as never);
    const dto = {
      page: 2,
      limit: 20,
      sourceId: 7,
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-31T23:59:59.000Z',
    } as ListArticlesDto;

    await expect(service.list(dto)).resolves.toEqual({
      items: [article],
      page: 2,
      limit: 20,
      totalItems: 41,
      totalPages: 3,
      nextCursor: null,
    });
    expect(repository.list).toHaveBeenCalledWith({
      page: 2,
      limit: 20,
      sourceId: 7,
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-31T23:59:59.000Z',
    });
  });

  it('rejects an inverted date range before calling repository', async () => {
    const repository = createRepository();
    const service = new ArticlesQueryService(repository as never);

    await expect(
      service.list({
        page: 1,
        limit: 20,
        from: '2026-08-02T00:00:00.000Z',
        to: '2026-08-01T00:00:00.000Z',
      } as ListArticlesDto),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('serves an article detail from the repository', async () => {
    const repository = createRepository();
    repository.findById.mockResolvedValue(article);
    const service = new ArticlesQueryService(repository as never);

    await expect(service.findOne(42)).resolves.toBe(article);
    expect(repository.findById).toHaveBeenCalledWith(42);
  });

  it('throws a not found exception for a missing article', async () => {
    const repository = createRepository();
    repository.findById.mockResolvedValue(null);
    const service = new ArticlesQueryService(repository as never);

    await expect(service.findOne(404)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
