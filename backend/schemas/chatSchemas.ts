import { z } from 'zod';

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
});

// Only an identity is accepted from the browser. Answer snapshots are server-owned.
const sourceNoteIdSchema = z.string().regex(/^[a-f\d]{24}$/i, '笔记 ID 无效').optional();

const relatedNoteObjectSchema = z.object({
  noteId: z.string().min(1, '缺少笔记 ID'),
  id: z.string().optional(),
  title: z.string().optional(),
  content: z.string().optional(),
  score: z.number().optional(),
  similarity: z.number().optional(),
  matchType: z.string().optional(),
  reason: z.string().optional(),
  createdAt: z.union([z.string(), z.date()]).optional(),
});

const relatedNoteSchema = z.union([z.string().min(1, '缺少笔记 ID'), relatedNoteObjectSchema]);

export const saveSessionSchema = z.object({
  body: z.object({
    sessionId: z.string().min(1, '缺少 sessionId 参数').optional(),
    title: z.string().optional(),
    messages: z.array(messageSchema),
    relatedNotes: z.array(relatedNoteSchema).optional(),
    sourceNoteId: sourceNoteIdSchema,
  }),
});

export const deleteSessionSchema = z.object({
  params: z.object({
    sessionId: z.string().min(1, '缺少 sessionId 参数'),
  }),
});

export const streamChatSchema = z.object({
  body: z.object({
    sessionId: z.string().optional(),
    requestId: z.string().trim().min(1).max(150).optional(),
    questionId: sourceNoteIdSchema,
    retryOfRequestId: z.string().trim().min(1).max(150).optional(),
    title: z.string().optional(),
    messages: z.array(messageSchema).min(1, '消息列表不能为空'),
    sourceNoteId: sourceNoteIdSchema,
  }),
});

export const summarizeTitleSchema = z.object({
  body: z.object({
    userContent: z.string().min(1, '用户内容不能为空'),
    aiContent: z.string().min(1, 'AI内容不能为空'),
  }),
});

export const contextRelatedNotesSchema = z.object({
  body: z.object({
    messages: z.array(messageSchema).min(1, '消息列表不能为空'),
    threshold: z.number().min(0).max(1).optional(),
    limit: z.number().int().positive().max(20).optional(),
    excludeNoteId: z.string().min(1).optional(),
  }),
});
