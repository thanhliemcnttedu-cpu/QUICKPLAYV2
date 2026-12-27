import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import {
  buildWorksheetSrcDoc,
  formatQuestionSnippet,
  isPhieuHtml,
  parsePhieuMeta,
  stripAntiCheatLayer,
} from './htmlWorksheet';
import { phieuToQuestions } from './htmlQuiz';

const SAMPLE_HTML = `<!doctype html>
<html>
<body>
  <input id="truong" />
  <input id="lop" />
  <input id="ten" />
  <button id="nop">Nộp</button>
  <button id="lamLai">Làm lại</button>
  <script>
const PHIEU = ${JSON.stringify({
  ma: 'TIN3-07',
  mon: 'Tin học',
  lop: 3,
  tieu: 'ĐỀ ÔN TẬP SỐ 07',
  phu: 'Học kì I',
  cau: [
    { kieu: 'muc', de: 'Phần A' },
    { kieu: 'chon', de: 'Câu 1', muc: ['A', 'B'], dap: [1], anh: ['data:image/png;base64,AAA'] },
    { kieu: 'bang', de: 'Câu 2', cot: ['Đúng', 'Sai'], hang: ['Ý 1', 'Ý 2'], dap: [[0], [1]] },
    { kieu: 'dien', de: 'Điền', muc: ['Phủi ___ bàn phím, không dùng khăn ___.'], tu: ['bụi', 'ướt', 'khô'], dap: ['bụi', 'ướt'] },
    { kieu: 'tdg', de: 'Tự đánh giá' },
  ],
})};
function tinh() { return { diem: 10, dung: 3, sai: 0, cho: 0, tongCau: 3 }; }
function nop() {}
  </script>
  <!-- BEGIN ANTI-CHEAT LAYER -->
  <div id="ac-overlay">LOCK</div>
  <script>alert('anti-cheat')</script>
  <!-- END ANTI-CHEAT LAYER -->
</body>
</html>`;

describe('htmlWorksheet (phiếu HTML tương tác nguyên gốc)', () => {
  it('nhận diện và đọc metadata của tệp PHIEU', () => {
    expect(isPhieuHtml(SAMPLE_HTML)).toBe(true);
    expect(isPhieuHtml('<html><body>Không phải phiếu</body></html>')).toBe(false);

    const meta = parsePhieuMeta(SAMPLE_HTML)!;
    expect(meta.title).toBe('ĐỀ ÔN TẬP SỐ 07 – Học kì I');
    expect(meta.subject).toBe('Tin học');
    expect(meta.grade).toBe('Lớp 3');
    expect(meta.questionCount).toBe(3); // bỏ qua 'muc' và 'tdg'
    expect(meta.imageCount).toBe(1);
    expect(meta.hasAntiCheat).toBe(true);
    expect(meta.types).toEqual({ chon: 1, bang: 1, dien: 1 });
  });

  it('gỡ sạch khối ANTI-CHEAT LAYER cũ', () => {
    const clean = stripAntiCheatLayer(SAMPLE_HTML);
    expect(clean).not.toContain('BEGIN ANTI-CHEAT LAYER');
    expect(clean).not.toContain('ac-overlay');
    expect(clean).toContain('const PHIEU =');
  });

  it('buildWorksheetSrcDoc chèn cầu nối postMessage và giữ nguyên dữ liệu gốc', () => {
    const srcDoc = buildWorksheetSrcDoc(SAMPLE_HTML, {
      mode: 'play',
      studentName: 'Nguyễn Minh An',
      className: '3A',
      schoolName: 'TH Kim Đồng',
    });
    expect(srcDoc).not.toContain('BEGIN ANTI-CHEAT LAYER');
    expect(srcDoc).toContain('id="qp-bridge"');
    expect(srcDoc).toContain('qp-html-result');
    expect(srcDoc).toContain('Nguyễn Minh An');
    expect(srcDoc).toContain('3A');
    expect(srcDoc).toContain('TH Kim Đồng');
    expect(srcDoc).toContain('const PHIEU =');
  });

  it('formatQuestionSnippet đổi [blank_1] thành [___] dễ đọc', () => {
    const r = phieuToQuestions(SAMPLE_HTML)!;
    const fill = r.questions.find((q) => q.type === 'fill_blank')!;
    const snippet = formatQuestionSnippet(fill);
    expect(snippet).toContain('[___]');
    expect(snippet).not.toContain('[blank_1]');
    expect(snippet).not.toContain('[blank_2]');
  });

  it('thông báo tách bảng nhiều ý có hướng dẫn chọn nhập nguyên gốc HTML', () => {
    const r = phieuToQuestions(SAMPLE_HTML)!;
    expect(r.warnings.some((w) => w.includes('Nhập nguyên gốc phiếu HTML tương tác'))).toBe(true);
  });

  const userSamplePath =
    'D:/Users/HP/.gemini/antigravity/brain/87a7f82f-d433-4d69-850c-3031ae78ce6b/.user_uploaded/media_1798365858535_de0b723d.html';
  it.runIf(existsSync(userSamplePath))('đọc tốt tệp mẫu thật Tin 3 HK1 - On tap 07.html', () => {
    const html = readFileSync(userSamplePath, 'utf8');
    const meta = parsePhieuMeta(html)!;
    expect(meta.questionCount).toBeGreaterThan(10);
    expect(meta.imageCount).toBe(49);
    expect(meta.hasAntiCheat).toBe(true);
    const srcDoc = buildWorksheetSrcDoc(html, { mode: 'play', studentName: 'Học sinh Test', className: '3A1' });
    expect(srcDoc).not.toContain('BEGIN ANTI-CHEAT LAYER');
    expect(srcDoc).toContain('id="qp-bridge"');
    expect(srcDoc).toContain('data:image/');
  });
});
