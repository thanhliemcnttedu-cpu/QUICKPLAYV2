// Kịch bản đầy đủ của đồng bộ ngoại tuyến: ghi khi mất mạng → có mạng thì đẩy → xung đột tạo bản sao.
// Kho trên máy là bộ nhớ tạm; "Drive" là máy chủ giả trong bộ nhớ.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mem } = vi.hoisted(() => ({ mem: new Map<string, unknown>() }));
vi.mock('./idb', () => ({
  kvGet: async (k: string) => (mem.has(k) ? JSON.parse(JSON.stringify(mem.get(k))) : undefined),
  kvSet: async (k: string, v: unknown) => { mem.set(k, JSON.parse(JSON.stringify(v))); },
  kvDel: async (k: string) => { mem.delete(k); },
  kvKeys: async () => [...mem.keys()],
}));

import { flushAll, locked, pullAll, queueWriteRaw, runSync, setBaseRaw, type SyncTransport } from './offlineSync';
import type { Quiz } from './types';

class NetworkError extends Error {
  retryable = true;
}

let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 10, 20, 8, 0, 0) + ++clock * 60_000).toISOString();

// Máy chủ Drive giả
let online = true;
const server = new Map<string, Quiz>();
const serverCalls: string[] = [];
const transport: SyncTransport = {
  isRetryable: (e) => e instanceof NetworkError,
  drive: async <T,>(action: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (!online) throw new NetworkError('mất mạng');
    serverCalls.push(action);
    switch (action) {
      case 'getQuiz': {
        const q = server.get(params.id as string);
        if (!q) throw new Error('Không tìm thấy bộ câu hỏi.');
        return JSON.parse(JSON.stringify(q)) as T;
      }
      case 'saveQuiz': {
        const incoming = params.quiz as Quiz;
        const saveId = typeof params.client_save_id === 'string' ? params.client_save_id : undefined;
        const existing = server.get(incoming.id);
        if (saveId && existing?.last_save_id === saveId) return JSON.parse(JSON.stringify(existing)) as T;
        const q: Quiz = { ...incoming, updated_at: stamp(), ...(saveId ? { last_save_id: saveId } : {}) };
        server.set(q.id, q);
        return JSON.parse(JSON.stringify(q)) as T;
      }
      case 'deleteQuiz':
        if (!server.has(params.id as string)) throw new Error('Không tìm thấy bộ đề cần xóa (mã ' + params.id + ').');
        server.delete(params.id as string);
        return { id: params.id } as T;
      case 'listQuizzes':
        return [...server.values()].map((q) => ({ id: q.id, title: q.title, updated_at: q.updated_at })) as T;
      case 'listClasses':
        return [] as T;
      case 'getCatalog':
        return { subjects: [], updated_at: stamp() } as T;
      default:
        throw new Error('Hành động không hỗ trợ trong máy chủ giả: ' + action);
    }
  },
};

function quiz(id: string, title: string, updated_at: string): Quiz {
  return { id, title, questions: [], visibility: 'private', created_at: updated_at, updated_at } as unknown as Quiz;
}

beforeEach(() => {
  mem.clear();
  server.clear();
  serverCalls.length = 0;
  online = true;
});

