import { describe, expect, it } from 'vitest';
import { copyTitle, isConflict, localIsNewer, locked, sameContent, stripConflictSuffix } from './offlineSync';

describe('phát hiện xung đột khi đồng bộ', () => {
  it('không xung đột khi Drive còn đúng bản máy đã thấy', () => {
    expect(isConflict('2026-11-20T08:00:00.000Z', '2026-11-20T08:00:00.000Z')).toBe(false);
  });

  it('xung đột khi Drive đã đổi sau lần đồng bộ cuối', () => {
    expect(isConflict('2026-11-20T09:00:00.000Z', '2026-11-20T08:00:00.000Z')).toBe(true);
  });

  it('xung đột khi mục đã có trên Drive mà máy chưa từng thấy (base = null)', () => {
    expect(isConflict('2026-11-20T09:00:00.000Z', null)).toBe(true);
  });
});

describe('chọn bản mới hơn', () => {
  it('bản trên máy mới hơn', () => {
    expect(localIsNewer('2026-11-20T10:00:00.000Z', '2026-11-20T09:00:00.000Z')).toBe(true);
  });
  it('bản trên Drive mới hơn', () => {
    expect(localIsNewer('2026-11-20T08:00:00.000Z', '2026-11-20T09:00:00.000Z')).toBe(false);
  });
  it('bằng nhau thì ưu tiên bản trên máy', () => {
    expect(localIsNewer('2026-11-20T09:00:00.000Z', '2026-11-20T09:00:00.000Z')).toBe(true);
  });
});

describe('ghi chú bản sao xung đột', () => {
  it('ghi rõ bản nào được giữ thành bản sao', () => {
    expect(copyTitle('Toán lớp 5', 'trên máy')).toBe('Toán lớp 5 (xung đột – bản trên máy)');
    expect(copyTitle('Toán lớp 5', 'trên Drive')).toBe('Toán lớp 5 (xung đột – bản trên Drive)');
  });
  it('không nối chồng hậu tố khi bản sao tiếp tục bị xung đột', () => {
    expect(stripConflictSuffix('Toán (xung đột – bản trên Drive)')).toBe('Toán');
    expect(copyTitle('Toán (xung đột – bản trên Drive)', 'trên máy')).toBe('Toán (xung đột – bản trên máy)');
    expect(copyTitle('Toán (xung đột – bản trên Drive) (xung đột – bản trên máy)', 'trên Drive')).toBe('Toán (xung đột – bản trên Drive)');
  });
});

describe('so sánh nội dung bỏ qua dấu thời gian', () => {
  it('coi hai bản giống nhau dù khác updated_at, created_at, last_save_id và thứ tự khóa', () => {
    const a = { id: 'q1', title: 'Toán', updated_at: '2026-12-20T01:00:00Z', created_at: '2026-12-01T00:00:00Z', last_save_id: 'sv_1', questions: [{ id: '1', text: 'A' }] };
    const b = { title: 'Toán', id: 'q1', questions: [{ text: 'A', id: '1' }], updated_at: '2026-12-27T08:00:00Z', last_save_id: 'sv_2' };
    expect(sameContent(a, b)).toBe(true);
  });
  it('phát hiện khác biệt nội dung thật', () => {
    const a = { id: 'q1', title: 'Toán', updated_at: '2026-12-20T01:00:00Z', questions: [] };
    const b = { id: 'q1', title: 'Toán sửa', updated_at: '2026-12-20T01:00:00Z', questions: [] };
    expect(sameContent(a, b)).toBe(false);
  });
});

describe('khóa tuần tự', () => {
  it('các thao tác chạy lần lượt, không chen vào nhau', async () => {
    const order: string[] = [];
    const a = locked(async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
      return 1;
    });
    const b = locked(async () => {
      order.push('b');
      return 2;
    });
    expect(await Promise.all([a, b])).toEqual([1, 2]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });

  it('một thao tác lỗi không làm kẹt các thao tác sau', async () => {
    await expect(locked(async () => { throw new Error('lỗi'); })).rejects.toThrow('lỗi');
    expect(await locked(async () => 'tiếp tục')).toBe('tiếp tục');
  });
});
