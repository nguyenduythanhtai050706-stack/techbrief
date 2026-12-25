# Day 18 — Thiết kế triển khai TechBrief với ngân sách 0 đồng/tháng

**Trạng thái** — Đã chọn phương án A về nhánh Git. Các thông số vận hành dưới đây là đề xuất để duyệt trước khi viết mã. Xem [kế hoạch triển khai](../plans/day-18-deploy-free.md).

## Mục tiêu và phạm vi

Người đọc mở TechBrief bất cứ lúc nào, kể cả khi Neon tạm dừng hoặc đợt cập nhật vừa lỗi. Trang giữ bố cục, ảnh, EN/VI, sáng/tối, phím điều hướng, vị trí cuộn, bộ lọc, 12 bài/trang, nút xem thêm, dẫn chứng và đường dẫn `/articles/:id`. Mở web chỉ tải dữ liệu đã xuất bản. Hành vi gọi `POST /ingestion/run` mỗi lần mở trang sẽ được thay bằng lịch bốn giờ và nút chạy thủ công trong GitHub Actions.

Không thiết kế lại UI, đổi thuật toán gom tin, hạ tiêu chuẩn kiểm tra AI, mua tên miền, mở API ghi công khai hoặc tự nâng gói. Giữ API HTTP cho phát triển cục bộ. Cơ sở dữ liệu Neon mới được khởi tạo từ migration và bốn nguồn RSS có sẵn. Nếu cần giữ ID của dữ liệu local, nhập bản sao đã kiểm tra vào Neon trống trước lần chạy đầu, bao gồm sequence. Không tự sao chép, xóa hoặc ghi đè dữ liệu cá nhân.

## Các phương án đã xem xét

| Quyết định | Lợi ích | Đánh đổi |
| --- | --- | --- |
| **A, đã chọn** — phát triển trên `deploy-free`, mở PR vào `main` | Review được thay đổi trước khi cấp quyền production. Giữ nguyên nhánh mặc định. | Lịch và nút chạy thủ công của workflow mới chỉ dùng được sau khi workflow có mặt trên `main`. |
| B — đặt `deploy-free` làm mặc định | Kích hoạt lịch trên nhánh riêng | Thay đổi nhánh mặc định và đích PR của cả dự án. |
| **Đề xuất** — build React cùng JSON trên runner rồi Direct Upload lên Pages | Mỗi bản deploy chứa cả web và dữ liệu tương thích. Một lần rollback phục hồi cả hai. | Phải kiểm soát số file và dung lượng trước khi tải lên. |
| Commit JSON vào Git để Pages tự build | Xem được lịch sử dữ liệu bằng Git | Lịch sử lớn dần, cần quyền ghi kho mã và dễ chạy build thừa. |

## Luồng thực thi

~~~text
GitHub Actions trên main     schedule hoặc workflow_dispatch
         │
         ├── cài từ lockfile → test và build API + web
         ├── NestJS application context → RSS/Atom → lọc trùng → Neon
         │                                     └── Gemini → lưu bản hợp lệ
         ├── xuất JSON ra thư mục tạm → kiểm tra → ghép vào web/dist
         └── Wrangler Direct Upload → Cloudflare Pages → kiểm tra sau deploy
~~~

