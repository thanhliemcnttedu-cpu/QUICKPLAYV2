import { useEffect, useRef, useState } from 'react';
import { FileUp, Sparkles, Wand2, AlertTriangle, Trash2, ClipboardPaste, FileCheck2, CircleDot, ListChecks, Eye, TextCursorInput, ListOrdered, Link2, MessageSquareText, FileDown, ClipboardList, Square, Copy, ExternalLink, FilePlus2, ImageIcon, ArrowLeft, ArrowRight, RotateCcw, Plus, FileCode2 } from 'lucide-react';
import type { Question, QuestionType, Quiz } from '../lib/types';
import { extractText, hasImportedImages, parseQuestions, resolveImportedImages, resolvePreviewQuestion } from '../lib/importer';
import { dropDuplicates, htmlToQuestions } from '../lib/htmlQuiz';
import { formatQuestionSnippet, parsePhieuMeta, PHIEU_TYPE_LABELS, type PhieuMeta } from '../lib/htmlWorksheet';
import { buildWordTemplate, TEMPLATE_FILES, type TemplateKind } from '../lib/wordTemplate';
import { formToQuestions, isGoogleFormUrl, isPublishedFormUrl } from '../lib/googleForm';
import { compressImage, uploadFile } from '../lib/media';
import { loadSettings, scriptUrlFromLink } from '../lib/settings';
import { downloadBlob } from '../lib/xlsx';
import { aiItemsToQuestions, buildWebPrompt, extractJsonArray, LEVEL_LABELS, type Level } from '../lib/ai';
import { runAiWithProgress, type AiProgress } from '../lib/aiProgress';
import { api } from '../lib/api';
import { COMPOSER_TYPES, newQuiz, SUBJECTS, TYPE_LABELS } from '../lib/factory';
import { htmlToText } from '../lib/util';
import { gradeRatio, type Answer } from '../lib/grading';
import { PlayQuestion } from './PlayQuestion';
import { HtmlWorksheetFrame } from './HtmlWorksheetFrame';
import { Modal, useToast } from './ui';
import { pickFiles } from './MediaTools';

const ACCEPT = '.docx,.pdf,.pptx,.xlsx,.csv,.txt,.doc,.xls,.ppt,.html,.htm'; // .doc/.xls/.ppt: nhận để báo cách đổi sang kiểu mới, không âm thầm chặn
const TYPE_ICON: Record<string, typeof CircleDot> = {
  single_choice: CircleDot, multiple_select: ListChecks, true_false: Eye, fill_blank: TextCursorInput,
  reorder: ListOrdered, matching: Link2, oral: MessageSquareText,
};

/** exact: giữ nguyên tài liệu, không AI · exact_ai: giữ nguyên, AI bóc tách · generate: AI tự sinh câu hỏi mới */
type Way = 'exact' | 'exact_ai' | 'generate' | 'gform';
const WAYS: { id: Way; icon: typeof Wand2; title: string; desc: string }[] = [
  { id: 'exact', icon: FileCheck2, title: 'Giữ nguyên tài liệu', desc: 'Lấy đúng từng câu hỏi và đáp án có trong tệp. Không cần AI, chạy ngay trên máy.' },
  { id: 'exact_ai', icon: Wand2, title: 'Giữ nguyên – AI bóc tách', desc: 'Cho tệp trình bày lộn xộn: AI tách câu, phương án, đáp án nhưng giữ nguyên 100% câu chữ.' },
  { id: 'generate', icon: Sparkles, title: 'AI tự sinh câu hỏi', desc: 'Từ giáo án/bài học: AI soạn câu hỏi mới theo các dạng và mức độ thầy cô chọn.' },
  { id: 'gform', icon: ClipboardList, title: 'Từ Google Form', desc: 'Dán link Google Form thầy cô đã soạn: lấy lại câu hỏi, phương án và đáp án để dùng trong Quickplay.' },
];

interface Props {
  mode: 'file' | 'ai';
  onClose: () => void;
  onDone?: (quizId: string) => void; // tạo bộ đề mới
  onQuestions?: (qs: Question[]) => void; // thêm vào bộ đề đang mở
  /** Môn, bài của bộ đề đang mở (hoặc mục đang chọn trong thư viện) để điền sẵn, không tự gán môn khác */
  defaults?: { subject?: string; lesson?: string };
  /** Vị trí trong danh mục cho bộ đề mới (mục đang chọn ở cây thư mục) */
  place?: Partial<Quiz>;
  /** Các câu đã có trong bộ đề đang mở: câu nhập vào trùng với câu ở đây thì bỏ qua */
  existing?: Question[];
}

/** dups: các câu bị bỏ qua vì đã có trong đề (trùng câu hỏi, đáp án và dạng câu) — giữ lại đối tượng để giáo viên xem thử hoặc vẫn giữ lại */
interface RawHtmlFile {
  html: string;
  fileName: string;
  meta: PhieuMeta;
}
interface Result { questions: Question[]; warnings: string[]; dups: Question[]; rawHtml?: RawHtmlFile }
interface PreviewState { list: Question[]; index: number; source: 'kept' | 'dup' }