describe('đồng bộ ngoại tuyến', () => {
  it('khi mất mạng: thay đổi nằm trong hàng đợi, không mất; có mạng lại thì đẩy lên', async () => {
    // Máy đã có bộ đề từ Drive
    server.set('q1', quiz('q1', 'Toán', stamp()));
    await pullAll(transport);
    expect(mem.has('quiz:q1')).toBe(true);

    // Mất mạng: sửa bộ đề trên máy
    online = false;
    mem.set('quiz:q1', quiz('q1', 'Toán (sửa khi mất mạng)', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    const off = await flushAll(transport);
    expect(off.offline).toBe(true);
    expect(off.pending).toBe(1);
    expect(server.get('q1')?.title).toBe('Toán'); // Drive chưa thay đổi

    // Có mạng: đẩy lên
    online = true;
    const on = await flushAll(transport);
    expect(on.offline).toBe(false);
    expect(on.pending).toBe(0);
    expect(on.conflicts).toBe(0);
    expect(server.get('q1')?.title).toBe('Toán (sửa khi mất mạng)');
  });

  it('xung đột, bản trên máy mới hơn: bản trên máy vào vị trí chính, bản Drive thành bản sao', async () => {
    server.set('q1', quiz('q1', 'Toán', stamp()));
    await pullAll(transport);
    // Máy khác sửa trên Drive sau lần đồng bộ cuối
    server.set('q1', { ...quiz('q1', 'Toán (máy khác sửa)', stamp()) });
    // Máy này sửa offline sau đó (mới hơn)
    online = false;
    mem.set('quiz:q1', quiz('q1', 'Toán (máy này sửa)', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    online = true;

    const r = await flushAll(transport);
    expect(r.conflicts).toBe(1);
    expect(server.get('q1')?.title).toBe('Toán (máy này sửa)');
    const copies = [...server.values()].filter((q) => q.id !== 'q1');
    expect(copies).toHaveLength(1);
    expect(copies[0].title).toBe('Toán (máy khác sửa) (xung đột – bản trên Drive)');
  });

  it('xung đột, bản trên Drive mới hơn: bản Drive giữ ở vị trí chính, bản trên máy thành bản sao', async () => {
    server.set('q1', quiz('q1', 'Toán', stamp()));
    await pullAll(transport);
    // Máy này sửa offline trước
    online = false;
    mem.set('quiz:q1', quiz('q1', 'Toán (máy này sửa cũ)', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    // Máy khác sửa sau đó trên Drive (mới hơn)
    online = true;
    server.set('q1', quiz('q1', 'Toán (máy khác sửa mới)', stamp()));

    const r = await flushAll(transport);
    expect(r.conflicts).toBe(1);
    expect(server.get('q1')?.title).toBe('Toán (máy khác sửa mới)');
    expect(mem.get('quiz:q1')).toMatchObject({ title: 'Toán (máy khác sửa mới)' });
    const copies = [...server.values()].filter((q) => q.id !== 'q1');
    expect(copies).toHaveLength(1);
    expect(copies[0].title).toBe('Toán (máy này sửa cũ) (xung đột – bản trên máy)');
  });

  it('xóa khi mất mạng: đẩy lệnh xóa khi có mạng', async () => {
    server.set('q1', quiz('q1', 'Toán', stamp()));
    await pullAll(transport);
    online = false;
    mem.delete('quiz:q1');
    await queueWriteRaw('quiz:q1', 'del');
    online = true;
    await runSync(transport, { pull: false });
    expect(server.has('q1')).toBe(false);
  });

  it('kéo về không ghi đè bản đang chờ đẩy', async () => {
    server.set('q1', quiz('q1', 'Toán', stamp()));
    await pullAll(transport);
    online = false;
    mem.set('quiz:q1', quiz('q1', 'Toán đang sửa dở', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    online = true;
    await pullAll(transport); // trước khi đẩy: không được chép đè bản đang chờ
    expect(mem.get('quiz:q1')).toMatchObject({ title: 'Toán đang sửa dở' });
  });

  it('xóa một bộ đề đã không còn trên Drive: coi là xong, không kẹt trong hàng đợi', async () => {
    mem.set('quiz:ma-cu', quiz('ma-cu', 'Đã xóa từ trước', stamp()));
    await queueWriteRaw('quiz:ma-cu', 'del');
    const r = await runSync(transport, { pull: false });
    expect(r.pending).toBe(0);
    expect(r.error).toBeUndefined();
  });

  it('idempotency: phản hồi lần gửi trước bị treo nhưng Drive đã lưu đúng saveId thì không sinh bản sao', async () => {
    mem.set('quiz:q1', quiz('q1', 'Tin học 3', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    const outbox = mem.get('sync:outbox') as Record<string, { saveId?: string }>;
    const saveId = outbox['quiz:q1'].saveId!;
    // Giả lập Drive đã ghi xong lần gửi trước (có last_save_id trùng và updated_at mới) nhưng client chưa nhận phản hồi
    server.set('q1', { ...quiz('q1', 'Tin học 3 (đã lưu trên Drive)', stamp()), last_save_id: saveId });

    const r = await flushAll(transport);
    expect(r.conflicts).toBe(0);
    expect(r.pending).toBe(0);
    expect([...server.values()]).toHaveLength(1);
    expect(mem.get('quiz:q1')).toMatchObject({ title: 'Tin học 3 (đã lưu trên Drive)' });
  });

  it('nội dung giống hệt nhau dù base = null hoặc lệch updated_at: không sinh bản sao xung đột giả', async () => {
    const t1 = stamp();
    const t2 = stamp();
    server.set('q1', quiz('q1', 'Ôn tập lớp 4', t2));
    mem.set('quiz:q1', quiz('q1', 'Ôn tập lớp 4', t1)); // base chưa có (null)
    await queueWriteRaw('quiz:q1', 'put');

    const r = await flushAll(transport);
    expect(r.conflicts).toBe(0);
    expect(r.pending).toBe(0);
    expect([...server.values()]).toHaveLength(1);
  });

  it('pullAll lỗi giữa chừng vẫn giữ mốc sync:base của các bộ đề đã tải thành công trước đó', async () => {
    server.set('q1', quiz('q1', 'Đề 1', stamp()));
    server.set('q2', quiz('q2', 'Đề 2', stamp()));
    const flaky: SyncTransport = {
      isRetryable: (e) => e instanceof NetworkError,
      drive: async <T,>(action: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (action === 'getQuiz' && params.id === 'q2') throw new NetworkError('mất mạng giữa chừng');
        return transport.drive<T>(action, params);
      },
    };
    await expect(pullAll(flaky)).rejects.toThrow('mất mạng giữa chừng');

    // Sau đó sửa q1: vì base của q1 đã được ghi ngay sau khi tải nên không báo xung đột giả
    mem.set('quiz:q1', quiz('q1', 'Đề 1 đã sửa', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    const r = await flushAll(transport);
    expect(r.conflicts).toBe(0);
    expect([...server.values()]).toHaveLength(2);
    expect(server.get('q1')?.title).toBe('Đề 1 đã sửa');
  });

  it('setBaseRaw sau khi đọc từ Drive giúp lần sửa kế tiếp không báo xung đột giả', async () => {
    const t1 = stamp();
    server.set('q1', quiz('q1', 'Tin 5', t1));
    await locked(async () => {
      mem.set('quiz:q1', quiz('q1', 'Tin 5', t1));
      await setBaseRaw('quiz:q1', t1);
    });
    mem.set('quiz:q1', quiz('q1', 'Tin 5 đã sửa', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    const r = await flushAll(transport);
    expect(r.conflicts).toBe(0);
    expect([...server.values()]).toHaveLength(1);
    expect(server.get('q1')?.title).toBe('Tin 5 đã sửa');
  });

  it('tệp JSON hỏng trên Drive (lỗi không phải không tìm thấy): giữ hàng đợi, báo lỗi, KHÔNG ghi đè', async () => {
    server.set('q1', quiz('q1', 'Bản gốc', stamp()));
    mem.set('quiz:q1', quiz('q1', 'Bản sửa', stamp()));
    await queueWriteRaw('quiz:q1', 'put');
    const corrupt: SyncTransport = {
      isRetryable: () => false,
      drive: async <T,>(action: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (action === 'getQuiz') throw new Error('Tệp bộ đề "q1.json" trên Drive bị hỏng (không phải JSON hợp lệ).');
        return transport.drive<T>(action, params);
      },
    };
    const r = await flushAll(corrupt);
    expect(r.pending).toBe(1);
    expect(r.error).toMatch(/bị hỏng/);
    expect(server.get('q1')?.title).toBe('Bản gốc'); // KHÔNG bị ghi đè!
  });

  it('xung đột thật trên một bản sao cũ không nối chồng hậu tố "(xung đột – ...)"', async () => {
    server.set('q1', quiz('q1', 'Toán (xung đột – bản trên Drive)', stamp()));
    await pullAll(transport);
    server.set('q1', quiz('q1', 'Toán (xung đột – bản trên Drive)', stamp())); // đổi updated_at
    mem.set('quiz:q1', { ...quiz('q1', 'Toán sửa khác', stamp()), questions: [{ id: 'x' }] } as unknown as Quiz);
    await queueWriteRaw('quiz:q1', 'put');
    const r = await flushAll(transport);
    expect(r.conflicts).toBe(1);
    const copies = [...server.values()].filter((q) => q.id !== 'q1');
    expect(copies).toHaveLength(1);
    expect(copies[0].title).toBe('Toán (xung đột – bản trên Drive)');
  });
});
