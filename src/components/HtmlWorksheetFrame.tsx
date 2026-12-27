// Khung chạy phiếu bài tập HTML tương tác nguyên gốc trong iframe cô lập (srcDoc)
// và nhận kết quả nộp bài qua postMessage để đồng bộ lên Quickplay.
import { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { buildWorksheetSrcDoc, type WorksheetResultMessage } from '../lib/htmlWorksheet';

interface Props {
  html: string;
  title?: string;
  mode: 'preview' | 'play';
  studentName?: string;
  className?: string;
  schoolName?: string;
  onResult?: (res: WorksheetResultMessage) => void;
  height?: string;
  showResetButton?: boolean;
}

export function HtmlWorksheetFrame({
  html,
  title = 'Phiếu bài tập HTML tương tác',
  mode,
  studentName,
  className,
  schoolName,
  onResult,
  height = 'calc(100vh - 110px)',
  showResetButton = false,
}: Props) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const sentOnce = useRef(false);

  const srcDoc = useMemo(
    () => buildWorksheetSrcDoc(html, { studentName, className, schoolName, mode }),
    [html, studentName, className, schoolName, mode],
  );

  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const data = e.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'qp-html-reset') {
        sentOnce.current = false;
        setReloadKey((k) => k + 1);
        return;
      }
      if (data.type === 'qp-html-result' && onResult) {
        if (mode === 'play' && sentOnce.current) return;
        sentOnce.current = true;
        onResult(data as WorksheetResultMessage);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [mode, onResult]);

  return (
    <div className="stack" style={{ gap: 8, width: '100%' }}>
      {showResetButton && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              sentOnce.current = false;
              setReloadKey((k) => k + 1);
            }}
          >
            <RotateCcw size={15} /> Làm lại phiếu
          </button>
        </div>
      )}
      <iframe
        key={reloadKey}
        ref={iframeRef}
        title={title}
        srcDoc={srcDoc}
        sandbox="allow-scripts allow-downloads allow-modals allow-forms"
        style={{
          width: '100%',
          height,
          minHeight: 520,
          border: '1px solid var(--border, #dbe3ee)',
          borderRadius: 14,
          background: '#fff',
        }}
      />
    </div>
  );
}
