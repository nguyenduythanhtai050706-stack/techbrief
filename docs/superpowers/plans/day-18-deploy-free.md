# Day 18 — Kế hoạch triển khai TechBrief miễn phí

> Khi triển khai, dùng Superpowers Executing Plans trong phiên hiện tại. Bạn tự viết test và implementation theo từng mục, đánh dấu `- [ ]` khi đã kiểm tra. Dừng ở cuối mỗi bước lớn để cùng duyệt. Chỉ dùng subagent để review, nghiên cứu hoặc giải thích.

**Mục tiêu** — Phục vụ web tĩnh ngay cả khi đợt cập nhật bốn giờ một lần thất bại.

**Kiến trúc** — Worker NestJS chạy một lần trên GitHub Actions và ghi Neon. React đọc JSON cùng origin. Cloudflare Pages nhận trọn bộ web và dữ liệu đã kiểm tra.

**Công nghệ** — Node.js 24, pnpm 11.20.0, NestJS, pg, PGlite, Jest, Gemini 3.5 Flash-Lite, React, Vite, Wrangler.

**Thiết kế** — Đọc [Day 18 — Kiến trúc, hạn mức và phục hồi](../specs/day-18-deploy-free-design.md) trước khi làm. Các ô đã đánh dấu ghi nhận công việc đã kiểm tra.

## Ràng buộc chung

- Phương án A. Làm việc trên `deploy-free`, PR vào `main`, không tự merge. Chỉ stage đường dẫn của task. Giữ nguyên `.pnpm-store/`, `.env` và thay đổi của người dùng.
- Giữ HTML, CSS, đường dẫn, 12 bài/trang, phân loại, EN/VI, nguồn, quy tắc dedup và validator V2. Không đưa khóa vào web, preview hay PR. Không tự mua quota hay xóa lịch sử.
- Mỗi task bắt đầu bằng một test đỏ có nguyên nhân rõ ràng. Viết phần nhỏ nhất để test xanh, chạy lại bộ kiểm tra tương ứng, đọc diff và commit riêng. Dùng lệnh tại thư mục gốc. Trong danh sách file, `api/` viết tắt cho `apps/api/`, `web/` cho `apps/web/`.
- Chỉ dùng fixture và DB tạm khi test. Dùng lockfile gốc trong CI với `pnpm install --frozen-lockfile`. Kiểm tra cài mới trên Linux vì `apps/api` còn có workspace riêng. Đồng bộ lockfile của ứng dụng nếu còn dùng cho cài độc lập.

## Năm tình huống cần rà soát

| Tình huống | Kỳ vọng | Task |
| --- | --- | --- |
| Ingestion trả completed với 0 nguồn | Không phát hành | 3.3 |
| Gemini trả 429 khi đang sửa độ dài | Đếm cả hai lượt và dừng batch | 4.2 |
| Bài cũ được bổ sung nguồn nhưng không đổi ID | Tạo lại nhóm tương ứng | 5.1 |
| Người đọc xem thêm đúng lúc deploy | Không ghép trang thuộc hai phiên bản | 5.2 |
| Upload xong nhưng runner bị hủy | Lượt sau bị chặn, phục hồi đúng bản | 6.2 |

## Bước 3 — Tách worker khỏi máy chủ HTTP

### 3.1 Sửa dữ liệu kiểm thử

**Kiến thức** — Jest có thể chạy được trong khi kiểm tra kiểu toàn bộ project vẫn lỗi. Build Nest hiện loại file test khỏi phạm vi biên dịch.

- [x] Chạy `pnpm --dir apps/api exec tsc --noEmit --incremental false` và `pnpm --dir apps/api smoke:categories`. Đối chiếu 6 lỗi TS2345 đã ghi nhận.
- [x] Trong `api/src/articles/article-deduplicator.spec.ts` và `api/test/categories-smoke.ts`, thêm `sourceText: null` và `sourceTextKind: 'unavailable'` cho các preview chưa có bằng chứng. Giữ kiểu bắt buộc ở production.
- [x] Chạy lại hai lệnh. Cả hai phải thoát 0. Chạy `pnpm --dir apps/api test --runInBand article-deduplicator` và `pnpm --dir apps/api build`. Commit `test: align RSS fixtures with evidence fields`.