1. **Tách vòng đời.** Worker dùng `NestFactory.createApplicationContext`, không mở cổng, không nạp cron nội bộ. Tách scheduler khỏi module ingestion và chỉ đăng ký trong API local. Gọi `IngestionService.run()` một lần, đóng context và pool trong `finally`. Giữ lệnh `articles:enrich` cục bộ. PostgreSQL vẫn giữ khóa duy nhất, provenance, lease và hash của đầu vào AI.
2. **Bỏ Redis.** Redis hiện chỉ phục vụ cache đọc 60 giây, invalidation và health check. Worker không phục vụ request. Loại bỏ client, cache, các lời gọi invalidation và dịch vụ Compose. API local đọc trực tiếp qua repository, kiểm tra sức khỏe PostgreSQL. Ghi rõ thay đổi trường `redis` ở `/health` trong README. Không xóa volume Docker cũ.
3. **Kết nối Neon.** Dùng `pg` và `DATABASE_URL` trực tiếp của Neon với [`sslmode=verify-full`](https://neon.com/docs/connect/connect-securely), tối đa hai kết nối, timeout kết nối 10 giây và truy vấn 30 giây. Worker production từ chối URL thiếu, không an toàn hoặc sai host. Giữ `POSTGRES_*` cục bộ. Migration và worker dùng chung cấu hình. Chạy migration có chủ đích qua nhánh thủ công của workflow trước lần khởi tạo và khi đổi schema. Không chạy lại DDL mỗi bốn giờ.
4. **Giữ nghiệp vụ.** Đọc tối đa 50 mục/nguồn, chuẩn hóa URL, đối chiếu provenance, fingerprint và tiêu đề khác nguồn trong 12 giờ như hiện tại. Giữ dữ liệu gốc khi AI chưa sẵn sàng, bản dịch hợp lệ trước đó khi AI lỗi, và các quy tắc V2 về số liệu, EN/VI, dẫn chứng. Không gọi AI lần hai từ entrypoint vì ingestion đã gọi.

## Hợp đồng JSON và cách giữ lịch sử

Neon là nguồn dữ liệu chính. Xuất toàn bộ lịch sử công khai theo thứ tự `COALESCE(published_at, created_at) DESC, id DESC`. Không tự cắt bài cũ. Để trình duyệt tránh tải tất cả bản dịch, chia dữ liệu thành chỉ mục nhẹ và các nhóm tối đa 48 ID liên tiếp. ID khuyết vẫn hợp lệ.

~~~json
{
  "schemaVersion": 1,
  "generatedAt": "2026-01-01T00:17:00.000Z",
  "items": [{ "id": 49, "categories": ["AI", "Technology"] }],
  "blocks": { "1": { "revision": "7", "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }
}
~~~

- `/data/index.json` chứa thứ tự, danh mục hiệu lực và phiên bản từng nhóm. `/data/blocks/1.json` chứa mảng bài với `floor((id - 1) / 48) = 1`. Mỗi bài chỉ chứa trường UI dùng trong kiểu `Article` tại `Feed.tsx`. Chọn rõ từng trường và chỉ xuất `id`, `name` của nguồn. Không xuất `source_text`, khóa, URL kết nối, dữ liệu lease, phản hồi model thô hoặc URL feed. Giữ liên kết bài gốc và dẫn chứng HTTP(S).
- Khi tải feed, lọc chỉ mục theo danh mục trước khi cắt trang. Tải nhóm cần thiết một lần, ghép đúng thứ tự ID. Trang chi tiết tra ID trong chỉ mục rồi đọc đúng nhóm. ID vắng mặt là trạng thái thiếu bài. Mạng lỗi, JSON hỏng hoặc HTML trả về thay JSON là lỗi có thể thử lại. Không lưu promise lỗi. Với tab mở qua hai lần deploy, đọc lại chỉ mục và nhóm một lần nếu dữ liệu lệch. Tránh gộp hai phiên bản trong cùng danh sách. Dùng revalidation cho `/data/*`, giữ SPA fallback của Pages.
- **Giảm lưu lượng Neon.** Truy vấn nhẹ mỗi lượt cho ID, danh mục và thời điểm cập nhật gần nhất theo nhóm. `revision` là thời điểm lớn nhất của `created_at`, `last_seen_at` và `brief_generated_at` trong nhóm, biểu diễn bằng chuỗi microsecond. Worker là tiến trình ghi duy nhất. Nếu revision và tập ID không đổi, lấy nhóm từ Pages lần trước, kiểm tra SHA-256 cùng cấu trúc, chỉ dùng lại dữ liệu hợp lệ. Nếu thiếu, đọc lại nhóm từ Neon trong ngân sách. Thay đổi nguồn hoặc chỉnh dữ liệu bằng SQL ngoài worker cần chạy thủ công với `rebuild` để bỏ qua tái sử dụng.
- **Chặn sai dữ liệu.** So khớp tổng số, ID duy nhất, từng nhóm, danh mục, bản dịch, dẫn chứng và URL. Chặn mất ID so với bản đang phục vụ, chỉ mục rỗng, nhóm thiếu, sai checksum và vượt ngưỡng. Lần đầu dùng chế độ `bootstrap` với project Pages trống. Các lần sau phải đọc được chỉ mục production từ hostname `*.pages.dev` đã cấu hình, không tự coi lỗi mạng là lần đầu. Ghi vào thư mục mới, đọc lại xác minh rồi mới đưa vào `apps/web/dist/data`. Không commit JSON sinh ra.

## Ngân sách và kiểm soát chi phí

Các hạn mức nhà cung cấp cần kiểm tra lại trước khi bật sản xuất. Ngưỡng nội bộ bên dưới chừa khoảng trống cho chạy thủ công. Không cấu hình thẻ, dịch vụ trả phí, tự mua thêm tài nguyên hay tự nâng gói. Dừng cập nhật khi không còn ngân sách, giữ website hiện tại.

| Dịch vụ | Giới hạn đối chiếu | Đề xuất cho TechBrief |
| --- | --- | --- |
| [GitHub Actions](https://docs.github.com/en/billing/concepts/product-billing/github-actions) | Runner tiêu chuẩn miễn phí cho repo public | Dùng `ubuntu-latest`, một job tối đa 20 phút, kiểm tra repo public, không dùng runner lớn. Lịch `17 */4 * * *` UTC tương đương 6 lượt/ngày và tối đa 186 lượt/tháng theo lịch. |
| [Neon Free](https://neon.com/docs/introduction/plans) | 100 CU-giờ/tháng, 1 GB lưu trữ và 5 GB truyền ra mỗi project | Bật scale-to-zero, ưu tiên 0,25 CU. Kiểm tra dung lượng trước ingestion, dừng từ 800 MB. Dành 15 MB/lượt xuất thông thường, tối đa 3 GB/tháng cho 200 lượt. Dành thêm tối đa 200 MB/tháng cho khôi phục. Theo dõi dashboard vì lưu lượng thực còn gồm truy vấn khác và chi phí giao thức. |
| [Cloudflare Pages Free](https://developers.cloudflare.com/pages/platform/limits/) | 500 build/tháng, 20.000 file/site, 25 MiB/file | Build trên GitHub. Dùng Direct Upload, tối đa 200 lượt cập nhật/tháng kể cả thủ công, 19.000 file và 20 MiB/file cho toàn bộ dist. Dùng `pages.dev` hoặc domain đã sở hữu. |
| [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) | Có mức miễn phí cho đầu vào và đầu ra chuẩn. [Hạn mức dự án](https://ai.google.dev/gemini-api/docs/rate-limits) xem trong AI Studio. | Dùng project Free không gắn billing. Đặt trần theo RPM, TPM và RPD thực tế trước khi bật. Giữ tối đa 10 bài/lượt. Mỗi lần sửa độ dài cũng dùng một request. Không dùng grounding, model trả phí hoặc key dự phòng. |

Lưu bộ đếm lượt cập nhật theo tháng UTC và số request AI theo ngày Pacific trong Neon. Đặt chỗ nguyên tử trước mỗi lần gọi, kể cả retry, chạy tay và chạy lại job. Dùng khoảng cách tối thiểu theo RPM và ước lượng bảo thủ token đầu vào cho TPM, tính cả yêu cầu sửa. Thiếu cấu hình quota AI hoặc vượt trần thì bỏ qua AI và ghi cảnh báo. Dừng batch ngay khi gặp 429, không thử lại trong lượt đó. Hiển thị RSS cho bài chưa dịch theo UI hiện có. Trần nội bộ không bảo đảm hạn mức nếu dùng chung project với ứng dụng khác. Không có cam kết chi phí bằng 0 nếu chủ tài khoản bật billing.

Tính MB theo 1.000.000 byte. Kiểm tra kích thước kết quả SQL trên máy chủ trước khi chuyển các nhóm về. `rebuild` là ngoại lệ thủ công với ngân sách 200 MB cộng dồn trong tháng, vẫn tính một lần trong 200 lượt. Nếu vượt, dừng trước khi tải, báo số byte và yêu cầu xem lại dung lượng. Không bỏ bài hoặc tự nới hạn mức. Khi chỉ mục production hỏng, rollback Pages về bản đọc được rồi mới rebuild.

## Phát hành, lỗi và phục hồi

- **Trước merge.** CI trên PR chỉ chạy test, build và kiểm tra web tĩnh bằng fixture, không đọc Secrets, không deploy. Phát triển trên `deploy-free`, mở draft PR vào `main` để người dùng duyệt. Không tự merge. [GitHub yêu cầu workflow trên nhánh mặc định](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule). Lịch có thể trễ hoặc bị bỏ, repo public không hoạt động 60 ngày có thể bị tắt lịch.
- **Sau merge.** Production chỉ chạy trên `refs/heads/main` với `schedule` hoặc `workflow_dispatch`, quyền `contents: read`, cùng concurrency group, `cancel-in-progress: false`. Bật bằng biến `DEPLOY_ENABLED=true` sau khi chuẩn bị xong. Chạy tay `migrate`, rồi `bootstrap` trước khi bật lịch bằng `SCHEDULE_ENABLED=true`. Hai chế độ còn lại là `refresh` (mặc định) và `rebuild` (chỉ xuất lại). Kiểm tra SHA vẫn là HEAD của main trước khi ghi dữ liệu và trước upload. Mặc định khởi tạo dữ liệu mới, nên ID local có thể trỏ tới bài khác nếu không nhập dữ liệu trước bootstrap.
- **Bí mật.** GitHub Secrets gồm `DATABASE_URL`, `GEMINI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`. Giới hạn token Cloudflare ở Pages Edit cho tài khoản đích. Chỉ đưa secrets vào step cần dùng, không truyền qua Vite hay log. Biến công khai gồm `CLOUDFLARE_PROJECT_NAME`, `PAGES_ORIGIN`, các cờ và hạn mức. Ghim phiên bản công cụ trong lockfile và action theo commit. Xem [Direct Upload qua CI](https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/).
- **Thử lại.** Chỉ retry một lần sau 2 giây cho lỗi đọc mạng tạm thời của RSS, Pages và lỗi mở kết nối Neon. Giữ một lần sửa độ dài Gemini đã có, không tự gọi lại toàn bộ worker, migration hay upload khi kết quả chưa rõ. Với lỗi truyền tải khi upload, xác minh deployment thực tế trước khi quyết định phục hồi.
- **Xuất bản một phần.** Một nguồn RSS lỗi mạng vẫn cho phép xuất nếu còn ít nhất một nguồn có bài hợp lệ, dữ liệu cũ đầy đủ và kiểm tra cuối đạt. Lỗi AI riêng lẻ giữ bản cũ hoặc đoạn RSS. Lỗi ghi DB, toàn bộ nguồn lỗi, không có mục RSS hợp lệ, sai schema, vượt ngân sách, test hoặc build lỗi đều chặn phát hành. `rebuild` không cần nguồn RSS sống.
- **Quan sát.** Ghi mã lỗi đã lọc, giai đoạn, thời lượng, số nguồn thành công/thất bại, bài mới/trùng, số lần gọi AI, byte, số file và deployment ID vào log và job summary. Không log nội dung gốc, tham số URL hay exception chứa credentials.
- **Rollback.** Trước upload lưu ID production cũ và đặt cờ `pending_run` trong Neon. Cờ này chặn các lượt xuất bản kế tiếp kể cả khi runner bị hủy. Sau upload, đối chiếu chỉ mục mới, mở trực tiếp một bài thật và kiểm tra nhóm dữ liệu tương ứng. Chỉ xóa cờ của lượt đó khi kiểm tra đạt. Nếu lỗi được xác nhận, kiểm tra bản hiện tại vẫn là bản vừa đẩy rồi tự [khôi phục bản production trước qua API Pages](https://developers.cloudflare.com/api/pages/deployments/methods/rollback/). Luôn giữ cờ khi lỗi. Nếu chưa xác định chắc ID hoặc chưa có bản trước, dừng và báo người vận hành. Người vận hành kiểm tra bản đang phục vụ, [rollback thủ công nếu cần](https://developers.cloudflare.com/pages/configuration/rollbacks/), sửa nguyên nhân và xóa cờ theo đúng run ID trong Neon. Không cần cấp quyền sửa workflow. Rollback Pages phục hồi web và JSON. Neon cần quy trình riêng, sao lưu trước migration và chỉ phục hồi khi chủ dự án duyệt.

## Điều kiện hoàn tất

Kiểm thử local phải tái hiện hai lần ingest cùng feed, mất nguồn, 429, JSON hỏng, budget cạn, lỗi upload và phục hồi. Kiểm thử trình duyệt trên bản build không có API, cả desktop và mobile. Ghi kết quả thực tế, URL đã kiểm tra, việc chưa xác minh và hướng dẫn tài khoản trong `DEPLOYMENT.md`. Chỉ báo production hoạt động sau khi đã kiểm tra website thật, lần chạy tay và lượt theo lịch. Người triển khai tự chọn cách đặt tên hàm nội bộ và thư viện test sẵn có, giữ phạm vi thay đổi nhỏ.
