/*
Input: 当前账号、列表刷新与阅读回调
Output: 本地拆分、预览和逐篇确认的导入弹窗
Pos: notes/components；修改时同步 ../README.md
*/
'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, FileUp, Plus, Trash2, X } from 'lucide-react';
import { authFetch, getUser } from '../../../utils/auth';
import { beijingDay, fileNote, IMPORT_LIMIT, pastedNotes, validateDraft, type ImportDraft } from '../utils/noteImport';
import styles from './NoteImportDialog.module.scss';

type Row = ImportDraft & { noteId?: string; duplicate?: boolean; error?: string };
type Props = { userId: string; onClose: () => void; onChange: () => void; onOpen: (id: string) => void };

async function saveRow(userId: string, row: Row): Promise<Row> {
  if (getUser()?.id !== userId) throw Error('账号已切换，请重新打开笔记页');
  const response = await authFetch('/api/notes/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedUserId: userId, title: row.title.trim(), text: row.text, date: row.date || undefined }),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json();
  if (!response.ok || !payload?.success || typeof payload.data?.noteId !== 'string' || !payload.data.noteId
      || typeof payload.data.duplicate !== 'boolean') throw Error(payload?.message || '未能确认保存结果，请重试');
  return { ...row, noteId: payload.data.noteId, duplicate: payload.data.duplicate, error: undefined };
}

export default function NoteImportDialog({ userId, onClose, onChange, onOpen }: Props) {
  const queryClient = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const alive = useRef(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [paste, setPaste] = useState('');
  const [adding, setAdding] = useState(true);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [discard, setDiscard] = useState(false);
  const pending = rows.filter(row => !row.noteId);
  const created = rows.filter(row => row.noteId && !row.duplicate).length;
  const skipped = rows.length - pending.length - created;
  const dirty = !!paste.trim() || pending.length > 0;
  const finished = !adding && !pending.length;
  const close = () => {
    if (busy) return;
    if (dirty) setDiscard(!discard);
    else onClose();
  };
  useLayoutEffect(() => {
    const element = dialog.current!;
    alive.current = true;
    element.showModal();
    return () => { alive.current = false; element.close(); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const preview = async (files: File[] = []) => {
    const drafts = pastedNotes(paste);
    if (drafts.length + rows.length + files.length > IMPORT_LIMIT) {
      setNotice('一次最多导入 10 篇，请分批选择。');
      return;
    }
    const issues: string[] = [];
    setBusy('正在读取…');
    for (const file of files) {
      try { drafts.push(await fileNote(file)); }
      catch (error) { issues.push(file.name + ' · ' + (error instanceof Error ? error.message : '读取失败')); }
    }
    if (drafts.length) {
      setRows([...rows, ...drafts]);
      setPaste('');
      setAdding(false);
    }
    setNotice(issues.join('；') || (drafts.length ? '' : '请先粘贴笔记正文。'));
    setBusy('');
  };

  const submit = async () => {
    if (busy || pending.some(validateDraft)) return;
    const invalid = dialog.current?.querySelector<HTMLInputElement>('input:invalid');
    if (invalid) { invalid.reportValidity(); return; }
    setNotice('');
    const next = [...rows];
    let sent = 0;
    for (const [index, row] of rows.entries()) {
      if (row.noteId) continue;
      if (!alive.current) return;
      setBusy(`正在导入 ${++sent} / ${pending.length}`);
      try { next[index] = await saveRow(userId, row); }
      catch (error) {
        next[index] = { ...row, error: error instanceof Error && error.name === 'Error'
          ? error.message : '未能确认保存结果，请重试' };
      }
      setRows([...next]);
    }
    if (alive.current) {
      setBusy('');
      if (next.some(row => row.noteId)) {
        // Import is also available outside /notes, while the list cache is inactive.
        void queryClient.invalidateQueries({ queryKey: ['notes'], exact: true });
        onChange();
      }
    }
  };

  const patch = (index: number, fields: Partial<Row>) => {
    setRows(rows.map((row, i) => index === i ? { ...row, ...fields, error: undefined } : row));
  };
  const remove = (index: number) => {
    const rest = rows.filter((_, i) => i !== index);
    setRows(rest);
    if (!rest.length) setAdding(true);
  };
  const failed = pending.length > 0 && pending.every(row => row.error);
  return <dialog className={styles.dialog} ref={dialog} aria-labelledby="import-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <header>
      <h2 id="import-title">{discard ? '放弃未导入的内容？' : adding ? '导入旧笔记' : finished ? '导入完成' : '确认笔记内容'}</h2>
      <button type="button" aria-label="关闭" disabled={!!busy} onClick={close}><X size={19} /></button>
    </header>
    {discard ? <>
      <p>关闭后未导入的内容会清空，已保存的笔记不受影响。</p>
      <footer><button onClick={onClose}>放弃并关闭</button><button className={styles.primary} onClick={() => setDiscard(false)}>继续导入</button></footer>
    </> : <>
      <section className={styles.body}>
        {adding ? <>
          <p>先选几篇想回看的笔记。确认导入前，内容只在当前页面处理。</p>
          <textarea className={styles.paste} value={paste} onChange={e => setPaste(e.target.value)} disabled={!!busy}
            aria-label="粘贴笔记" placeholder="在这里粘贴旧笔记…" />
          <p>多篇笔记之间，单独一行写 <code>---笔记---</code> 分隔。每批最多 10 篇。</p>
          <input type="file" multiple accept=".txt,.md,.markdown" hidden ref={chooser} aria-label="选择笔记文件"
            onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; if (files.length) void preview(files); }} />
          <button className={styles.file} disabled={!!busy} onClick={() => chooser.current?.click()}>
            <FileUp size={19} /><span>选择本地文件<small>TXT 或 Markdown · UTF-8 · 每个文件一篇</small></span>
          </button>
          <p>仅导入文字，保留 Markdown 标记。每篇最多 50,000 个字符。文件名如「2024-03-18 春游.md」会自动填入日期。</p>
        </> : <>
          <p role="status">{created || skipped ? `新增 ${created} 篇，跳过已导入的 ${skipped} 篇。` : ''}
            {finished ? '点开任意一篇，即可阅读或与 AI 讨论。' : '原始日期按北京时间记录，留空使用导入时间。'}</p>
          {notice && <p className={styles.error} role="alert">{notice}</p>}
          {rows.map((row, index) => {
            const label = row.title.trim() || row.text.trim().slice(0, 38) || '无标题笔记';
            if (row.noteId) return <div className={styles.result} key={index}>
              <button disabled={!!busy || !finished} onClick={() => { onClose(); onOpen(row.noteId!); }}>
                <span>{label}</span><ArrowUpRight size={16} /></button>
              <small>{row.duplicate ? '已导入过' : '已保存'}</small>
            </div>;
            const problem = validateDraft(row) || row.error;
            return <fieldset key={index} disabled={!!busy} className={styles.item}>
              <div className={styles.fields}>
                <input aria-label={`第 ${index + 1} 篇标题`} placeholder="标题（可选）" value={row.title} onChange={e => patch(index, { title: e.target.value })} />
                <input aria-label={`第 ${index + 1} 篇原始日期`} type="date" min="1000-01-01" max={beijingDay()} value={row.date}
                  onChange={e => patch(index, { date: e.target.value })} />
                <button aria-label={`移除第 ${index + 1} 篇`} title="从本批移除" onClick={() => remove(index)}><Trash2 size={16} /></button>
              </div>
              <textarea aria-label={`第 ${index + 1} 篇正文`} value={row.text} onChange={e => patch(index, { text: e.target.value })} />
              {problem && <p className={styles.error} role="alert">{problem}</p>}
            </fieldset>;
          })}
          {!finished && rows.length < IMPORT_LIMIT && <button disabled={!!busy} onClick={() => { setNotice(''); setAdding(true); }}>
            <Plus size={16} />继续添加
          </button>}
          {!finished && <p>标题、正文和日期均相同的重复导入会跳过。确认后，AI 将按现有笔记流程处理摘要和关联。</p>}
        </>}
        {adding && notice && <p className={styles.error} role="alert">{notice}</p>}
      </section>
      <footer>
        {finished && <small>以后可从「设置」继续导入笔记。</small>}
        {adding && rows.length > 0 && <button disabled={!!busy} onClick={() => { setNotice(''); setPaste(''); setAdding(false); }}>
          {paste.trim() ? '放弃本次添加' : '返回预览'}
        </button>}
        {finished ? <button className={styles.primary} onClick={onClose}>完成</button> :
          <button className={styles.primary} disabled={!!busy || (adding ? !paste.trim() : pending.some(validateDraft))}
            onClick={() => adding ? void preview() : void submit()}>
            {busy || (adding ? '预览笔记' : failed ? `重试 ${pending.length} 篇` : `确认导入 ${pending.length} 篇`)}
          </button>}
      </footer>
    </>}
  </dialog>;
}