### 3.2 Loại bỏ Redis

**Giao diện** — Giữ `ArticlesQueryService.list(dto)`, `findOne(id)` và định dạng kết quả. `HealthReport` còn `status` và `postgres`.

- [x] Sửa các test cùng tên cho `api/src/health/health.service.ts`, `api/src/articles/articles-query.service.ts`, `article-brief.service.ts` và `api/src/ingestion/ingestion.service.ts`. Khởi tạo không truyền cache, kỳ vọng đọc repository trực tiếp hai lần, vẫn trả 404 khi thiếu và 503 khi PostgreSQL lỗi.
- [x] Chạy `pnpm --dir apps/api test --runInBand 'health.service|articles-query.service|article-brief.service|ingestion.service'`. Xác nhận test đỏ do phụ thuộc cache cũ.
- [x] Bỏ dependency trong các service trên, `api/src/health/health.types.ts`, `health.module.ts`, `api/src/app.module.ts` và `api/src/articles/articles.module.ts`. Bỏ `api/src/redis/`, `api/src/articles/articles-cache.service{,.spec}.ts`, package Redis và cấu hình tương ứng trong `api/package.json`, lockfile, `docker-compose.yml`, `.env.example`, `README.MD`. Không xóa volume trên máy.
- [x] Chạy lại test và build API. `git grep -i redis -- apps/api/src` không còn kết quả. Commit `refactor: remove Redis from article reads and ingestion`.

### 3.3 Worker chạy một lần

**Giao diện** — Tạo `api/src/worker/worker.module.ts`, `worker.service.ts`, `api/src/worker.ts`. Entry gọi `WorkerService.run(mode: 'bootstrap' | 'refresh' | 'rebuild'): Promise<void>`. Lệnh `pnpm --dir apps/api worker` chạy `node dist/worker.js`. Chỉ bật workflow sau khi đã nối exporter ở bước 5.

- [x] Viết `api/src/worker/worker.service.spec.ts` và `api/test/worker.e2e-spec.ts`. Chạy PGlite riêng qua `pnpm --dir apps/api smoke:worker` với XML mẫu để Jest không cần bật VM Modules thử nghiệm. Kiểm tra `expect(ingestion.run).toHaveBeenCalledTimes(1)`, không có scheduler, context đóng khi lỗi, 0 nguồn hoặc `PERSIST_FAILED` phải reject. Một nguồn mạng lỗi và nguồn khác có bài vẫn đạt. Rebuild không gọi ingestion.
- [x] Chạy `pnpm --dir apps/api test --runInBand worker` và `pnpm --dir apps/api test:e2e --runInBand worker`. Xác nhận chưa có module.
- [x] Di chuyển provider scheduler từ `api/src/ingestion/ingestion.module.ts` sang `api/src/app.module.ts`. Worker chỉ import Config, Database, Ingestion và các provider cần xuất. Cấu hình script trong `api/package.json`. Xử lý lỗi bằng mã an toàn và exit code 1, đóng context trong finally. Trong `api/src/ingestion/feed-reader.service.ts` và test cùng tên, chỉ thử lại lỗi mạng tạm thời một lần sau 2 giây, giữ timeout parser 10 giây.
- [x] Chạy lại hai nhóm test, toàn bộ API test, e2e và build. Xác minh API local vẫn có scheduler khi bật. Commit `feat: run ingestion in a one-shot Nest context`. **Dừng duyệt bước 3.**

## Bước 4 — Neon và ngân sách Gemini

### 4.1 Kết nối và migration

