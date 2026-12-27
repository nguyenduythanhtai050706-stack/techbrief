# TechBrief — kiểm chứng trước khi phát hành

Phạm vi là nhánh `deploy-free` so với `main` tại `0c6ff55`. Bản cài sạch đầu tiên dùng `0c6e9d3`. Bản thứ hai kiểm tra riêng quy trình cài API và migration đã biên dịch của `9f6a7b2`. Xem [quy trình vận hành](../../../DEPLOYMENT.md) và [các lần chạy CI](https://github.com/nguyenduythanhtai050706-stack/techbrief/actions/workflows/ci.yml).

## Kết quả trên máy

Windows, Node 24.14.0, pnpm 11.20.0, hai bản clone riêng không có `.env`. Tắt scheduler HTTP và không truyền khóa thật. Tất cả lệnh dưới đây hoàn tất với mã 0.

| Kiểm tra | Kết quả |
| --- | --- |
| `pnpm install --frozen-lockfile` và `pnpm --dir apps/api install --frozen-lockfile` | Cài được từ lockfile, gồm Wrangler 4.177.0 |
| `pnpm --dir apps/api exec tsc --noEmit --incremental false`, `pnpm --dir apps/api build` | Đạt |
| `pnpm --dir apps/api test --runInBand` | 232/232, 29 bộ |
| `pnpm --dir apps/api test:e2e --runInBand` | 3/3, 2 bộ |
| `pnpm --dir apps/api smoke:categories` và `smoke:briefs` | Migration, lọc danh mục, bản dịch, trùng lặp, thay đổi nội dung và thời gian chờ đạt |
| `pnpm --dir apps/api smoke:worker` | PGlite, migration hai lần, giữ quota và cờ, ngăn lượt khác xóa cờ, hai lần đọc cùng RSS ra một bài. Xuất 49 bài thử thành 2 nhóm |
| `pnpm --dir apps/api db:migrate` và `pnpm --dir apps/api smoke:persistence` | PostgreSQL 17.12 tạm qua loopback, 9 migration và lưu trùng đạt. Chạy lại trên database mới với `node dist/database/migrate.js` từ `apps/api` cũng đạt |
| `pnpm --dir apps/web test`, `lint`, `build` | 14/14, ESLint và Vite đạt |
| `node --test scripts/check-dist.test.mjs scripts/publish.test.mjs` | 14/14, gồm giới hạn file, cờ, sai SHA, lỗi upload, xác minh, đổi chủ deployment và rollback |
| `node scripts/check-dist.mjs --fixture` | Bản web thử có 11 file, 484.748 byte. Dữ liệu thử bị chặn khi kiểm tra theo chế độ production |
| `actionlint .github/workflows/ci.yml .github/workflows/deploy-free.yml` và `git diff --check main...HEAD` | actionlint 1.7.12 và kiểm tra khoảng trắng đạt |

Tổng 263 trường hợp tự động, chưa tính smoke và trình duyệt. Node phát cảnh báo `MODULE_TYPELESS_PACKAGE_JSON` khi đọc module TypeScript dùng chung ở chế độ ESM. Quá trình kiểm tra vẫn hoàn tất. Việc cài từ workspace API riêng được chuyển lên trước các step nhận Secrets.

## Trình duyệt và dữ liệu

Playwright mở Chrome tại `http://127.0.0.1:4483/` với bản build sạch. So sánh với giao diện gốc tại cổng 4482 nhận cùng dữ liệu qua API mô phỏng. Bốn cặp ảnh toàn trang của dòng tin và bài 49 giống từng byte ở 1440 × 960 và 390 × 844. Đây là kết quả trên bộ bài thử, không bao phủ mọi nội dung RSS bên ngoài.

- Kịch bản web tĩnh ghi nhận 45 request GET, không gọi `/api` và không có lỗi JavaScript. Mở thẳng `/articles/49` chỉ tải chỉ mục và nhóm 1 cho dữ liệu bài.
- Đã thử EN/VI, đổi theme, chuyển danh mục, xem thêm từ 12 lên 24 bài, quay lại giữ bộ lọc, ID vắng, HTML thay JSON và HTTP 503 rồi thử lại.
- Kiểm thử worker chặn mất ID, chỉ mục hỏng và vượt ngân sách. Kiểm thử trình duyệt và module kiểm tra đổi phiên bản trong lúc đọc, ID 48/49, sai digest và hủy yêu cầu.

## Kiểm tra sau review

[CI đầu tiên của PR #1](https://github.com/nguyenduythanhtai050706-stack/techbrief/actions/runs/52084625810) chạy thành công trên Ubuntu với commit `13c6d17`. Sau đó, ba tình huống bổ sung được tái hiện trước khi sửa và kiểm tra lại trên mã mới trong hai bản cài trên. Tổng số test trong bảng phản ánh mã sau review. Xem [Checks của PR](https://github.com/nguyenduythanhtai050706-stack/techbrief/pull/1/checks) để đối chiếu đúng SHA mới nhất khi duyệt.

- Giả lập 1 RPM và 10 bài chờ. Trước khi sửa, riêng thời gian chờ đã dùng 540 giây. Sau khi giới hạn thời gian AI, worker bắt đầu xuất ở giây 300. Khi RSS mất 330 giây, worker bỏ qua AI và bắt đầu xuất ngay sau RSS.
- Lọc tiêu đề trắng, URL chứa thông tin đăng nhập và ảnh không hợp lệ trước khi ghi. Smoke test đưa XML qua parser thật rồi kiểm tra dữ liệu xuất.
- Giả lập lỗi khóa ngoại khi ghi nguồn đầu tiên. Bản cũ để lại bài thiếu nguồn. Câu lệnh PostgreSQL mới hoàn tác cả bài lẫn nguồn khi gặp lỗi. Kiểm tra thêm trường hợp vượt ngân sách xuất, log chỉ hiện mã và số byte ước tính.

## Phần cần xác minh sau merge

Các thử nghiệm Cloudflare dùng API giả. PostgreSQL tạm không chứng minh quyền và quota Neon thật. Chưa dùng key Gemini thật để đánh giá nội dung. CI của PR và kết quả triển khai production là hai kiểm tra riêng.

- [ ] Ghi kết quả CI của SHA được duyệt, kiểm tra đúng gói Free và hạn mức tài khoản.
- [ ] Sau merge chạy `migrate` và `bootstrap`. Ghi URL Pages, deployment ID, SHA, run ID, số bài, số nguồn, dung lượng và bài mở trực tiếp.
- [ ] Chạy `refresh` thủ công, so sánh ID, số trùng và bản dịch. Khi có ít nhất 12 bài V2 từ 4 nguồn, đánh giá chất lượng theo kế hoạch bằng quyền đọc phù hợp.
- [ ] Xác minh domain và HTTPS, ghi lượng dùng, bật lịch và kiểm tra ít nhất một lượt `schedule` thành công. Không ghi token hoặc URL kết nối vào báo cáo.