export function ImportDialog({ mode, onClose, onDone, onQuestions, defaults, place, existing }: Props) {
  const toast = useToast();
  const [source, setSource] = useState('');
  const [fileName, setFileName] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [importMode, setImportMode] = useState<'extract' | 'raw_html'>('extract');
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [rawPreviewOpen, setRawPreviewOpen] = useState(false);
  const [way, setWay] = useState<Way>(mode === 'ai' ? 'generate' : 'exact');
  const [count, setCount] = useState(10);
  const [level, setLevel] = useState<Level>('thong_hieu');
  const [grade, setGrade] = useState('');
  // Không tự gán môn: để trống tới khi thầy cô chọn (trước đây mặc định "Toán học" nên bộ đề nào cũng bị ghi môn Toán)
  const [subject, setSubject] = useState(defaults?.subject ?? '');
  const [lesson, setLesson] = useState(defaults?.lesson ?? '');
  const [types, setTypes] = useState<QuestionType[]>([...COMPOSER_TYPES]);
  const [formUrl, setFormUrl] = useState('');
  const [prog, setProg] = useState<AiProgress | null>(null); // tiến độ AI đang chạy
  const abort = useRef<AbortController | null>(null);
  const canReadForm = loadSettings().backend === 'drive' || !!scriptUrlFromLink();
  // Dùng Gemini trên trình duyệt: sao chép lời nhắc → dán vào gemini.google.com → dán câu trả lời về đây
  const [web, setWeb] = useState<{ open: boolean; prompt: string; answer: string }>({ open: false, prompt: '', answer: '' });
  const copyWebPrompt = async () => {
    if (!source.trim()) return toast('Hãy chọn tệp hoặc dán nội dung tài liệu trước.', 'error');
    if (way === 'generate' && !types.length) return toast('Chọn ít nhất một dạng câu hỏi.', 'error');
    const text = buildWebPrompt(way === 'generate' ? 'generate' : 'extract', source, { count, types, level, grade });
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch { /* trình duyệt chặn: hiện lời nhắc để chép tay */ }
    setWeb((w) => ({ ...w, open: true, prompt: copied ? '' : text }));
    toast(copied ? 'Đã sao chép lời nhắc. Mở Gemini, dán (Ctrl + V) rồi gửi.' : 'Trình duyệt không cho sao chép tự động. Hãy bấm vào khung lời nhắc, nhấn Ctrl + A rồi Ctrl + C.', copied ? 'ok' : 'info');
  };
  const useWebAnswer = () => {
    try {
      const qs = aiItemsToQuestions(extractJsonArray(web.answer), { subject: subject || undefined, lesson: lesson.trim() || undefined });
      if (!qs.length) throw new Error('Không thấy câu hỏi nào trong phần vừa dán.');
      setResult({ questions: qs, dups: [], warnings: qs.flatMap((q, i) => (q.needs_review ? [`Câu ${i + 1}: chưa xác định được đáp án đúng.`] : [])) });
    } catch {
      toast('Chưa đọc được câu trả lời. Trong Gemini, bấm nút sao chép ở góc khối mã JSON (không chép thiếu dấu [ ở đầu và ] ở cuối) rồi dán lại.', 'error');
    }
  };

  const downloadTemplate = async (kind: TemplateKind) => {
    try {
      downloadBlob(TEMPLATE_FILES[kind], await buildWordTemplate(kind));
      toast(`Đã tải file Word mẫu ${kind === 'quiz7' ? '7 dạng trắc nghiệm' : '8 dạng (có trả lời miệng)'}. Soạn đúng mẫu rồi tải lên với cách “Giữ nguyên tài liệu”.`, 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const loadForm = async () => {
    const url = formUrl.trim();
    if (!isGoogleFormUrl(url)) return toast('Link Google Form không hợp lệ. Link có dạng https://docs.google.com/forms/d/…/edit hoặc https://forms.gle/…', 'error');
    if (isPublishedFormUrl(url)) return toast('Đây là link làm bài của form nên không có đáp án đúng. Hãy mở form trong Google Form (chế độ chỉnh sửa) rồi copy link có đuôi /edit, ví dụ https://docs.google.com/forms/d/…/edit.', 'error');
    setBusy('Đang đọc Google Form…');
    try {
      const r = formToQuestions(await api.importGoogleForm(url));
      if (!r.questions.length) throw new Error('Form này không có câu hỏi nào nhập được.');
      if (!title && r.title) setTitle(r.title);
      setResult({ questions: withMeta(r.questions), warnings: r.warnings, dups: [] });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };

  /**
   * Nhận các câu vừa đọc được: bỏ câu trùng (với câu đã có trong đề, với các câu đã nhận trước đó và giữa các tệp với nhau)
   * rồi hiện kết quả. `base` = kết quả đang có khi tải thêm tệp.
   */
  const accept = (qs: Question[], warnings: string[], base: Result | null = null, rawHtml?: RawHtmlFile) => {
    const { kept, dropped } = dropDuplicates(qs, [...(existing ?? []), ...(base?.questions ?? [])]);
    const questions = [...(base?.questions ?? []), ...kept];
    const dups = [...(base?.dups ?? []), ...dropped];
    if (!questions.length && !rawHtml) {
      toast(dropped.length ? `Cả ${dropped.length} câu đều đã có trong đề (trùng câu hỏi, đáp án và dạng câu) nên không nhập nữa.` : 'Không nhận ra câu hỏi nào.', dropped.length ? 'info' : 'error');
      return false;
    }
    setResult({
      questions,
      warnings: [...(base?.warnings ?? []), ...warnings],
      dups,
      rawHtml: base?.rawHtml ?? rawHtml,
    });
    if (dropped.length) toast(`Đã có ${dropped.length} câu trong đề nên không nhập nữa${kept.length ? `; nhận thêm ${kept.length} câu mới` : ''}.`, 'info');
    return true;
  };

  /** Chọn một hoặc nhiều tệp. `append`: đang ở màn kết quả, tải thêm tệp vào danh sách đang có. */
  const loadFiles = async (append = false) => {
    const files = await pickFiles(ACCEPT);
    if (!files.length) return;
    const big = files.find((f) => f.size > 30 * 1024 * 1024);
    if (big) return toast(`Tệp "${big.name}" lớn hơn 30 MB, hãy tách nhỏ tài liệu.`, 'error');
    setBusy(files.length > 1 ? `Đang đọc ${files.length} tệp…` : 'Đang đọc tệp…');
    try {
      const qs: Question[] = [];
      const warns: string[] = [];
      let firstTitle = '';
      let fileSubject = '';
      let detectedRawHtml: RawHtmlFile | undefined;
      for (const f of files) {
        const base = f.name.replace(/\.[^.]+$/, '');
        try {
          // Tệp HTML có cấu trúc (phiếu bài tập tương tác, trang Wayground): đọc thẳng ra câu hỏi, đủ đáp án và hình
          const isHtml = /\.html?$/i.test(f.name);
          const rawText = isHtml ? await f.text() : '';
          const direct = isHtml ? htmlToQuestions(rawText) : null;
          if (isHtml && !append && files.length === 1 && !onQuestions) {
            const meta = parsePhieuMeta(rawText);
            if (meta) detectedRawHtml = { html: rawText, fileName: f.name, meta };
          }
          if (!direct && files.length === 1 && !append) {
            // Một tệp văn bản thường: đưa chữ vào ô để thầy cô xem, sửa rồi chọn cách bóc tách
            const text = await extractText(f);
            if (!text.trim()) throw new Error('Không tìm thấy chữ trong tệp (có thể là PDF dạng ảnh scan).');
            setSource(text);
            setFileName(f.name);
            if (!title) setTitle(base);
            if (!lesson) setLesson(base);
            setResult(null);
            return;
          }
          const r = direct ?? parseQuestions(await extractText(f), f.name);
          if (!r.questions.length) {
            warns.push(`${f.name}: không nhận ra câu hỏi nào.`);
            continue;
          }
          firstTitle ||= direct?.title || base;
          fileSubject ||= direct?.subject ?? '';
          qs.push(...r.questions.map((q) => ({ ...q, subject: q.subject ?? (subject || undefined), lesson: q.lesson ?? (lesson.trim() || base) })));
          warns.push(...r.warnings.map((w) => (files.length > 1 ? `${f.name}: ${w}` : w)));
        } catch (e) {
          if (files.length === 1) throw e;
          warns.push(`${f.name}: ${(e as Error).message}`);
        }
      }
      if (!qs.length && !detectedRawHtml) throw new Error(warns.join(' ') || 'Không nhận ra câu hỏi nào trong các tệp đã chọn.');
      if (accept(qs, warns, append ? result : null, detectedRawHtml) && !append) {
        setImportMode('extract');
        setFileName(files.length > 1 ? `${files.length} tệp` : files[0].name);
        if (!title) setTitle(firstTitle || detectedRawHtml?.meta.title || '');
        if (!subject && (fileSubject || detectedRawHtml?.meta.subject)) setSubject(fileSubject || detectedRawHtml?.meta.subject || '');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };

  const withMeta = (qs: Question[]) => qs.map((q) => ({ ...q, subject: q.subject ?? (subject || undefined), lesson: q.lesson ?? (lesson.trim() || undefined) }));

  const run = async () => {
    if (way === 'gform') return loadForm();
    if (!source.trim()) return toast('Hãy chọn tệp hoặc dán nội dung trước.', 'error');
    setResult(null);
    if (way === 'exact') {
      const r = parseQuestions(source, fileName);
      if (!r.questions.length) return toast('Không nhận ra câu hỏi nào. Hãy thử "Giữ nguyên – AI bóc tách".', 'error');
      accept(withMeta(r.questions), r.warnings);
      return;
    }
    if (way === 'generate' && !types.length) return toast('Chọn ít nhất một dạng câu hỏi.', 'error');
    setBusy(way === 'generate' ? 'AI đang soạn câu hỏi…' : 'AI đang bóc tách đề…');
    abort.current = new AbortController();
    setProg(null);
    try {
      const r = await runAiWithProgress({
        mode: way === 'generate' ? 'generate' : 'extract', source, count, types, level, grade,
        meta: { subject: subject || undefined, lesson: lesson.trim() || undefined },
        onProgress: setProg, signal: abort.current.signal,
      });
      const qs = r.questions;
      if (!qs.length) throw new Error(r.stopped ? 'Đã dừng khi AI chưa soạn xong câu nào.' : 'AI không tạo được câu hỏi nào từ nội dung này.');
      const notes = [
        ...(r.stopped ? [`Thầy cô đã bấm Dừng: giữ ${qs.length}${way === 'generate' ? `/${count}` : ''} câu đã soạn xong.`] : []),
        ...(r.warning ? [r.warning] : []),
        ...qs.flatMap((q, i) => (q.needs_review ? [`Câu ${i + 1}: chưa xác định được đáp án đúng.`] : [])),
      ];
      setResult({ questions: qs, warnings: notes, dups: [] });
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
      setProg(null);
      abort.current = null;
    }
  };

  const save = async () => {
    if (!result) return;
    // Chế độ nhập nguyên gốc phiếu HTML tương tác
    if (importMode === 'raw_html' && result.rawHtml && !onQuestions) {
      setBusy('Đang lưu phiếu HTML nguyên gốc…');
      try {
        const raw = result.rawHtml;
        const q = newQuiz(title.trim() || raw.meta.title || raw.fileName.replace(/\.[^.]+$/, ''));
        Object.assign(q, place ?? {});
        if (subject || raw.meta.subject) q.subject = subject || raw.meta.subject;
        if (raw.meta.grade && !q.grade) q.grade = raw.meta.grade;
        q.questions = [];
        q.html_worksheet = {
          html: raw.html,
          question_count: raw.meta.questionCount || 1,
          has_anti_cheat: raw.meta.hasAntiCheat,
          source_name: raw.fileName,
        };
        const saved = await api.saveQuiz(q);
        toast(`Đã lưu nguyên gốc phiếu HTML "${q.title}" (${q.html_worksheet.question_count} câu).`, 'ok');
        onDone?.(saved.id);
      } catch (e) {
        toast((e as Error).message, 'error');
        setBusy('');
      }
      return;
    }
    if (!result.questions.length) return;
    setBusy(hasImportedImages(result.questions) ? 'Đang tải hình ảnh trong tệp…' : 'Đang lưu…');
    try {
      // Ảnh nhúng trong tệp Word: nén rồi tải lên kho, thay bằng URL thật
      const questions = await resolveImportedImages(result.questions, async (blob, name) => uploadFile(await compressImage(blob), name));
      if (onQuestions) {
        setBusy('');
        return onQuestions(questions);
      }
      const q = newQuiz(title.trim() || (way === 'gform' ? 'Bộ đề từ Google Form' : 'Bộ đề từ tài liệu'));
      Object.assign(q, place ?? {}); // đặt vào mục đang chọn ở cây thư mục (nếu có)
      if (subject) q.subject = subject;
      q.questions = questions;
      const saved = await api.saveQuiz(q);
      toast(`Đã lưu ${q.questions.length} câu hỏi.`, 'ok');
      onDone?.(saved.id);
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy('');
    }
  };

  /** Vẫn giữ một câu bị đánh dấu trùng (đưa lại vào danh sách nhập) */
  const keepDup = (dupIdx: number) => {
    if (!result) return;
    const item = result.dups[dupIdx];
    if (!item) return;
    setResult({
      ...result,
      questions: [...result.questions, item],
      dups: result.dups.filter((_, i) => i !== dupIdx),
    });
    toast('Đã đưa câu hỏi trở lại danh sách nhập.', 'ok');
  };

  // Đóng hộp thoại giữa chừng thì dừng luôn lượt gọi AI
  useEffect(() => () => abort.current?.abort(), []);
  const aiRunning = !!busy && !!abort.current;

  const review = result?.questions.filter((q) => q.needs_review).length ?? 0;
  const oralCount = result?.questions.filter((q) => q.type === 'oral').length ?? 0;
  const dropOral = () => {
    if (!result) return;
    const questions = result.questions.filter((q) => q.type !== 'oral');
    toast(`Đã loại bỏ ${oralCount} câu trả lời miệng.`, 'ok');
    setResult(questions.length ? { ...result, questions } : null);
  };
  const byType = result ? COMPOSER_TYPES.map((t) => [t, result.questions.filter((q) => q.type === t).length] as const).filter(([, n]) => n) : [];

  return (
    <Modal
      wide
      title="Tạo câu hỏi từ tài liệu"
      onClose={onClose}
      footer={
        result ? (
          <>
            <button className="btn ghost" onClick={() => { setResult(null); setImportMode('extract'); }}>Làm lại</button>
            {importMode === 'raw_html' && result.rawHtml && !onQuestions ? (
              <button className="btn violet lg" onClick={save} disabled={!!busy}>
                <FileCode2 size={18} /> Lưu nguyên gốc phiếu HTML ({result.rawHtml.meta.questionCount} câu)
              </button>
            ) : (
              <button className="btn violet lg" onClick={save} disabled={!!busy || !result.questions.length}>
                {onQuestions ? `Thêm ${result.questions.length} câu vào bộ đề` : `Lưu ${result.questions.length} câu thành bộ đề mới`}
              </button>
            )}
          </>
        ) : (
          <>
            {aiRunning && <AiProgressPanel prog={prog} generate={way === 'generate'} />}
            {aiRunning
              ? <button className="btn danger" onClick={() => abort.current?.abort()}><Square size={16} /> Dừng{prog?.done ? `, giữ ${prog.done} câu đã xong` : ''}</button>
              : <button className="btn ghost" onClick={onClose}>Hủy</button>}
            <button className="btn accent lg" onClick={run} disabled={!!busy || (way === 'gform' ? !formUrl.trim() || !canReadForm : !source.trim())}>
              {way === 'exact' ? <Wand2 size={20} /> : way === 'gform' ? <ClipboardList size={20} /> : <Sparkles size={20} />} {busy || (way === 'exact' ? 'Bóc tách đề' : way === 'gform' ? 'Tải câu hỏi' : 'Chạy AI')}
            </button>
          </>
        )
      }
    >
      {!result ? (
        <div className="stack" style={{ gap: 16 }}>
          <div className="alert ok" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="grow" style={{ minWidth: 220 }}>
              <b>Soạn trên Word theo file mẫu</b>
              <div className="small">Đúng mẫu thì nhập ngay câu hỏi kèm đáp án, thời gian, điểm, hình ảnh: không cần AI, không phải sửa lại. File có sẵn lời nhắc để nhờ ChatGPT/Gemini trình bày lại bộ câu hỏi cũ theo mẫu.</div>
            </div>
            <div className="tpl-picks" role="group" aria-label="Chọn file Word mẫu">
              <button type="button" className="btn success" onClick={() => downloadTemplate('quiz7')} title="Một đáp án, Nhiều đáp án, Đúng/Sai, Điền chỗ trống, Sắp xếp, Nối cột, Kéo thả vào chỗ trống">
                <FileDown size={18} /> <span>Mẫu 7 dạng trắc nghiệm</span>
              </button>
              <button type="button" className="btn success ghost-success" onClick={() => downloadTemplate('full8')} title="7 dạng trắc nghiệm và Trả lời miệng">
                <FileDown size={18} /> <span>Mẫu 8 dạng (có trả lời miệng)</span>
              </button>
            </div>
          </div>
          {way === 'gform' ? (
            <div className="stack">
              <label className="field">
                <span><ClipboardList size={14} /> Link Google Form</span>
                <input className="input" type="url" inputMode="url" value={formUrl} onChange={(e) => setFormUrl(e.target.value)} placeholder="https://docs.google.com/forms/d/…/edit" />
                <small className="help">Dùng link chỉnh sửa (…/edit) của form do chính thầy cô tạo để lấy được cả đáp án đúng và điểm. Link công khai chỉ lấy được câu hỏi và phương án.</small>
              </label>
              {!canReadForm && (
                <div className="alert warn"><AlertTriangle size={20} /><div>Cần kết nối Google Drive (trang Cài đặt) để đọc Google Form: trình duyệt không được phép đọc trực tiếp trang của Google, nên việc đọc form do Apps Script của thầy cô thực hiện.</div></div>
              )}
            </div>
          ) : (
          <>
          <div className="row">
            <button className="btn primary upload-doc" onClick={() => loadFiles()} disabled={!!busy}><FileUp size={18} /> <span>Tải tài liệu lên <span className="nowrap">(.docx, .pdf, .pptx, .xlsx, .csv, .html)</span></span></button>
            {fileName && <span className="badge green">{fileName}</span>}
            <small className="help" style={{ flexBasis: '100%' }}>Chọn được nhiều tệp cùng lúc. Tệp .html (phiếu bài tập tương tác, trang đã lưu của Wayground) được đọc thẳng thành câu hỏi kèm đáp án. Câu trùng nhau chỉ nhập một lần.</small>
          </div>
          <label className="field">
            <span><ClipboardPaste size={14} /> Hoặc dán nội dung tài liệu / đề vào đây</span>
            <textarea className="input" rows={6} value={source} onChange={(e) => setSource(e.target.value)}
              placeholder={'Câu 1: Thủ đô của Việt Nam là?\nA. Huế  B. Hà Nội  C. Đà Nẵng  D. Cần Thơ\nĐáp án: B'} />
          </label>
          </>
          )}

          <div className="type-grid" role="radiogroup" aria-label="Cách tạo câu hỏi">
            {WAYS.map((w) => (
              <button key={w.id} type="button" role="radio" aria-checked={way === w.id} className="type-btn" onClick={() => setWay(w.id)}
                style={way === w.id ? { borderColor: 'var(--violet)', background: 'var(--violet-soft)' } : undefined}>
                <span className="ic" style={{ background: way === w.id ? 'var(--violet)' : '#94a3b8' }}><w.icon size={20} /></span>
                <span><b>{w.title}</b><br /><small className="muted">{w.desc}</small></span>
              </button>
            ))}
          </div>

          <div className="cmp-meta">
            {!onQuestions && (
              <label className="field"><span>Tên bộ đề</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="VD: Ôn tập Toán 5 – Chương 2" /></label>
            )}
            <label className="field"><span>Môn học</span>
              <select className="input" value={subject} onChange={(e) => setSubject(e.target.value)}>
                <option value="">Không ghi môn</option>
                {subject && !SUBJECTS.includes(subject) && <option>{subject}</option>}
                {SUBJECTS.map((s) => <option key={s}>{s}</option>)}
              </select>
            </label>
            <label className="field"><span>Bài học (không bắt buộc)</span><input className="input" value={lesson} onChange={(e) => setLesson(e.target.value)} /></label>
          </div>

          {way === 'generate' && (
            <div className="stack">
              <div className="row">
                <label className="field"><span>Số câu</span><input className="input" type="number" min={1} max={50} value={count} onChange={(e) => setCount(Math.min(50, Math.max(1, Number(e.target.value))))} /></label>
                <label className="field"><span>Mức độ nhận thức</span>
                  <select className="input" value={level} onChange={(e) => setLevel(e.target.value as Level)}>
                    {Object.entries(LEVEL_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </label>
                <label className="field grow"><span>Lớp (không bắt buộc)</span><input className="input" value={grade} onChange={(e) => setGrade(e.target.value)} placeholder="VD: lớp 6" /></label>
              </div>
              <span className="cmp-label">Dạng câu hỏi AI được dùng</span>
              <div className="cmp-tabs" style={{ padding: 0, border: 0 }}>
                {COMPOSER_TYPES.map((t) => {
                  const Ic = TYPE_ICON[t];
                  const on = types.includes(t);
                  return (
                    <button key={t} type="button" role="checkbox" aria-checked={on} className={`cmp-tab ${on ? 'on' : ''}`}
                      onClick={() => setTypes((x) => (on ? x.filter((y) => y !== t) : [...x, t]))}>
                      <Ic size={20} /> {TYPE_LABELS[t]}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {way !== 'exact' && way !== 'gform' && (
            <>
              <p className="help" style={{ margin: 0 }}>Nút <b>Chạy AI</b> gọi Google Gemini bằng khóa API ở trang Cài đặt → Trí tuệ nhân tạo. Luôn kiểm tra lại câu hỏi do AI tạo trước khi dùng.</p>
              <div className="gem-web">
                <div className="row between" style={{ gap: 10 }}>
                  <div className="grow" style={{ minWidth: 220 }}>
                    <b>Dùng Gemini trên trình duyệt</b>
                    <div className="small">Không cần khóa API, không lo hết hạn mức hay máy chủ quá tải: thầy cô dùng chính trang Gemini quen thuộc, phần mềm lo phần lời nhắc và nhận câu hỏi về.</div>
                  </div>
                  <button type="button" className="btn" onClick={copyWebPrompt} disabled={!!busy}><Copy size={16} /> 1. Sao chép lời nhắc</button>
                  <a className="btn" href="https://gemini.google.com/app" target="_blank" rel="noopener noreferrer" onClick={() => setWeb((w) => ({ ...w, open: true }))}><ExternalLink size={16} /> 2. Mở Gemini</a>
                </div>
                {web.open && (
                  <>
                    {web.prompt && <textarea className="input" rows={4} readOnly value={web.prompt} onFocus={(e) => e.currentTarget.select()} aria-label="Lời nhắc để chép tay" />}
                    <label className="field">
                      <span>3. Trong Gemini: dán lời nhắc (Ctrl + V), gửi, chờ xong rồi bấm nút sao chép ở góc khối mã. Dán câu trả lời vào đây:</span>
                      <textarea className="input" rows={4} value={web.answer} onChange={(e) => setWeb({ ...web, answer: e.target.value })} placeholder={'[\n  {"type": "single_choice", "question": "…", "options": […]}\n]'} />
                    </label>
                    <button type="button" className="btn violet" style={{ alignSelf: 'flex-start' }} onClick={useWebAnswer} disabled={!web.answer.trim()}><Sparkles size={16} /> 4. Nhận câu hỏi</button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="stack">
          {/* Nếu là tệp HTML phiếu tương tác (const PHIEU) và đang tạo bộ đề mới: cho chọn giữa tách câu hoặc giữ nguyên gốc */}
          {result.rawHtml && !onQuestions && (
            <div className="card tight stack" style={{ borderColor: importMode === 'raw_html' ? 'var(--violet)' : undefined, background: importMode === 'raw_html' ? 'var(--violet-soft)' : undefined }}>
              <div className="row between" style={{ gap: 8, flexWrap: 'wrap' }}>
                <div className="row" style={{ gap: 8 }}>
                  <FileCode2 size={20} color="var(--violet)" />
                  <b>Phát hiện phiếu bài tập HTML tương tác gốc</b>
                  <span className="badge purple">{result.rawHtml.meta.questionCount} câu · {Math.round(result.rawHtml.meta.sizeBytes / 1024)} KB</span>
                  {result.rawHtml.meta.imageCount > 0 && <span className="badge"><ImageIcon size={12} /> {result.rawHtml.meta.imageCount} hình nhúng</span>}
                </div>
                <button type="button" className="btn sm" onClick={() => setRawPreviewOpen(true)}>
                  <Eye size={16} /> Xem thử phiếu gốc
                </button>
              </div>
              <div className="type-grid" role="radiogroup" aria-label="Cách nhập tệp HTML">
                <button type="button" role="radio" aria-checked={importMode === 'extract'} className="type-btn"
                  style={importMode === 'extract' ? { borderColor: 'var(--violet)', background: '#fff' } : undefined}
                  onClick={() => setImportMode('extract')}>
                  <span className="ic" style={{ background: importMode === 'extract' ? 'var(--violet)' : '#94a3b8' }}><ListChecks size={18} /></span>
                  <span><b>Tách thành từng câu Quickplay</b><br /><small className="muted">Dùng được với thi trắc nghiệm nhanh, đảo câu, bảng xếp hạng từng câu.</small></span>
                </button>
                <button type="button" role="radio" aria-checked={importMode === 'raw_html'} className="type-btn"
                  style={importMode === 'raw_html' ? { borderColor: 'var(--violet)', background: '#fff' } : undefined}
                  onClick={() => setImportMode('raw_html')}>
                  <span className="ic" style={{ background: importMode === 'raw_html' ? 'var(--violet)' : '#94a3b8' }}><FileCode2 size={18} /></span>
                  <span><b>Nhập nguyên gốc phiếu HTML tương tác</b><br /><small className="muted">Giữ 100% ảnh, bảng Đúng/Sai, xếp nhóm, Scratch, bộ gõ Telex và giao diện gốc để học sinh làm online.</small></span>
                </button>
              </div>
              {importMode === 'raw_html' && (
                <div className="stack" style={{ gap: 6 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    {Object.entries(result.rawHtml.meta.types).map(([k, n]) => (
                      <span key={k} className="badge blue">{PHIEU_TYPE_LABELS[k] ?? k}: {n}</span>
                    ))}
                  </div>
                  <small className="muted">
                    {result.rawHtml.meta.hasAntiCheat
                      ? 'Quickplay tự gỡ lớp khóa màn hình cũ trong tệp HTML để tránh xung đột; thầy cô dùng chế độ giám sát của Quickplay khi tổ chức phòng.'
                      : 'Tệp HTML được lưu nguyên vẹn trên Quickplay/Google Drive và chạy trong khung cô lập an toàn.'}
                  </small>
                  {!onQuestions && (
                    <label className="field" style={{ maxWidth: 460 }}>
                      <span>Tên bộ đề</span>
                      <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={result.rawHtml.meta.title || result.rawHtml.fileName} />
                    </label>
                  )}
                </div>
              )}
            </div>
          )}

          {importMode !== 'raw_html' && (
            <>
              <div className={`alert ${review ? 'warn' : 'ok'}`}>
                {review ? <AlertTriangle size={20} /> : null}
                <div>
                  Nhận được <b>{result.questions.length}</b> câu hỏi: {byType.map(([t, n]) => `${n} ${TYPE_LABELS[t]}`).join(' · ')}.{' '}
                  {review ? <>Có <b>{review}</b> câu tô vàng thiếu đáp án – bấm <b>Sửa</b> trong bộ đề để bổ sung.</> : 'Tất cả câu đã có đáp án.'}
                  {result.warnings.length > 0 && (
                    <details style={{ marginTop: 6 }}>
                      <summary>Chi tiết ({result.warnings.length})</summary>
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{result.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
                    </details>
                  )}
                </div>
              </div>
              {result.dups.length > 0 && (
                <div className="alert warn">
                  <AlertTriangle size={20} />
                  <div style={{ width: '100%' }}>
                    Đã có <b>{result.dups.length}</b> câu trong đề (trùng cả câu hỏi, đáp án và dạng câu) nên <b>không nhập nữa</b>.
                    <details style={{ marginTop: 6 }}>
                      <summary>Xem các câu bị bỏ qua ({result.dups.length})</summary>
                      <ul className="stack" style={{ margin: '8px 0 0', paddingLeft: 0, listStyle: 'none', gap: 6 }}>
                        {result.dups.map((d, i) => (
                          <li key={`${d.id}-${i}`} className="row between" style={{ gap: 8, background: 'rgba(255,255,255,0.6)', padding: '6px 10px', borderRadius: 8 }}>
                            <span className="small grow"><b>{TYPE_LABELS[d.type]}:</b> {formatQuestionSnippet(d)}</span>
                            <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                              <button type="button" className="btn icon sm" title="Xem thử câu bị bỏ qua" aria-label={`Xem thử câu trùng ${i + 1}`}
                                onClick={() => setPreview({ list: result.dups, index: i, source: 'dup' })}><Eye size={15} /></button>
                              <button type="button" className="btn sm ghost" title="Vẫn giữ lại câu này để nhập" onClick={() => keepDup(i)}><Plus size={14} /> Giữ lại</button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </details>
                  </div>
                </div>
              )}
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <button type="button" className="btn" onClick={() => loadFiles(true)} disabled={!!busy}><FilePlus2 size={18} /> {busy || 'Tải thêm tệp'}</button>
                {result.questions.length > 0 && (
                  <button type="button" className="btn primary" onClick={() => setPreview({ list: result.questions, index: 0, source: 'kept' })}>
                    <Eye size={18} /> Xem thử toàn bộ ({result.questions.length} câu)
                  </button>
                )}
                {oralCount > 0 && (
                  <button type="button" className="btn" onClick={dropOral} disabled={!!busy} title="Bỏ khỏi danh sách mọi câu thuộc dạng Trả lời miệng">
                    <Trash2 size={18} /> Loại bỏ {oralCount} câu trả lời miệng
                  </button>
                )}
              </div>
              <ol className="stack" style={{ paddingLeft: 0, listStyle: 'none', margin: 0 }}>
                {result.questions.map((q, i) => (
                  <li key={q.id} className="card tight" style={q.needs_review ? { background: 'var(--warn-bg)' } : undefined}>
                    <div className="row between">
                      <div className="row" style={{ gap: 8 }}>
                        <span className="qnum">{i + 1}</span>
                        <span className="badge purple">{TYPE_LABELS[q.type]}</span>
                        {q.needs_review && <span className="badge amber"><AlertTriangle size={12} /> Thiếu đáp án</span>}
                        {(q.stem.image_url || q.options.some((o) => o.image_url)) && <span className="badge"><ImageIcon size={12} /> Có hình</span>}
                      </div>
                      <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                        <button type="button" className="btn icon sm" aria-label={`Xem thử câu ${i + 1}`} title="Xem thử câu này như học sinh"
                          onClick={() => setPreview({ list: result.questions, index: i, source: 'kept' })}><Eye size={16} /></button>
                        <button type="button" className="btn icon sm danger" aria-label={`Bỏ câu ${i + 1}`} title="Bỏ câu này"
                          onClick={() => setResult({ ...result, questions: result.questions.filter((x) => x.id !== q.id) })}><Trash2 size={16} /></button>
                      </div>
                    </div>
                    <p style={{ margin: '8px 0 4px', fontWeight: 700 }}>{htmlToText(q.stem.text).replace(/\[blank_\d+\]/g, '[___]')}</p>
                    {q.options.length > 0 && (
                      <ul className="small" style={{ margin: 0, paddingLeft: 20 }}>
                        {q.options.map((o) => (
                          <li key={o.option_id} style={o.is_correct ? { color: 'var(--success)', fontWeight: 800 } : undefined}>
                            {o.side === 'right' ? '→ ' : ''}{q.type === 'reorder' ? `${(o.order_index ?? 0) + 1}. ` : ''}{htmlToText(o.text)} {o.is_correct ? '✓' : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                    {q.type === 'fill_blank' && (
                      <small className="muted">Từ đúng: {(q.blanks ?? []).map((b) => b.accepted.join(' / ') || '—').join('; ')}{q.distractors?.length ? ` · Từ gây nhiễu: ${q.distractors.join(', ')}` : ''}</small>
                    )}
                    {q.type === 'oral' && q.explanation && <small className="muted">Gợi ý đáp án: {q.explanation}</small>}
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      )}

      {preview && (
        <ImportQuestionPreviewModal
          list={preview.source === 'kept' ? (result?.questions ?? []) : (result?.dups ?? [])}
          index={preview.index}
          source={preview.source}
          onIndex={(index) => setPreview((p) => (p ? { ...p, index } : null))}
          onClose={() => setPreview(null)}
          onRemove={(q) => {
            if (!result) return;
            const next = result.questions.filter((x) => x.id !== q.id);
            setResult({ ...result, questions: next });
            if (!next.length) setPreview(null);
            else setPreview((p) => (p ? { ...p, index: Math.min(p.index, next.length - 1) } : null));
          }}
          onKeepDup={(q) => {
            if (!result) return;
            const idx = result.dups.findIndex((x) => x.id === q.id);
            if (idx >= 0) keepDup(idx);
            const nextDups = result.dups.filter((x) => x.id !== q.id);
            if (!nextDups.length) setPreview(null);
            else setPreview((p) => (p ? { ...p, index: Math.min(p.index, nextDups.length - 1) } : null));
          }}
        />
      )}

      {rawPreviewOpen && result?.rawHtml && (
        <Modal
          wide
          title={`Xem thử phiếu HTML gốc · ${title.trim() || result.rawHtml.meta.title || result.rawHtml.fileName}`}
          onClose={() => setRawPreviewOpen(false)}
          footer={<button type="button" className="btn primary" onClick={() => setRawPreviewOpen(false)}>Đóng xem thử</button>}
        >
          <HtmlWorksheetFrame
            html={result.rawHtml.html}
            title={result.rawHtml.fileName}
            mode="preview"
            height="72vh"
            showResetButton
          />
        </Modal>
      )}
    </Modal>
  );
}

const mmss = (ms: number) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec} giây` : `${Math.floor(sec / 60)} phút ${String(sec % 60).padStart(2, '0')} giây`;
};

/** Tiến độ AI: %, đang soạn câu thứ mấy, dạng nào, đã xong bao nhiêu theo từng dạng, thời gian đã chạy và còn lại. */
function AiProgressPanel({ prog, generate }: { prog: AiProgress | null; generate: boolean }) {
  // Đồng hồ chạy mỗi giây để thời gian vẫn nhảy khi AI đang nghĩ (chưa gửi thêm chữ nào)
  const start = useRef(Date.now());
  const box = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); // hộp thoại dài: cuộn tới bảng tiến độ để thấy ngay
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const elapsed = Date.now() - start.current;
  const p = prog;
  const known = !!p?.total;
  const types = COMPOSER_TYPES.filter((t) => p?.byType[t]);
  // Thời gian còn lại: lấy ước lượng lúc có tiến độ gần nhất, trừ dần theo đồng hồ
  const eta = p?.etaMs !== undefined ? Math.max(0, p.etaMs - (elapsed - p.elapsedMs)) : undefined;
  return (
    <div className="ai-prog" role="status" aria-live="polite" ref={box}>
      <div className="row between" style={{ gap: 8 }}>
        <b>
          {p?.note ? p.note
            : !p || (!p.done && !p.currentType) ? 'AI đang đọc tài liệu và bắt đầu soạn…'
            : known ? (p.done >= p.total ? `Đã soạn xong ${p.total} câu, đang hoàn tất…` : `Đang soạn câu ${p.current}/${p.total}${p.currentType ? ` · dạng ${TYPE_LABELS[p.currentType]}` : ''}`)
            : `Đang tách câu ${p.current}${p.currentType ? ` · dạng ${TYPE_LABELS[p.currentType]}` : ''}`}
        </b>
        {known && <b className="ai-pct">{p!.pct}%</b>}
      </div>
      <div className={`progress ${known ? '' : 'wait'}`} aria-hidden><i style={{ width: known ? `${Math.max(3, p!.pct)}%` : '100%' }} /></div>
      <div className="small">
        {p ? <>Đã xong <b>{p.done}{known ? `/${p.total}` : ''}</b> câu</> : 'Chưa xong câu nào'}
        {' · '}đã chạy {mmss(elapsed)}
        {eta !== undefined && p!.done < p!.total && <> · còn khoảng <b>{mmss(eta)}</b></>}
        {generate && p && p.batches > 1 && <> · đợt {p.batch}/{p.batches}</>}
      </div>
      {types.length > 0 && (
        <div className="row small" style={{ gap: 6 }}>
          {types.map((t) => <span key={t} className={`badge ${p?.currentType === t ? 'blue' : ''}`}>{TYPE_LABELS[t]}: {p!.byType[t]}</span>)}
        </div>
      )}
    </div>
  );
}

/** Hộp thoại xem thử từng câu hoặc toàn bộ câu vừa nhập đúng như giao diện học sinh (tương tác được ngay, hiện cả ảnh nhúng). */
function ImportQuestionPreviewModal({
  list,
  index,
  source,
  onIndex,
  onClose,
  onRemove,
  onKeepDup,
}: {
  list: Question[];
  index: number;
  source: 'kept' | 'dup';
  onIndex: (i: number) => void;
  onClose: () => void;
  onRemove: (q: Question) => void;
  onKeepDup: (q: Question) => void;
}) {
  const safeIdx = Math.max(0, Math.min(index, list.length - 1));
  const rawQ = list[safeIdx];
  const [reveal, setReveal] = useState(true);
  const [chosen, setChosen] = useState<Answer | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    setChosen(null);
    setRatio(null);
    setReveal(true);
  }, [safeIdx, rawQ?.id]);

  if (!rawQ) return null;
  const q = resolvePreviewQuestion(rawQ);
  const isDup = source === 'dup';

  return (
    <Modal
      wide
      title={`${isDup ? 'Xem thử câu trùng bị bỏ qua' : 'Xem thử câu hỏi'} (${safeIdx + 1}/${list.length})`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" disabled={safeIdx <= 0} onClick={() => onIndex(safeIdx - 1)}>
            <ArrowLeft size={16} /> Câu trước
          </button>
          <button type="button" className="btn ghost" onClick={() => { setChosen(null); setRatio(null); setReveal((r) => !r); setRound((n) => n + 1); }}>
            {reveal ? 'Ẩn đáp án để thử làm' : 'Hiện đáp án đúng'}
          </button>
          {isDup ? (
            <button type="button" className="btn success" onClick={() => onKeepDup(rawQ)}>
              <Plus size={16} /> Vẫn giữ câu này
            </button>
          ) : (
            <button type="button" className="btn danger" onClick={() => onRemove(rawQ)}>
              <Trash2 size={16} /> Bỏ câu này
            </button>
          )}
          <button type="button" className="btn primary" disabled={safeIdx >= list.length - 1} onClick={() => onIndex(safeIdx + 1)}>
            Câu sau <ArrowRight size={16} />
          </button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        <div className="row between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: 6 }}>
            <span className="badge purple">{TYPE_LABELS[q.type]}</span>
            <span className="badge blue">{q.time_limit_seconds} giây · {q.points} điểm</span>
            {q.needs_review && <span className="badge amber"><AlertTriangle size={12} /> Thiếu đáp án</span>}
          </div>
          {ratio !== null && (
            <span className={`badge ${ratio === 1 ? 'green' : ratio > 0 ? 'amber' : 'red'}`}>
              {ratio === 1 ? 'Chính xác!' : ratio > 0 ? `Đúng ${Math.round(ratio * 100)}%` : 'Chưa đúng'}
            </span>
          )}
          {!reveal && (
            <button type="button" className="btn sm ghost" onClick={() => { setChosen(null); setRatio(null); setRound((n) => n + 1); }}>
              <RotateCcw size={14} /> Làm lại câu này
            </button>
          )}
        </div>
        <div style={{ padding: '14px', borderRadius: 14, background: 'var(--surface-2, #f5f7fb)', border: '1px solid var(--border, #dbe3ee)' }}>
          <PlayQuestion
            key={`${rawQ.id}-${round}-${reveal ? 'r' : 'p'}`}
            q={q}
            seed={safeIdx * 17 + 5}
            shuffleOptions={false}
            disabled={reveal || chosen !== null}
            reveal={reveal || chosen !== null}
            chosen={chosen}
            onSubmit={(a) => {
              setChosen(a);
              setRatio(a.kind === 'oral' ? null : gradeRatio(q, a));
              setReveal(true);
            }}
          />
        </div>
        {q.explanation && (
          <div className="alert ok">
            <div><b>Gợi ý / Giải thích:</b> {q.explanation}</div>
          </div>
        )}
      </div>
    </Modal>
  );
}
