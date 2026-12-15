import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NoteImportDialog from './NoteImportDialog';
import { authFetch, getUser } from '../../../utils/auth';
import { beijingDay, fileNote, pastedNotes, validateDraft } from '../utils/noteImport';

vi.mock('../../../utils/auth', () => ({ authFetch: vi.fn(), getUser: vi.fn() }));

const user = { id: 'owner', email: 'test@example.invalid', createdAt: '' };
function file(name: string, bytes: Uint8Array) {
  return { name, size: bytes.length, arrayBuffer: async () => bytes.buffer } as File;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const paste = (value: string) => fireEvent.change(screen.getByLabelText('粘贴笔记'), { target: { value } });
const success = (noteId: string, duplicate = false) =>
  new Response(JSON.stringify({ success: true, data: { noteId, duplicate } }));

describe('导入旧笔记', () => {
  beforeEach(() => {
    vi.mocked(getUser).mockReturnValue(user);
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  });
  afterEach(() => { vi.resetAllMocks(); });

  it('只按独占一行的分隔符拆开，不拆 Markdown 横线或空行', () => {
    expect(pastedNotes('甲\r\n\r\n---\r\n乙\r\n---笔记---\r\n丙').map(d => d.text)).toEqual(['甲\n\n---\n乙', '丙']);
    expect(pastedNotes('介绍 ---笔记--- 用法')).toHaveLength(1);
  });

  it('日期取自文件名而非下载时间，校验闰年、未来、超长与错误编码', async () => {
    const draft = await fileNote(file('2024-02-29 日记.md', new TextEncoder().encode('# 一天\r\n第二行')));
    expect(draft).toEqual({ title: '日记', date: '2024-02-29', text: '# 一天\n第二行' });
    expect(validateDraft(draft)).toBe('');
    expect(beijingDay(Date.parse('2024-02-28T16:00:00Z'))).toBe('2024-02-29');
    expect(validateDraft({ ...draft, date: '2023-02-29' })).toMatch(/日期/);
    expect(validateDraft({ ...draft, date: '2999-01-01' })).toMatch(/今天/);
    expect(validateDraft({ ...draft, text: 'a'.repeat(50001) })).toMatch(/50,000/);
    await expect(fileNote(file('无效.txt', new Uint8Array([0xff])))).rejects.toThrow('UTF-8');
    await expect(fileNote(file('附件.zip', new Uint8Array()))).rejects.toThrow('仅支持');
  });

  it('本地确认后逐篇保存，只重试未确认的一篇，并提供旧记录入口', async () => {
    const onChange = vi.fn(), onOpen = vi.fn();
    vi.mocked(authFetch).mockResolvedValueOnce(success('a')).mockRejectedValueOnce(new Error('中断')).mockResolvedValueOnce(success('b', true));
    render(<QueryClientProvider client={new QueryClient()}><NoteImportDialog userId={user.id} onClose={vi.fn()} onChange={onChange} onOpen={onOpen} /></QueryClientProvider>);
    paste('甲\n---笔记---\n乙');
    click('预览笔记');
    fireEvent.change(screen.getByLabelText('第 1 篇原始日期'), { target: { value: '2024-03-02' } });
    expect(authFetch).not.toHaveBeenCalled();
    click('确认导入 2 篇');
    await screen.findByText('中断');
    expect(JSON.parse(vi.mocked(authFetch).mock.calls[0][1]!.body as string)).toMatchObject({
      expectedUserId: user.id, date: '2024-03-02', text: '甲',
    });
    click('重试 1 篇');
    await screen.findByText('已导入过');
    expect(authFetch).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalled();
    click('乙');
    expect(onOpen).toHaveBeenCalledWith('b');
  });

  it('限制批量、保护未确认的文字，切换账号后不发送原文', async () => {
    const onClose = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}><NoteImportDialog userId={user.id} onClose={onClose} onChange={vi.fn()} onOpen={vi.fn()} /></QueryClientProvider>);
    paste(Array(11).fill('一篇').join('\n---笔记---\n'));
    click('预览笔记');
    expect(screen.getByRole('alert')).toHaveTextContent('10 篇');
    paste('私有笔记');
    click('关闭'); click('继续导入');
    expect(screen.getByLabelText('粘贴笔记')).toHaveValue('私有笔记');
    click('预览笔记');
    vi.mocked(getUser).mockReturnValue({ ...user, id: 'someoneElse' });
    click('确认导入 1 篇');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('账号已切换'));
    expect(authFetch).not.toHaveBeenCalled();
    click('关闭'); click('放弃并关闭');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
