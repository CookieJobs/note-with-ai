import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Note } from '../models/Note';
import { ErrorHandler } from '../utils/errorHandler';
import { noteWriteModule } from './NoteUpdateOrchestrator';

const input = z.object({
  // This only guards against switching accounts while the preview is open.
  // The authenticated session owns every write.
  expectedUserId: z.string().min(1),
  title: z.string().max(200),
  text: z.string().max(50_000).refine(value => value.trim() && !value.includes('\0')),
  date: z.iso.date().refine(day => day >= '1000-01-01').optional(),
}).strict();

export async function importNote(userId: string, payload: unknown) {
  const parsed = input.safeParse(payload);
  if (!parsed.success) throw ErrorHandler.createValidationError('请检查标题、正文和原始日期');
  if (parsed.data.expectedUserId !== userId) throw ErrorHandler.createValidationError('账号已切换，请重新选择笔记');
  const { date } = parsed.data;
  const originalDate = date ? new Date(date + 'T00:00:00+08:00') : undefined;
  if (originalDate && originalDate.getTime() > Date.now()) throw ErrorHandler.createValidationError('原始日期不能晚于今天');
  const title = parsed.data.title.trim();
  const text = parsed.data.text.replace(/\r\n?/g, '\n');
  const fingerprint = createHash('sha256').update(JSON.stringify([title, text, date ?? null])).digest('hex');
  // Store literal text nodes. Pasted markup and remote image references stay inert.
  const document = {
    type: 'doc',
    content: text.split('\n').map(line => line
      ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
      : { type: 'paragraph' }),
  };
  await Note.init();
  const result = await noteWriteModule.create({
    userId, title, body: { kind: 'rich-text', document },
    imported: { fingerprint, originalDate },
  });
  return { noteId: result.note._id, duplicate: !!result.duplicate };
}