**Giao diện** — Tạo `api/src/database/pool-config.ts` với `poolConfig(config: ConfigService): PoolConfig`. Tạo `api/src/database/migrations/009_worker_state.sql` cho `worker_usage(bucket text primary key, used bigint)` và một hàng `worker_state` chứa `pending_run`, `previous_deployment`.

- [x] Viết `api/src/database/pool-config.spec.ts` kiểm tra production thiếu URL, host giả kết thúc sai, TLS yếu phải throw. Kỳ vọng `expect(options.max).toBe(2)`. Thêm test chạy migration hai lần trong `api/test/worker-smoke.ts`, kiểm tra không mất cờ và số đã dùng. Chạy `pnpm --dir apps/api test --runInBand pool-config` để thấy thiếu hàm.
- [x] Nối factory vào `api/src/database/database.module.ts`. Production chỉ nhận PostgreSQL trực tiếp trên host con `.neon.tech` với `sslmode=verify-full`. Giới hạn 10 giây kết nối, 30 giây truy vấn. Thử lại kết nối ban đầu một lần sau 2 giây. Thêm migration vào `api/src/database/migrate.ts`, lọc lỗi, giữ CLI `db:migrate`. Mở rộng `smoke:worker` đã đăng ký ở bước 3.3.
- [x] Chạy lại test, `pnpm --dir apps/api smoke:worker`, `smoke:categories`, `smoke:briefs` và build. Tất cả phải qua trên DB tạm. Commit `feat: configure Neon and persistent worker state`.

### 4.2 Giới hạn theo lượt và theo ngày

**Giao diện** — Tạo `api/src/database/usage.service.ts` với `reserve(bucket: string, amount: number, limit: number): Promise<boolean>`. Đặt chỗ bằng một lệnh SQL có điều kiện, kể cả lần tạo hàng đầu. Export từ `database.module.ts`. Tích hợp vào worker và `api/src/articles/gemini-brief.service.ts`.

- [x] Thêm test tại `api/src/database/usage.service.spec.ts`, `api/test/worker-smoke.ts`, `api/src/worker/worker.service.spec.ts` và `api/src/articles/gemini-brief.service.spec.ts`. Với quota 1 và hai yêu cầu đồng thời, chỉ một thành công. Kiểm tra 200 lượt được phép, lượt 201 dừng. Kiểm tra 800 MB, đổi ngày Pacific, thiếu quota, và `expect(fetchMock).toHaveBeenCalledTimes(2)` khi lần sửa bị 429. Chạy các test để thấy lỗi trước khi nối bộ đếm.
- [x] Dùng bucket tháng UTC cho job và byte rebuild, ngày `America/Los_Angeles` cho Gemini. Kiểm tra `pg_database_size` trước ingestion. Đọc `GEMINI_RPM`, `GEMINI_TPM`, `GEMINI_RPD` dưới dạng số nguyên dương. Chặn AI khi thiếu hoặc không hợp lệ. Giãn cách theo RPM, giới hạn tổng byte UTF-8 của payload trong cửa sổ 60 giây làm ước lượng TPM bảo thủ, không chờ quá lease. Đặt chỗ trước từng fetch V2 kể cả sửa. Giữ tối đa 10 bài/lượt và quy tắc dừng của `article-brief.service.ts`. Bổ sung mã lỗi quota nội bộ vào danh sách cho phép.
- [x] Chạy `pnpm --dir apps/api test --runInBand`, `pnpm --dir apps/api smoke:worker` và build. Kiểm tra log không chứa key giả. Commit `feat: bound worker and Gemini usage`. **Dừng duyệt bước 4.**

## Bước 5 — Web đọc dữ liệu tĩnh

### 5.1 Xuất JSON

**Giao diện** — Thêm `listExportIndex(): Promise<Array<{ id: number, categories: string[], revision: string }>>` và `listByIds(ids: number[]): Promise<ArticleView[]>` vào `api/src/articles/articles.repository.ts`. Tạo `api/src/worker/snapshot.service.ts` với `writeSnapshot(mode: 'bootstrap' | 'refresh' | 'rebuild', directory: string): Promise<void>` theo hợp đồng JSON của thiết kế. Đăng ký trong `worker.module.ts` và gọi cuối `worker.service.ts`. Dùng `SNAPSHOT_DIR` trỏ tới thư mục tạm mới cho từng lượt.

