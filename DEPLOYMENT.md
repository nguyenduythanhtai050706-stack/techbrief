# Triển khai TechBrief với ngân sách 0 đồng/tháng

GitHub Actions chạy NestJS theo đợt để lấy RSS, lọc trùng và tạo bản tóm tắt EN/VI. Neon giữ lịch sử. Cloudflare Pages phục vụ cả React lẫn JSON đã kiểm tra. Trình duyệt không cần kết nối database, Redis hay máy chủ NestJS. Dữ liệu trên Pages là **công khai**.

**Thứ tự lần đầu** — Duyệt PR và merge vào `main` → chuẩn bị ba tài khoản Free → nhập lịch sử nếu cần → đặt Secrets và Variables → chạy `migrate` → `bootstrap` → kiểm tra `refresh` thủ công → bật lịch. Chỉ bật khi các trang quản lý vẫn hiển thị gói miễn phí. Không thêm phương thức thanh toán, bật billing, nạp tín dụng hoặc đồng ý nâng gói. Nếu dịch vụ yêu cầu trả phí, dừng ở bước đó.

## 1. Kiểm tra giới hạn trước khi tạo tài nguyên

| Dịch vụ và nguồn chính thức | Hạn mức công bố khi đối chiếu | Giới hạn TechBrief |
| --- | --- | --- |
| [GitHub Actions](https://docs.github.com/en/billing/concepts/product-billing/github-actions) | Runner tiêu chuẩn miễn phí cho repo public | `ubuntu-latest`, tối đa 20 phút/job, 9 phút cho bước thu thập, không chạy trên repo private |
| [Neon Free](https://neon.com/docs/introduction/plans) | 100 CU-giờ/tháng, 1 GB lưu trữ và 5 GB truyền ra mỗi project | Chặn worker khi database đạt 800 MB. Ước tính tối đa 15 MB/lượt thường, tối đa 200 MB/tháng cộng dồn cho `rebuild` |
| [Cloudflare Pages Free](https://developers.cloudflare.com/pages/platform/limits/) | 500 build/tháng, 20.000 file/site, 25 MiB/file | Build trên GitHub, Direct Upload, tối đa 19.000 file và 20 MiB/file, gồm cả tài nguyên giao diện |
| [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite#pricing) | Có mức miễn phí cho đầu vào và đầu ra chuẩn. [Quota cụ thể tùy project](https://ai.google.dev/gemini-api/docs/rate-limits) | Tối đa 50 tác vụ mỗi lượt nhập. Tóm tắt, sửa kết quả và dịch nội dung dùng các lượt gọi riêng. Dừng đợt AI khi gặp 429 |

Sáu lượt/ngày tương ứng tối đa 186 lượt theo lịch trong tháng 31 ngày. Worker giới hạn 200 lần bắt đầu/tháng UTC, gồm chạy tay, chạy lại và lần đã giữ chỗ rồi lỗi. Với 200 lượt thường, phần xuất dự kiến tối đa 3 GB. Lưu lượng SQL khác, giao thức, sao lưu và tài nguyên dùng chung vẫn tính vào quota thực. Kiểm tra dashboard hằng tuần, đặc biệt khi nhập lịch sử. Các ngưỡng trong ứng dụng không thể tự xác nhận gói hay khóa hóa đơn của nhà cung cấp.

## 2. Chuẩn bị tài khoản

### Neon PostgreSQL

1. Tạo project riêng trong [Neon Console](https://console.neon.tech/) trên gói Free. Chọn vùng gần runner nếu có thể, bật scale-to-zero và chọn mức compute nhỏ nhất phù hợp, ưu tiên 0,25 CU. Tạo database trống dành riêng cho TechBrief.
2. Trong **Connect**, tắt connection pooling. Lấy hostname trực tiếp kết thúc bằng `.neon.tech`, database, role và mật khẩu. Role cần tạo bảng, hàm, index và ghi dữ liệu trong database này.
3. Dùng URL trực tiếp với [TLS xác minh hostname](https://neon.com/docs/connect/connect-securely). Ví dụ định dạng minh họa dưới đây dùng thông tin giả.

~~~text
postgresql://ROLE:PASSWORD@ep-example.region.aws.neon.tech/techbrief?sslmode=verify-full&channel_binding=require
~~~

Mã hóa ký tự đặc biệt trong username và password theo URL. Không dùng hostname có hậu tố `-pooler`. Chỉ dùng cổng mặc định 5432, `sslmode=verify-full` và tùy chọn `channel_binding=require`. Đưa nguyên URL vào `DATABASE_URL` trong GitHub Secrets. Nếu cần giữ bài cũ, làm mục 3 trước lần chạy `migrate` đầu tiên.

### Gemini

1. Dùng [Google AI Studio](https://aistudio.google.com/apikey) tạo API key cho project **Free** riêng, chưa gắn billing. Nếu có thể, giới hạn key cho Gemini API. Chỉ đưa nội dung RSS công khai được phép xử lý vào dịch vụ.
2. Xem [hạn mức đang áp dụng](https://aistudio.google.com/rate-limit) cho `gemini-3.5-flash-lite`. Chọn ba số nguyên dương cho RPM, TPM và RPD thấp hơn hoặc bằng mức còn khả dụng. Chừa dư nếu project có người dùng khác. Không lấy quota của model khác.
3. Nếu không xác nhận được mức miễn phí hoặc chưa có đủ ba hạn mức, để trống cấu hình AI. RSS và bài gốc vẫn hoạt động, worker ghi `GEMINI_DISABLED`. Không dùng key dự phòng để vượt hạn mức.

Worker dùng tối đa 6 phút tính từ lúc bắt đầu đọc RSS để quyết định có thể gọi Gemini tiếp hay không. Nếu thời gian còn lại không đủ cho một lần gọi, AI tạm dừng để dành thời gian xuất JSON. Worker lưu tóm tắt trước và tiếp tục dịch phần văn bản đã thu thập trong tác vụ riêng. Khi hết hạn mức, các lượt chạy theo lịch sẽ thử lại sau thời gian chờ. Bật lịch chạy để hàng đợi tiếp tục được xử lý. Kiểm tra `BRIEF_TIME_LIMIT` hoặc `GEMINI_QUOTA_LIMIT` trong log. Bài chưa dịch vẫn hiển thị nội dung gốc.

### Cloudflare Pages

1. Chọn tài khoản Cloudflare Free và tạo project [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) **trống**. Đặt production branch là `main`. Tránh kết nối Git tự động để không có lần deploy thứ hai ngoài workflow.
2. Có thể tạo project bằng Wrangler đã khóa phiên bản trong repository. Chạy tại gốc repo với Node 24 và pnpm 11.20.0. Đăng nhập đúng tài khoản, nhập tên project và `main` khi được hỏi. Dừng sau khi tạo project, không upload bản mẫu.

~~~powershell
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler pages project create
pnpm exec wrangler pages project list
~~~

3. Ghi lại tên project, Account ID và hostname Pages thực tế. Hostname có thể được thêm hậu tố. Dùng `https://TEN-THUC-TE.pages.dev` làm `PAGES_ORIGIN`, không có dấu `/` cuối, path hoặc query.
4. Tạo [API token cho CI](https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/) với quyền **Account → Cloudflare Pages → Edit**, giới hạn đúng tài khoản đích. Không dùng Global API Key. Giữ hostname `pages.dev` hoạt động trực tiếp kể cả khi thêm domain riêng. Worker từ chối redirect.

## 3. Chọn khởi tạo mới hoặc giữ ID cũ

**Dữ liệu mới** — Nếu chưa từng chia sẻ link bài cũ, có thể bắt đầu với Neon trống và chuyển sang mục 4. ID được tạo lại có thể trỏ đến bài khác so với máy local.

**Giữ lịch sử** — Tạm dừng mọi tiến trình ghi ở nguồn. Kiểm tra nguồn RSS, quyền công khai nội dung và loại trừ database thử nghiệm có bài `example.test`. Sao lưu từ database TechBrief thật và [khôi phục vào Neon trống](https://neon.com/docs/import/migrate-from-postgres) **trước** `migrate`. Dùng công cụ PostgreSQL phù hợp với phiên bản nguồn và đích. Ví dụ với hai profile libpq riêng `techbrief_source` và `techbrief_neon`, dùng tệp mật khẩu bảo mật ngoài repo. Profile Neon phải dùng kết nối trực tiếp và TLS xác minh đầy đủ. Chạy trong thư mục sao lưu riêng, dùng tên mới cho từng bản.

~~~powershell
pg_dump --dbname="service=techbrief_source" --format=custom --no-owner --no-acl --file=techbrief-before.dump
if ($LASTEXITCODE) { throw 'Backup failed' }
pg_restore --list techbrief-before.dump
if ($LASTEXITCODE) { throw 'Invalid backup' }
pg_restore --dbname="service=techbrief_neon" --no-owner --no-acl --exit-on-error --single-transaction techbrief-before.dump
if ($LASTEXITCODE) { throw 'Restore failed' }
~~~

So sánh kết quả trên nguồn và đích. Bản dump toàn bộ giữ cả `sources`, `article_sources`, bản dịch và sequence. Kiểm tra thêm các ID đã chia sẻ. Với database cũ chưa có bảng trạng thái, chỉ kiểm tra bảng đó sau `migrate`.

~~~sql
SELECT count(*), min(id), max(id) FROM articles;
SELECT count(*) FROM article_sources;
SELECT id, canonical_url FROM articles ORDER BY id;
SELECT max(id) FROM sources;
SELECT last_value, is_called FROM articles_id_seq;
SELECT last_value, is_called FROM sources_id_seq;
~~~

Nếu sequence bị tụt sau ID lớn nhất, chỉ khi đã sao lưu và ngừng ghi, đồng bộ lại sequence bị tụt trên bảng có dữ liệu. Ví dụ cho `articles`, chạy `SELECT setval(pg_get_serial_sequence('articles','id'), max(id), true) FROM articles HAVING count(*) > 0;`. Kiểm tra tương tự cho `sources`. Không chạy lại lệnh restore trên database đã có dữ liệu. Khi chuyển từ một site đang hoạt động, kiểm tra trạng thái phát hành cũ và quota đã sử dụng trước khi tiếp tục.

## 4. Cấu hình GitHub

Giữ repository công khai với nhánh mặc định `main`. Bật Actions trong Settings. Duyệt thay đổi workflow trước khi merge. Chỉ cấp quyền ghi repository cho người tin cậy. Workflow PR dùng PostgreSQL tạm và fixture, không đọc Secrets. Workflow production dùng `contents: read`, chỉ chạy trên `main`. Xem [cách chạy workflow thủ công](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).

Trong **Settings → Secrets and variables → Actions**, tạo từng mục ở đúng tab. Không lưu các giá trị bí mật trong Git, biến `VITE_*`, ảnh chụp, log, comment PR hoặc chat.

| [Repository secrets](https://github.com/nguyenduythanhtai050706-stack/techbrief/settings/secrets/actions) | Giá trị |
| --- | --- |
| `DATABASE_URL` | URL Neon trực tiếp ở mục 2 |
| `GEMINI_API_KEY` | Key AI Studio Free, có thể để trống khi chạy chỉ RSS |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID 32 ký tự hex của tài khoản chứa project |
| `CLOUDFLARE_API_TOKEN` | Token Pages Edit đã giới hạn tài khoản |

| [Repository variables](https://github.com/nguyenduythanhtai050706-stack/techbrief/settings/variables/actions) | Giá trị ban đầu |
| --- | --- |
| `CLOUDFLARE_PROJECT_NAME` | Tên project Pages chính xác |
| `PAGES_ORIGIN` | HTTPS origin `pages.dev` ở mục 2 |
| `GEMINI_RPM` | Trần số yêu cầu mỗi phút |
| `GEMINI_TPM` | Trần token đầu vào mỗi phút, worker ước tính bằng số byte UTF-8 |
| `GEMINI_RPD` | Trần số yêu cầu mỗi ngày, đặt lại lúc 0 giờ theo múi giờ Pacific |
| `DEPLOY_ENABLED` | `false` cho đến khi sẵn sàng chạy thủ công |
| `SCHEDULE_ENABLED` | `false` cho đến khi đã xác minh lần cập nhật thứ hai |

Không tự đặt `PAGES_PRODUCTION_ID`, `SNAPSHOT_DIR` hoặc `WORKER_FIXTURE_DIR` trên production. Workflow tự lấy ID từ Cloudflare. Token Pages và URL Neon chỉ được cấp cho các bước tương ứng. Không chia sẻ khóa AI giữa nhiều worker. Hạn mức theo phút chỉ lưu trong tiến trình đang chạy.

## 5. Phát hành lần đầu

Sau khi PR đã được duyệt và merge, đặt `DEPLOY_ENABLED=true` và giữ `SCHEDULE_ENABLED=false`. Vào [Actions → TechBrief Pages](https://github.com/nguyenduythanhtai050706-stack/techbrief/actions/workflows/deploy-free.yml), chọn **Run workflow**, chọn nhánh `main` và một mode mỗi lần. Đợi lượt trước hoàn tất. Nếu job bị bỏ qua, kiểm tra cả hai cờ, nhánh và quyền công khai.

| Mode | Khi dùng | Dấu hiệu đạt |
| --- | --- | --- |
| `migrate` | Sau khi có Neon trống hoặc đã nhập dữ liệu, trước khi chạy worker | Migration 001–009 thành công. Không upload |
| `bootstrap` | Một lần duy nhất khi project Pages chưa có deployment nào | Có deployment production và kiểm tra URL thành công |
| `refresh` | Chạy thủ công sau bootstrap, sau đó dùng cho lịch định kỳ | RSS mới được xử lý, ID cũ còn đủ, bản mới đã xác minh |
| `rebuild` | Cần xuất lại toàn bộ sau chỉnh sửa SQL hoặc đổi dữ liệu nguồn | Bỏ qua RSS và Gemini, đọc lại bài từ Neon, cần chỉ mục production cũ hợp lệ |

**Nếu đã nhập lịch sử**, chạy truy vấn sau khi `migrate` hoàn tất để tìm bài không thể xuất. Truy vấn này chỉ liệt kê ID, không in URL có thể chứa mật khẩu. Nếu có kết quả, đối chiếu bản sao và nguồn thật để sửa tiêu đề, URL, ảnh hoặc liên kết nguồn trước `bootstrap`. Giữ nguyên ID. Không xóa bài để bỏ qua kiểm tra.

~~~sql
SELECT a.id
FROM articles a
WHERE a.title !~ '[^[:space:]]'
   OR a.canonical_url ~* '^https?://[^/?#]*@'
   OR a.image_url ~* '^https?://[^/?#]*@'
   OR NOT EXISTS (SELECT 1 FROM article_sources s WHERE s.article_id = a.id);
~~~

Sau `bootstrap` và `refresh`, mở `PAGES_ORIGIN/data/index.json`. Lấy một ID thật, mở trực tiếp `/articles/ID` rồi tải lại trang. Kiểm tra EN/VI, theme, nguồn, bộ lọc, Xem thêm, Back và Network không gọi `/api`. Đối chiếu các ID trước và sau, số bài mới/trùng, lỗi từng nguồn, số lần gọi AI, file và byte trong job summary. Kiểm tra `pending_run` đã về `NULL`. Nếu chưa có bài được dịch, xem quota và log AI trước khi bật lịch.

Chỉ sau khi các kiểm tra đạt mới đặt `SCHEDULE_ENABLED=true`. Cron `17 */4 * * *` chạy lúc 00, 04, 08, 12, 16 và 20 giờ, phút 17 UTC. Tại Việt Nam là **03:17, 07:17, 11:17, 15:17, 19:17 và 23:17**. Kiểm tra một lần có event `schedule` trong Actions và ghi lại SHA, ID deployment, URL, số bài và mức dùng. Lịch có thể trễ. GitHub có thể [tắt lịch sau 60 ngày repo public không hoạt động](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows).

## 6. Khi cập nhật lỗi

Đặt `SCHEDULE_ENABLED=false`. Không chạy song song, không upload lại khi chưa xác định kết quả. Xem job summary và **Cloudflare → Workers & Pages → project → Deployments**.

- **Lỗi trước upload** — Website vẫn dùng bản production trước. Xem lỗi migration, nguồn RSS, quota, ID bị thiếu, JSON hoặc checksum. Lỗi một nguồn có thể được bỏ qua khi nguồn khác còn bài. Lỗi toàn bộ nguồn hoặc lỗi ghi DB chặn phát hành. Lỗi AI có thể dùng lại bản dịch hoặc trích đoạn RSS.
- **Lỗi xuất JSON** — `SNAPSHOT_LOST_ID` báo database thiếu ID đang có trên Pages. Kiểm tra đã trỏ đúng Neon và phục hồi dữ liệu nếu cần. `SNAPSHOT_BUDGET` báo số byte ước tính khi có thể. Kiểm tra quota thực tế, lịch sử sử dụng và chỉ chạy `rebuild` khi đủ ngân sách. `SNAPSHOT_DOWNLOAD_FAILED` yêu cầu kiểm tra hostname và chỉ mục đang phục vụ.
- **Lỗi sau khi giữ cờ** — So sánh `pending_run`, `previous_deployment`, ID production, SHA và commit message `techbrief-RUN_ID-ATTEMPT`. Job có thể bị hủy trước khi ghi summary. Nếu xác nhận bản lỗi thuộc đúng lượt và có bản trước, script thử rollback một lần. `RESTORED` vẫn là job thất bại và vẫn giữ cờ. `MANUAL_CHECK` hoặc `RECOVERY_UNCONFIRMED` yêu cầu kiểm tra thủ công.
- **Khôi phục thủ công** — Nếu bản đang phục vụ là bản lỗi và đã xác minh chủ sở hữu, chọn [Rollback to this deployment](https://developers.cloudflare.com/pages/configuration/rollbacks/) tại bản production hợp lệ trước đó. Không chọn preview hoặc ghi đè bản của lượt khác. Kiểm tra lại trang chủ, JSON và đường dẫn sâu. Nếu chỉ mục production hỏng, khôi phục bản đọc được trước `rebuild`.
- **Lần đầu chưa có bản cũ** — Không có đích rollback. Nếu project vẫn trống, xử lý lỗi và kiểm tra cờ trước khi chạy lại `bootstrap`. Nếu đã có bản hợp lệ, chuyển sang `refresh`. Nếu deployment đầu tiên hỏng và không có chỉ mục dùng được, tạo project trống mới, cập nhật biến Pages, giữ lịch sử Neon và kiểm tra site mới trước khi chuyển DNS.

Trong Neon SQL Editor, đọc trạng thái trước. Chỉ người vận hành đã xác minh website và chắc chắn không còn lượt đang chạy mới được mở khóa. Thay `123456789-1` bằng đúng `GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT` trong log. Nếu lệnh không trả về dòng nào, dừng và đọc lại trạng thái. Không xóa cờ của lượt khác.

~~~sql
SELECT pending_run, previous_deployment FROM worker_state WHERE singleton;
~~~

~~~sql
UPDATE worker_state
SET pending_run = NULL, previous_deployment = NULL
WHERE singleton AND pending_run = '123456789-1'
RETURNING pending_run, previous_deployment;
~~~

Rollback Pages phục hồi HTML và JSON. Dữ liệu đã ghi trong Neon cùng quota đã dùng vẫn giữ nguyên. Nếu database sai, tắt cả hai cờ và phục hồi bản sao vào database trống để kiểm tra trước khi đổi URL. Không reset bộ đếm quota để chạy tiếp. Sau khắc phục, chạy thủ công rồi mới bật lại lịch.

## 7. Domain và bảo trì

- **Domain** — Dùng `pages.dev` để không phát sinh phí đăng ký. Với tên miền đã sở hữu, thêm trong **Custom domains** trước khi cấu hình DNS. Theo [hướng dẫn Pages](https://developers.cloudflare.com/pages/configuration/custom-domains/), tên miền gốc cần zone và nameserver Cloudflare, còn subdomain có thể dùng CNAME tới hostname Pages. Chờ HTTPS hoạt động rồi kiểm tra bài trực tiếp. Giữ nguyên `PAGES_ORIGIN`. Tránh quy tắc cache dài hoặc biến đổi HTML/JSON làm sai checksum.
- **Theo dõi** — Đối chiếu bảng bên dưới với dashboard Neon, AI Studio, Actions và Pages. Khi gần trần, tắt lịch, chờ quota phục hồi hoặc giảm tần suất qua PR. Không tự xóa bài cũ. Dừng cả thao tác thủ công bằng `DEPLOY_ENABLED=false` khi bảo trì.
- **Sao lưu** — Trước migration và định kỳ, dùng `pg_dump` như mục 3 với nguồn là Neon trực tiếp. Lưu tệp mã hóa, riêng tư, ngoài Git. Thử khôi phục vào PostgreSQL tạm. Bản sao và bài đã tải về cũng tiêu tốn lưu lượng. Không coi lịch sử deployment là bản sao database.
- **Xoay khóa** — Tắt lịch, đợi job kết thúc, tạo thông tin thay thế trong cùng gói Free và cập nhật đúng Secret. Kiểm tra `refresh` trước khi thu hồi khóa cũ nếu có thể. Nếu nghi lộ khóa, thu hồi ngay, thay khóa và kiểm tra log sử dụng.
- **Đổi mã** — Làm việc trên branch, chạy CI, duyệt PR và merge. Với thay đổi schema, tắt lịch và sao lưu trước, chạy `migrate` rồi `refresh`. Muốn quay lại mã cũ, dùng PR revert và kiểm tra tương thích schema. Không ép push vào `main`.

~~~sql
SELECT pg_database_size(current_database()) AS database_bytes;
SELECT bucket, used FROM worker_usage ORDER BY bucket DESC LIMIT 20;
SELECT count(*) AS articles, max(last_seen_at) AS latest_seen FROM articles;
SELECT pending_run, previous_deployment FROM worker_state WHERE singleton;
~~~

Xem [báo cáo kiểm chứng](docs/superpowers/reports/day-18-deploy-free-verification.md) để biết phần đã thử trên máy, trên CI và phần cần tài khoản thật.
