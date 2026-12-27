// Xử lý phiếu bài tập HTML tương tác nguyên gốc (`const PHIEU = {...}`):
// - Nhận diện metadata (tên, môn, số câu, số ảnh nhúng, lớp chống gian lận cũ)
// - Gỡ lớp anti-cheat cũ (để Quickplay tự điều phối toàn màn hình/giám sát, tránh kẹt iframe)
// - Chèn cầu nối postMessage nhỏ để tự điền tên/lớp học sinh và gửi điểm/kết quả về Quickplay
import type { Question } from './types';
import { htmlToText } from './util';

export interface PhieuMeta {
  title?: string;
  subject?: string;
  grade?: string;
  questionCount: number;
  imageCount: number;
  hasAntiCheat: boolean;
  types: Record<string, number>;
  sizeBytes: number;
}

export interface WorksheetAnswerItem {
  q_index: number;
  correct: boolean;
  ratio: number;
  pending: boolean;
  points: number;
  label: string;
  answer: string;
}

export interface WorksheetResultMessage {
  type: 'qp-html-result';
  score: number;
  correct: number;
  wrong: number;
  pending: number;
  total: number;
  answers: WorksheetAnswerItem[];
}

export interface WorksheetResetMessage {
  type: 'qp-html-reset';
}

export type WorksheetMessage = WorksheetResultMessage | WorksheetResetMessage;

const ANTI_CHEAT_RE = /<!--\s*BEGIN ANTI-CHEAT LAYER\s*-->[\s\S]*?<!--\s*END ANTI-CHEAT LAYER\s*-->/gi;
const SKIP_TYPES = new Set(['muc', 'ghi', 'hinh', 'tdg']);