- [x] Viết `api/src/worker/snapshot.service.spec.ts` và mở rộng `api/test/worker-smoke.ts` bằng 49 bài. Kỳ vọng `expect(Object.keys(index.blocks)).toEqual(['0', '1'])`. Thử lỗ ID, bài nhiều danh mục, cùng ngày, nguồn mới cùng ID, bản dịch cập nhật, hash cũ sai, mất bài, V1/V2 và trường riêng tư. Chạy `pnpm --dir apps/api test --runInBand snapshot` để thấy thiếu exporter.
- [x] Dùng projection công khai của repository, lấy revision theo nhóm như thiết kế. Đọc lại nhóm nguyên vẹn từ `PAGES_ORIGIN` với timeout 10 giây, không theo redirect, retry mạng một lần sau 2 giây. Chỉ tải nhóm cần làm mới từ Neon sau khi ước tính kích thước SQL, gồm cả chỉ mục. Dừng trên 15.000.000 byte/lượt thường hoặc nếu không đặt được chỗ cho rebuild trong 200.000.000 byte/tháng.
- [x] Ghi UTF-8 và SHA-256 trên đúng byte xuất đi. Kiểm tra chéo toàn bộ file, không có HTML thay JSON, không mất ID và không để sót khóa hay source text. Thêm kiểm tra khi chạy `bootstrap` trên project đã có production. Test `rebuild` với 16 MB được phép khi đủ ngân sách, cùng dữ liệu ở `refresh` không tái sử dụng được phải dừng.
- [x] Chạy lại test, smoke worker và build API. Kiểm tra hai lần ingest cùng fixture không tăng số bài và block chưa đổi được tái sử dụng. Commit `feat: export verified article snapshots`.

### 5.2 Đổi nguồn dữ liệu React

**Giao diện** — Tạo `web/src/article-data.ts` với `listArticles(page: number, category: string, signal: AbortSignal): Promise<{ items: Article[], totalPages: number, replace: boolean }>` và `readArticle(id: string, signal: AbortSignal): Promise<Article>`. Khi `replace` là true, thay toàn bộ danh sách bằng kết quả từ trang 1 đến trang hiện tại. Trả lỗi `missing` cho ID vắng, `error` cho lỗi tải. Giữ chế độ API khi dev local, dùng static khi build production.

- [x] Viết `web/test/article-data.test.mjs` bằng Node test runner và mock fetch. Với 13 bài AI xen kẽ bài khác, `assert.equal(secondPage.items.length, 1)`. Thử ID 48/49, bài mất, trả HTML 200, hủy request, đổi nhóm, retry, đổi phiên bản giữa hai trang. Chạy `pnpm --dir apps/web test` để thấy thiếu hàm.
- [x] Thay phần fetch ở `web/src/Feed.tsx` và `web/src/ArticleReader.tsx`. Giữ JSX và `article-content.ts`. Chuyển lựa chọn chế độ ra ngoài module thuần để test Node không cần Vite. Không POST ở chế độ static. Khi lệch phiên bản, lấy lại chỉ mục và các trang đang hiển thị đúng một lần, thay danh sách đồng bộ. Thêm `web/public/_headers` yêu cầu revalidate `/data/*`. Không thêm `404.html` cấp gốc để giữ SPA fallback.
- [x] Chạy `pnpm --dir apps/web test`, `pnpm --dir apps/web build` và `pnpm --dir apps/web preview` với fixture trong dist. Ngắt API, xem Network không có `/api`, mở trực tiếp bài, đổi ngôn ngữ, theme, lọc, xem thêm, Back và thử lại. So sánh ảnh chụp desktop/mobile với UI gốc dùng cùng fixture. Commit `feat: read static feed and detail data in production`. **Dừng duyệt bước 5.**

