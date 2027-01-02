# Day 19 · Kiểm tra một lượt refresh

## Đọc kết quả theo từng bước

1. Trong GitHub Actions, mở bước `Collect and export to a new directory`. Dùng dòng `stage=ingestion` của worker production. Các dòng tương tự trong bước kiểm thử dùng dữ liệu giả.
2. Đối chiếu `inserted`, `duplicates` và số nguồn thành công. Xem riêng `briefs`, `failedBriefs`, `aiRequests` và `aiStatus`. Website vẫn có thể cập nhật RSS khi AI trả kết quả một phần.
3. Đối chiếu `stage=snapshot` với số mục trong `/data/index.json`. Mở một bài ở cả hai ngôn ngữ, kiểm tra số liệu và đường dẫn nguồn.

## Tóm tắt song ngữ

Worker xử lý tối đa 10 bài mỗi lượt. Các lượt chọn xen kẽ giữa ưu tiên bài có văn bản nguồn từ 800 ký tự và bài mới nhất. Bộ dựng bằng chứng quyết định mức chi tiết sau khi chia câu. Phiên bản prompt `day-19-v2` khiến bài dùng prompt cũ được xét lại dần.

Với nguồn đủ dài, Gemini nhận yêu cầu tạo 13–17 dòng mỗi ngôn ngữ. Worker ghép các dòng bằng ký tự xuống dòng trước khi lưu. Trên điện thoại, một câu có thể chiếm nhiều dòng hiển thị. Với đoạn tin ngắn, một ý có dẫn nguồn là đủ. Số liệu chỉ xuất hiện trong tiêu đề không được coi là bằng chứng.

Khi thấy `brief-validation`, xem `articleId`, `reason` và `repair`. Worker cho phép một lượt sửa nội dung. Mỗi yêu cầu gặp 502, 503, 504 hoặc lỗi kết nối được thử lại tối đa hai lần nếu còn thời gian và quota. Hai bài liên tiếp gặp lỗi dịch vụ sẽ dừng lô. Lỗi 429 dừng ngay.

## Ảnh

Nếu ảnh Engadget trả HTML xác minh, ưu tiên ảnh thay thế do nguồn cung cấp trong RSS hoặc metadata trang đã tải. Kiểm tra thẻ tin và trang chi tiết khi ảnh tải lỗi. Cả hai phải hiển thị hình minh họa theo chủ đề. Các URL cũ chỉ được cập nhật khi bài xuất hiện lại trong nguồn.

## Khôi phục deployment

Chỉ upload một lần. Khi xác minh, worker có thể chờ thêm 2, 4 và 8 giây. Nếu có lỗi, xem giai đoạn, đường dẫn và mã HTTP trong phần tổng kết workflow.

- `RESTORED` xác nhận ID deployment trước và checksum chỉ mục công khai đã khớp. Job vẫn báo lỗi deploy nhưng bước cuối có thể giải phóng khóa của đúng lần chạy đó.
- Với `MANUAL_CHECK`, `RECOVERY_UNCONFIRMED` hoặc job bị hủy, kiểm tra deployment đang phục vụ, dữ liệu công khai và `worker_state` trước khi can thiệp. Không xóa khóa của lượt khác.