/** Rút gọn nội dung câu hỏi để hiển thị sạch sẽ (đổi [blank_1] thành [___]). */
export function formatQuestionSnippet(q: Question, maxLen = 110): string {
  return htmlToText(q.stem.text)
    .replace(/\[blank_\d+\]/g, '[___]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** Đọc đối tượng `PHIEU` từ nội dung HTML; trả null nếu không phải phiếu tương tác hợp lệ. */
export function extractPhieuObject(html: string): Record<string, unknown> | null {
  const at = html.indexOf('const PHIEU = ');
  if (at < 0) return null;
  const end = html.indexOf('\n', at);
  const raw = html.slice(at + 14, end < 0 ? undefined : end).trim().replace(/;$/, '');
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && Array.isArray((obj as Record<string, unknown>).cau)
      ? (obj as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function isPhieuHtml(html: string): boolean {
  return extractPhieuObject(html) !== null;
}

/** Lấy thông tin tổng quan của tệp HTML phiếu tương tác để hiển thị trong hộp thoại nhập. */
export function parsePhieuMeta(html: string): PhieuMeta | null {
  const P = extractPhieuObject(html);
  if (!P) return null;
  const cau = Array.isArray(P.cau) ? (P.cau as Record<string, unknown>[]) : [];
  const types: Record<string, number> = {};
  let questionCount = 0;
  for (const c of cau) {
    const k = String(c?.kieu ?? '');
    if (!k || SKIP_TYPES.has(k)) continue;
    questionCount++;
    types[k] = (types[k] ?? 0) + 1;
  }
  const title = [P.tieu, P.phu]
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' – ') || (typeof P.ma === 'string' ? P.ma : undefined);
  const subject = typeof P.mon === 'string' && P.mon.trim() ? P.mon.trim() : undefined;
  const grade = P.lop != null && String(P.lop).trim() ? `Lớp ${String(P.lop).trim()}` : undefined;
  const imageCount = (html.match(/data:image\//g) ?? []).length;
  const hasAntiCheat = /BEGIN ANTI-CHEAT LAYER/i.test(html);
  const sizeBytes = new Blob([html]).size;
  return { title, subject, grade, questionCount, imageCount, hasAntiCheat, types, sizeBytes };
}

/** Gỡ lớp anti-cheat nhúng sẵn trong tệp HTML để tránh xung đột với fullscreen/giám sát của Quickplay. */
export function stripAntiCheatLayer(html: string): string {
  return html.replace(ANTI_CHEAT_RE, '<!-- anti-cheat layer removed by Quickplay -->');
}

export interface BuildSrcDocOptions {
  studentName?: string;
  className?: string;
  schoolName?: string;
  mode?: 'preview' | 'play';
}

/**
 * Chuẩn bị nội dung HTML cho `<iframe srcDoc>`:
 * - Gỡ anti-cheat layer cũ
 * - Chèn script cầu nối `postMessage` để tự điền thông tin học sinh và báo điểm/kết quả về Quickplay
 */
export function buildWorksheetSrcDoc(rawHtml: string, opts: BuildSrcDocOptions = {}): string {
  const clean = stripAntiCheatLayer(rawHtml);
  const payload = JSON.stringify({
    studentName: opts.studentName ?? '',
    className: opts.className ?? '',
    schoolName: opts.schoolName ?? '',
    mode: opts.mode ?? 'preview',
  }).replace(/</g, '\\u003c');

  const bridge = `<script id="qp-bridge">
(function () {
  var cfg = ${payload};
  function send(msg) {
    try { window.parent.postMessage(msg, '*'); } catch (e) {}
  }
  function setVal(id, val, lock) {
    if (!val) return;
    var el = document.getElementById(id);
    if (!el) return;
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (lock) { el.readOnly = true; el.style.opacity = '0.85'; }
  }
  function initFields() {
    if (cfg.mode === 'play') {
      setVal('truong', cfg.schoolName || 'Quickplay', false);
      setVal('lop', cfg.className || 'Lớp học', true);
      setVal('ten', cfg.studentName, true);
    } else {
      var tr = document.getElementById('truong');
      if (tr && !tr.value) tr.value = cfg.schoolName || 'Xem thử Quickplay';
      var lp = document.getElementById('lop');
      if (lp && !lp.value) lp.value = cfg.className || 'Demo';
      var tn = document.getElementById('ten');
      if (tn && !tn.value) tn.value = cfg.studentName || 'Giáo viên xem thử';
    }
  }
  function collectResult() {
    if (typeof tinh !== 'function' || typeof cacCau === 'undefined') return null;
    var r = tinh();
    var items = [];
    var idx = 0;
    for (var i = 0; i < cacCau.length; i++) {
      var x = cacCau[i];
      if (x.tuDanhGia) continue;
      var kq = x.tuCham ? x.ketQua : x.gv;
      var pending = kq == null;
      var ratio = pending ? 0 : (x.tuCham ? Number(x.ti || 0) : (kq ? 1 : 0));
      var pts = Number((x.c && x.c.diem) || 1);
      var ans = '';
      try { ans = typeof x.traLoi === 'function' ? String(x.traLoi() || '') : ''; } catch (e) {}
      var label = '';
      try { label = String((x.c && x.c.de) || ('Câu ' + (idx + 1))).slice(0, 140); } catch (e) {}
      items.push({
        q_index: idx,
        correct: !pending && ratio >= 1,
        ratio: Math.max(0, Math.min(1, ratio)),
        pending: pending,
        points: pts,
        label: label,
        answer: ans.slice(0, 500)
      });
      idx++;
    }
    return {
      type: 'qp-html-result',
      score: Number(r.diem || 0),
      correct: Number(r.dung || 0),
      wrong: Number(r.sai || 0),
      pending: Number(r.cho || 0),
      total: Number(r.tongCau || items.length || 0),
      answers: items
    };
  }
  function hook() {
    initFields();
    if (typeof window.nop === 'function' && !window.nop.__qpHooked) {
      var origNop = window.nop;
      var wrapped = function () {
        var out = origNop.apply(this, arguments);
        if (typeof daNop !== 'undefined' && daNop) {
          var res = collectResult();
          if (res) send(res);
        }
        return out;
      };
      wrapped.__qpHooked = true;
      window.nop = wrapped;
    }
    var btnNop = document.getElementById('nop');
    if (btnNop && !btnNop.__qpBound) {
      btnNop.__qpBound = true;
      btnNop.addEventListener('click', function () {
        setTimeout(function () {
          if (typeof daNop !== 'undefined' && daNop) {
            var res = collectResult();
            if (res) send(res);
          }
        }, 80);
      });
    }
    var btnReset = document.getElementById('lamLai');
    if (btnReset && !btnReset.__qpResetBound) {
      btnReset.__qpResetBound = true;
      btnReset.addEventListener('click', function (e) {
        if (cfg.mode === 'play') {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        send({ type: 'qp-html-reset' });
      }, true);
      if (cfg.mode === 'play') btnReset.style.display = 'none';
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hook);
  else hook();
})();
</script>`;

  const idx = clean.toLowerCase().lastIndexOf('</body>');
  if (idx >= 0) return clean.slice(0, idx) + bridge + '\n' + clean.slice(idx);
  return clean + '\n' + bridge;
}

export const PHIEU_TYPE_LABELS: Record<string, string> = {
  chon: 'Chọn đáp án',
  bang: 'Bảng đúng/sai',
  noi: 'Nối cột',
  so: 'Đánh số thứ tự',
  xep: 'Xếp vào nhóm',
  dien: 'Điền/kéo từ',
  scratch: 'Ghép khối Scratch',
  viet: 'Tự luận ngắn',
  ve: 'Vẽ hình',
  ke: 'Kể/tả',
};
