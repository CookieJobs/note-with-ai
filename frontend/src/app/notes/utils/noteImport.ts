import { beijingDate } from './noteFeed';

export const IMPORT_LIMIT = 10;
export const TEXT_LIMIT = 50_000;

export type ImportDraft = { title: string; text: string; date: string };

export function beijingDay(now = Date.now()) {
  return beijingDate(new Date(now));
}

export function validateDraft(draft: ImportDraft): string {
  if (!draft.text.trim()) return '正文不能为空';
  if (draft.text.includes('\0')) return '请使用 UTF-8 文本';
  if (draft.text.length > TEXT_LIMIT) return '正文超过 50,000 个字符，请分篇导入';
  if (Array.from(draft.title.trim()).length > 100 || /[\r\n\u2028\u2029]/.test(draft.title)) return '标题请保持单行，最多 100 字';
  return dateError(draft.date);
}

function dateError(date: string): string {
  if (!date) return '';
  const parsed = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date < '1000-01-01') return '请检查原始日期';
  return date > beijingDay() ? '原始日期不能晚于今天' : '';
}

export function pastedNotes(value: string): ImportDraft[] {
  const normalized = value.replace(/\r\n?/g, '\n');
  const parts = normalized.split(/^[ \t]*---笔记---[ \t]*$/m);
  return parts.map((text, index) => {
    if (index > 0) text = text.replace(/^\n/, '');
    if (index < parts.length - 1) text = text.replace(/\n$/, '');
    return { title: '', text, date: '' };
  }).filter(note => note.text.trim());
}

export async function fileNote(file: File): Promise<ImportDraft> {
  if (!/\.(txt|md|markdown)$/i.test(file.name)) throw Error('仅支持 TXT 和 Markdown 文件');
  if (file.size > TEXT_LIMIT * 4) throw Error('文件过大，请分篇导入');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).replace(/\r\n?/g, '\n');
  } catch { throw Error('无法读取，请另存为 UTF-8 文本'); }
  if (text.includes('\0')) throw Error('请使用 UTF-8 文本');
  if (!text.trim()) throw Error('文件没有正文');
  const name = file.name.replace(/\.[^.]+$/, '');
  const prefix = name.match(/^(\d{4}-\d{2}-\d{2})(?:[ _-]+|$)/);
  if (prefix && !dateError(prefix[1])) {
    return { title: name.slice(prefix[0].length), text, date: prefix[1] };
  }
  return { title: name, text, date: '' };
}
