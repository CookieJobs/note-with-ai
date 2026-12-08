import { fenceDiscoveryNoteTarget } from './discoveryNoteDeletionFence';
import { Types } from 'mongoose';
import { Note } from '../models/Note';
import { parseSearchQuery, buildNoteSearchFilter, calendarMonthRange } from './noteListQueries';
import UserProfile from '../models/UserProfile';
import UserNoteTopicIndex from '../models/UserNoteTopicIndex';
import { chatWithDeepSeek } from './llmService';
import { ErrorHandler } from '../utils/errorHandler';
import { noteEmbeddingService } from './noteEmbeddingService';
import {
  getEnrichmentView,
  noteWriteModule,
  NoteWriteError,
  toNoteDto,
  type CreateNoteInput,
  type NoteDto,
  type NoteWriteResult,
  type UpdateNoteInput,
} from './NoteUpdateOrchestrator';
import { withdrawQuestionWithStaleNoteBestEffort } from './proactiveQuestionStore';
import { runProductionNoteEnrichmentTask } from './noteEnrichmentWorker';
import { decodeNoteCursor, encodeNoteCursor, parseNotePageLimit } from './noteListCursor';
import { meltOneFrostLayer } from './noteFrost';
import { invalidateDiscoverySourceBestEffort } from './noteDiscoveryService';

type NoteListItem = NoteDto & { enrichment: ReturnType<typeof getEnrichmentView> };
export type NotePage = { notes: NoteListItem[]; pageInfo: { nextCursor: string | null; hasMore: boolean } };

function toLlmRole(role: string): 'user' | 'assistant' | 'system' {
  if (role === 'assistant' || role === 'system') return role;
  return 'user';
}

class NoteService {
  async getNotes(userId: string): Promise<NoteListItem[]> {
    const notes = await Note.find({ userId }).sort({ createdAt: -1 });
    return notes.map((note) => {
      const value = typeof note.toObject === 'function' ? note.toObject() : note;
      return {
        ...toNoteDto(value),
        enrichment: getEnrichmentView(value),
      };
    });
  }

