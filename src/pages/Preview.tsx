// Giáo viên chơi thử bộ câu hỏi của mình với vai trò học sinh: đúng giao diện trả lời của học sinh, không tạo phòng, không lưu kết quả.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, FileCode2 } from 'lucide-react';
import type { Quiz } from '../lib/types';
import { api } from '../lib/api';
import { Spinner } from '../components/ui';
import { HtmlWorksheetFrame } from '../components/HtmlWorksheetFrame';
import { Wordmark } from '../components/Logo';
import { builtinQuiz, isBuiltinId } from '../lib/factory';
import { Tryout } from './Demo';

export default function Preview() {
  const { id = '' } = useParams();
  const [quiz, setQuiz] = useState<Quiz | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    // Bộ mặc định của Quickplay (id builtin_…) dựng sẵn trong mã, không nằm trong kho
    if (isBuiltinId(id)) {
      const b = builtinQuiz(id);
      if (b) setQuiz(b);
      else setErr('Không tìm thấy bộ câu hỏi mặc định này.');
      return;
    }
    api.getQuiz(id).then(setQuiz).catch((e) => setErr((e as Error).message));
  }, [id]);
  if (err) return <div className="page stack"><div className="alert error"><div>{err}</div></div><Link className="btn" to="/teacher">Về thư viện</Link></div>;
  if (!quiz) return <div className="page"><Spinner label="Đang mở bộ câu hỏi…" /></div>;
  if (quiz.html_worksheet?.html) {
    return (
      <div className="play-bg">
        <div className="play-wrap" style={{ maxWidth: 1120 }}>
          <header className="demo-top">
            <Link to={`/teacher/edit/${id}`} className="btn ghost sm"><ArrowLeft size={16} /> Quay lại trang quản lý phiếu</Link>
            <Wordmark size={28} />
            <span className="grow" />
            <span className="badge purple"><FileCode2 size={14} /> Xem thử phiếu HTML gốc · {quiz.title}</span>
          </header>
          <HtmlWorksheetFrame
            html={quiz.html_worksheet.html}
            title={quiz.title}
            mode="preview"
            height="calc(100vh - 140px)"
            showResetButton
          />
        </div>
      </div>
    );
  }
  if (!quiz.questions.length)
    return <div className="page stack"><div className="alert warn"><div>Bộ câu hỏi này chưa có câu nào để chơi thử.</div></div><Link className="btn primary" to={`/teacher/edit/${id}`}>Thêm câu hỏi</Link></div>;
  return <Tryout key={id} quiz={quiz} previewId={id} readOnly={isBuiltinId(id)} />;
}