## Bước 6 — Kiểm tra PR và phát hành

### 6.1 Tách CI khỏi quyền production

**File** — Tạo `.github/workflows/ci.yml`, `.github/workflows/deploy-free.yml`, `scripts/check-dist.mjs` và `scripts/check-dist.test.mjs`. Khóa phiên bản Wrangler trong `package.json` và `pnpm-lock.yaml`. Dùng `node --test scripts/check-dist.test.mjs` trước và sau khi viết hàm `checkDist(path)`.

- [ ] Test chấp nhận đúng 19.000 file và 20 MiB/file, chặn khi vượt một đơn vị, thiếu index, sai digest, có file bí mật hay dữ liệu fixture trong bản thật. Kiểm tra lỗi xảy ra trước lệnh upload.
- [ ] CI dùng `pull_request` vào main, không lấy secret. Chạy bộ kiểm tra bước 7 với DB tạm và fixture. Workflow production dùng `17 */4 * * *`, `workflow_dispatch` với bốn mode, `ubuntu-latest`, timeout 20 phút, `contents: read`, concurrency chung và không hủy lượt đang chạy. Chặn repo private, ref khác main, SHA cũ, thiếu cờ hoặc project sai. Chỉ chạy migration khi mode là `migrate`, rồi kết thúc. Các mode xuất bản kiểm tra `pending_run` trước khi ingest, chạy test và build trước worker, ghép thư mục vào dist rồi kiểm tra. Không cấp token deploy cho mã lấy RSS. Dùng `NODE_ENV=production` riêng cho worker, lệnh quản lý trạng thái và migration Neon. Các bước test dùng DB tạm.
- [ ] Chạy `actionlint .github/workflows/ci.yml .github/workflows/deploy-free.yml` và test Node. Kiểm tra mô phỏng schedule bị tắt, chạy thủ công trên nhánh khác và worker trả exit 1 đều không upload. Commit `ci: separate PR checks and scheduled production runs` cùng task 6.2 để không để lại workflow có thể xuất bản dở dang.

### 6.2 Direct Upload và rollback

**Giao diện** — Tạo `scripts/publish.mjs`, `scripts/publish.test.mjs` và `api/src/worker/release-state.ts`. Script trạng thái dùng `pg` qua cấu hình chung với thao tác `begin(runId, previousDeployment)` và `finish(runId)`. Tách step giữ DATABASE_URL khỏi step giữ token Pages. Chỉ chuyển ID và số liệu đã lọc qua output.

- [ ] Dùng API giả và `node --test scripts/publish.test.mjs` để kiểm tra upload lỗi, hủy sau upload, alias trỏ chậm, bản mới không thuộc run, lỗi lần đầu và phục hồi. Khi có bản mới của người khác, `assert.equal(rollbackCalls.length, 0)`. Khi lỗi đúng bản vừa đẩy, rollback đúng một lần về ID đã lưu. Trong smoke worker chứng minh run khác không thể ghi đè hoặc xóa cờ đang giữ.
- [ ] Lấy canonical deployment và production branch qua API Pages, đối chiếu `PAGES_ORIGIN`. Trước khi chạy worker, chỉ cấp `PAGES_PRODUCTION_ID=none` nếu Pages xác nhận project trống. Chặn bootstrap nếu đã có production và kiểm tra lại ID trước upload. Ghi cờ bằng cập nhật có điều kiện trước khi chạy `pnpm exec wrangler pages deploy apps/web/dist --project-name "$CLOUDFLARE_PROJECT_NAME" --branch main`. Gắn run ID và attempt vào commit message để nhận diện bản mới. Kiểm tra canonical ID cùng dấu nhận diện trước khi rollback.
- [ ] So sánh checksum chỉ mục mới, JSON nhóm và HTML của đường dẫn trực tiếp ở URL production, thử lại một lần sau 2 giây. Chỉ `finish` khi thành công. Bất kỳ lỗi nào sau begin đều để cờ nguyên, báo run ID và kết quả phục hồi trong job summary. Khi upload timeout, tra lại Pages, không tự upload lần nữa. Ghi log theo danh sách trường cho phép của thiết kế.
- [ ] Chạy lại test Node, smoke worker, build API, actionlint và diễn tập với API giả. Commit cả hai task bước 6. **Dừng duyệt bước 6.**