  async getNotesPage(userId: string, options: { limit?: number; cursor?: string | null; q?: string }): Promise<NotePage> {
    const limit = parseNotePageLimit(options.limit);
    const query = parseSearchQuery(options.q);
    const cursor = options.cursor ? decodeNoteCursor(options.cursor, query) : null;
    const filter: Record<string, unknown> = { userId };
    const conditions: Record<string, unknown>[] = [];
    if (query) conditions.push(buildNoteSearchFilter(query));
    if (cursor) conditions.push({ $or: [{ createdAt: { $lt: cursor.createdAt } }, { createdAt: cursor.createdAt, _id: { $lt: cursor.id } }] });
    if (conditions.length) filter.$and = conditions;
    const records = await Note.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1);
    const hasMore = records.length > limit;
    const pageRecords = hasMore ? records.slice(0, limit) : records;
    const notes = pageRecords.map((note) => {
      const value = typeof note.toObject === 'function' ? note.toObject() : note;
      return { ...toNoteDto(value), enrichment: getEnrichmentView(value) };
    });
    const last = pageRecords[pageRecords.length - 1];
    return { notes, pageInfo: { hasMore, nextCursor: hasMore && last ? encodeNoteCursor({ createdAt: last.createdAt, id: last._id.toString() }, query) : null } };
  }

  async getNotesCalendar(userId: string, month: string) {
    const { start, end } = calendarMonthRange(month);
    const records = await Note.aggregate<{ _id: string; count: number }>([
      { $match: { userId: new Types.ObjectId(userId), createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Shanghai' } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    const days = records.map(({ _id, count }) => ({ date: _id, count }));
    return { month, timezone: 'Asia/Shanghai', noteCount: days.reduce((sum, day) => sum + day.count, 0), recordedDayCount: days.length, days };
  }

  async getNote(userId: string, noteId: string): Promise<NoteListItem> {
    const note = await Note.findOne({ _id: noteId, userId });
    if (!note) throw ErrorHandler.createNotFoundError('笔记不存在或无权限');
    const value = typeof note.toObject === 'function' ? note.toObject() : note;
    return { ...toNoteDto(value), enrichment: getEnrichmentView(value) };
  }

  // 擦除一层时光冰层。只写 frost 字段，不触碰 updatedAt/revision，也不触发富化或发现调度。
  async meltNoteFrost(userId: string, noteId: string): Promise<{ frostLayers: number }> {
    const identity = { _id: noteId, userId };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // Lean reads preserve missing legacy fields so null can match both missing and explicit null.
      const note = await Note.findOne(identity).select('createdAt frostThawedAt frostMelted').lean();
      if (!note) throw ErrorHandler.createNotFoundError('笔记不存在或无权限');
      const result = meltOneFrostLayer({
        createdAt: note.createdAt,
        thawedAt: note.frostThawedAt,
        melted: note.frostMelted,
      });
      if (!result.changed) return { frostLayers: result.layers };
      const written = await Note.updateOne(
        { ...identity, frostThawedAt: note.frostThawedAt ?? null, frostMelted: note.frostMelted ?? null },
        { $set: { frostThawedAt: result.thawedAt, frostMelted: result.melted } },
        { timestamps: false },
      );
      if (written.matchedCount === 1) return { frostLayers: result.layers };
    }
    throw ErrorHandler.createDatabaseError('积雪状态更新冲突，请重试');
  }

  async createNote(userId: string, data: Pick<CreateNoteInput, 'body' | 'title'>): Promise<NoteWriteResult> {
    return noteWriteModule.create({ userId, body: data.body, title: data.title });
  }

  async deleteNote(userId: string, noteId: string): Promise<void> {
    const note = await Note.findOne({ _id: noteId, userId }, '+discoveryCreated');
    if (!note) throw ErrorHandler.createNotFoundError('笔记不存在或无权限');
    if ((note as any).discoveryCreated) await fenceDiscoveryNoteTarget(userId, noteId);
    else await Note.deleteOne({ _id: noteId, userId });
    await Promise.all([invalidateDiscoverySourceBestEffort(userId, noteId), withdrawQuestionWithStaleNoteBestEffort(userId, noteId)]);
    await UserNoteTopicIndex.deleteOne({ userId, noteId });
    const remainingNotes = await Note.countDocuments({ userId });
    if (remainingNotes < 5) {
      await UserProfile.updateOne(
        { userId },
        {
          $inc: { analysisVersion: 1 },
          $set: {
            profileInvalidatedAt: new Date(),
            analysisStatus: 'idle',
            analysisStartedAt: null,
            analysisError: '笔记数量不足，画像已转为历史快照',
          },
        },
        { upsert: true, setDefaultsOnInsert: true },
      );
    }
  }

  async generateEmbedding(userId: string, noteId: string): Promise<{ embedding?: number[]; skipped?: boolean }> {
    const note = await Note.findOne({ _id: noteId, userId }).select('_id');
    if (!note) throw ErrorHandler.createNotFoundError('笔记不存在或无权限');
    return noteEmbeddingService.generateEmbeddingForNote(userId, noteId);
  }

  async simpleChat(_userId: string, messages: { role: string; content: string }[]): Promise<string> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw ErrorHandler.createValidationError('消息内容无效');
    }
    const safeMessages = messages.map((message) => ({
      role: toLlmRole(message.role),
      content: String(message.content || ''),
    }));
    return chatWithDeepSeek(safeMessages);
  }

  async updateTitle(userId: string, noteId: string, title: string): Promise<NoteWriteResult> {
    const note = await Note.findOne({ _id: noteId, userId });
    if (!note) throw new NoteWriteError('NOTE_NOT_FOUND', '笔记不存在或无权限', 404);
    return noteWriteModule.update({
      userId,
      noteId,
      expectedRevision: typeof note.revision === 'number' && note.revision > 0 ? note.revision : 1,
      changes: { title },
    });
  }

  async getEmbeddingStats(userId: string): Promise<unknown> {
    return noteEmbeddingService.getUserEmbeddingStats(userId);
  }

  async ensureEmbeddings(userId: string, limitNum: number = 20): Promise<{ processed: number; success: number }> {
    return noteEmbeddingService.ensureUserEmbeddings(userId, limitNum);
  }

  async ensureSummaries(userId: string, limitNum: number = 20): Promise<{ processed: number; success: number }> {
    const limit = Math.max(1, Math.min(50, limitNum));
    const pending = await Note.find({
      userId,
      $or: [
        { summary: { $exists: false } },
        { summary: null },
        { summary: '' },
        { concepts: { $exists: false } },
        { 'enrichment.meta.status': { $in: ['missing', 'pending', 'failed'] } },
        { enrichment: { $exists: false } },
        { $expr: { $ne: ['$enrichment.meta.sourceRevision', '$revision'] } },
      ],
    }).select('_id content contentText revision').limit(limit);
    let success = 0;
    for (const note of pending) {
      const baseText = String(note.contentText || note.content || '').trim();
      if (!baseText) continue;
      const status = await runProductionNoteEnrichmentTask({
        noteId: note._id.toString(),
        userId,
        sourceRevision: typeof note.revision === 'number' && note.revision > 0 ? note.revision : 1,
        artifact: 'meta',
      });
      if (status === 'saved') success++;
    }
    return { processed: pending.length, success };
  }

  async regenerateSummary(userId: string, noteId: string): Promise<string> {
    const note = await Note.findOne({ _id: noteId, userId });
    if (!note) throw ErrorHandler.createNotFoundError('笔记不存在或无权限');
    const baseText = String(note.contentText || note.content || '').trim();
    if (!baseText) throw ErrorHandler.createValidationError('内容不能为空');
    const revision = typeof note.revision === 'number' && note.revision > 0 ? note.revision : 1;
    await runProductionNoteEnrichmentTask({ noteId, userId, sourceRevision: revision, artifact: 'meta' });
    const refreshed = await Note.findOne({ _id: noteId, userId, revision }).select('summary');
    return String(refreshed?.summary || '');
  }

  async updateNote(
    userId: string,
    noteId: string,
    data: Pick<UpdateNoteInput, 'expectedRevision' | 'changes'>,
  ): Promise<NoteWriteResult> {
    return noteWriteModule.update({ userId, noteId, ...data });
  }
}

export const noteService = new NoteService();