## Bước 7 — Xác minh và bàn giao

### 7.1 Trước merge

- [ ] Viết `DEPLOYMENT.md` ở gốc và liên kết từ `README.MD`. Ghi cách tạo Neon Free, Gemini Free, Pages Direct Upload production branch main, secrets và variables theo thiết kế, quyền token, domain `pages.dev` hoặc DNS tên miền có sẵn, migration, import giữ ID, vận hành, xoay khóa, kiểm tra quota, sao lưu, rollback và câu SQL mở khóa theo đúng run ID. Nếu giữ ID cũ, khôi phục bản sao vào Neon trống trước `migrate`, kiểm tra sequence, số bài và URL gốc theo ID trước `bootstrap`. Kiểm tra lại tài liệu nhà cung cấp và quota thật trước khi chốt.
- [ ] Trên bản cài sạch, từng lệnh sau phải trả exit code 0. Dùng PostgreSQL tạm đã migrate cho smoke persistence, tắt scheduler nội bộ và không truyền khóa thật. Với PowerShell kiểm tra `$LASTEXITCODE` sau từng lệnh.

~~~powershell
pnpm install --frozen-lockfile
pnpm --dir apps/api exec tsc --noEmit --incremental false
pnpm --dir apps/api test --runInBand
pnpm --dir apps/api test:e2e --runInBand
pnpm --dir apps/api build
pnpm --dir apps/api smoke:categories
pnpm --dir apps/api smoke:briefs
pnpm --dir apps/api smoke:worker
pnpm --dir apps/api smoke:persistence
pnpm --dir apps/web test
pnpm --dir apps/web build
node --test scripts/check-dist.test.mjs scripts/publish.test.mjs
actionlint .github/workflows/ci.yml .github/workflows/deploy-free.yml
git diff --check main...HEAD
~~~

- [ ] Kiểm tra web tĩnh ở bước 5.2, lịch sử ID, trường hợp mạng lỗi và đường dẫn sâu. Ghi kết quả vào `docs/superpowers/reports/day-18-deploy-free-verification.md`. Tách phần đã kiểm chứng khỏi phần cần tài khoản. Commit `docs: document free deployment and verification`.
- [ ] Review `git diff --stat main...HEAD`, kiểm tra không lẫn secrets, dữ liệu tạo ra hoặc thay đổi ngoài phạm vi. Đẩy `deploy-free`, mở draft PR vào `main` theo phương án A. Chờ người dùng review và merge.

### 7.2 Sau merge, khi tài khoản đã sẵn sàng

- [ ] Cấu hình secrets trong GitHub, kiểm tra gói Free và giới hạn thực tế. Đặt `DEPLOY_ENABLED=true`, giữ `SCHEDULE_ENABLED=false`. Chạy `migrate`, sau đó `bootstrap` trên Pages trống. Kiểm tra URL production, bài thật, EN/VI, nguồn và log đã lọc.
- [ ] Chạy tay `refresh`, đối chiếu số trùng, ID cũ, bản tóm tắt và lượng dùng. Nếu có đủ 12 bài V2 từ 4 nguồn, chạy `pnpm --dir apps/api evaluate:briefs` với quyền đọc phù hợp và đánh giá thủ công. Diễn tập lỗi trên môi trường giả, tránh gây gián đoạn site thật.
- [ ] Bật `SCHEDULE_ENABLED=true`, xác nhận một lượt theo lịch thành công. Ghi deployment ID, URL, commit, kết quả kiểm thử, quota và các thao tác còn cần người vận hành. Báo riêng mọi phần chưa xác minh.
