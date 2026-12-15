/*
Input: 笔记持久化字段定义，包括富文本、embedding、推荐缓存、主动提问摘要及导入指纹
Output: Note Mongoose Schema、索引与模型导出
Pos: 后端 数据模型模块
Note: topicIndexSuccess 与 source CAS 同文档写入作为权威快照；内部 fencing 写入不改变用户 updatedAt
*/
// backend/models/Note.ts
import mongoose from 'mongoose';
import type { INote } from '../types';

const EmbeddingMetadataSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true },
    model: { type: String, required: true },
    dimension: { type: Number, required: true },
    modality: { type: String, enum: ['text', 'image', 'image_text'], required: true },
    updatedAt: { type: Date, required: true },
    image: {
      type: new mongoose.Schema(
        {
          assetIds: [{ type: String }],
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { _id: false }
);

const ArtifactStateSchema = new mongoose.Schema(
  {
    status: { type: String, enum: ['missing', 'pending', 'ready', 'failed'], required: true },
    sourceRevision: { type: Number, required: true },
    attemptedAt: { type: Date },
    errorCode: { type: String },
  },
  { _id: false }
);

const NoteEnrichmentSchema = new mongoose.Schema(
  {
    meta: { type: ArtifactStateSchema, required: true },
    embedding: { type: ArtifactStateSchema, required: true },
    recommendations: { type: ArtifactStateSchema, required: true },
  },
  { _id: false }
);

const NoteSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    content: { type: String, required: true },
    // 富文本：TipTap/ProseMirror JSON（可选）
    contentJson: { type: mongoose.Schema.Types.Mixed, default: null },
    // 富文本派生：用于搜索/embedding 的纯文本（可选，建议与 content 保持一致）
    contentText: { type: String, default: '' },
    title: { type: String, default: '' },
    titleOrigin: { type: String, enum: ['default', 'user'] },
    // 语义摘要：用于联想/重排输入（可选，异步生成并缓存）
    summary: { type: String, default: '' },
    // 概念扩展缓存：用于弱关联召回（可选，异步生成并缓存）
    concepts: [{ type: String }],
    // 语义联想结果缓存（用于节省 LLM token 成本）
    recommendCache: { type: mongoose.Schema.Types.Mixed, default: null },
    keywords: { type: [String], default: undefined },
    keywordsOrigin: { type: String, enum: ['default', 'user'] },
    embedding: [{ type: Number }], // 可选字段，可后续异步填充
    embeddingMetadata: { type: EmbeddingMetadataSchema, default: null },
    // Internal stable discovery identity and content-free deletion fence, never public DTO fields.
    importFingerprint: { type: String, select: false },
    discoveryCreated: { type: Boolean, select: false },
    discoveryDeletedAt: { type: Date, select: false },
    // Internal content-free cache. Proactive-question probes reuse it only for the same source revision.
    proactiveQuestionDigest: {
      type: new mongoose.Schema({
        version: Number,
        revision: Number,
        digest: { type: String, default: null },
      }, { _id: false }),
      select: false,
    },
    // 用户写入的独立并发版本；AI 派生写回不增加它。
    revision: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: 'revision 必须是正整数',
      },
    },
    // Standalone-compatible topic-index writes use this fence to order Note and index projections.
    topicIndexFence: { type: Number, select: false },
    topicIndexSuccess: { type: mongoose.Schema.Types.Mixed, select: false },
    topicIndexClaimToken: { type: String, select: false },
    topicIndexClaimVersion: { type: Number, select: false },
    topicIndexClaimUntil: { type: Date, select: false },
    topicIndexScheduled: { type: mongoose.Schema.Types.Mixed, select: false },
    // 仅用于内部 freshness 与降级投影，不会进入普通 Note DTO。
    enrichment: { type: NoteEnrichmentSchema, default: null },
    // 时光冰封：本轮消融锚点（擦净最后一层的时刻）与本轮已擦层数；投影为 frostLayers，不直接暴露原始字段。
    frostThawedAt: { type: Date, default: null },
    frostMelted: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true } // 自动添加 createdAt 和 updatedAt 字段
);

// Deleted stable IDs remain occupied to block stale creates. Ordinary reads, search,
// projections and mutations treat these content-free records exactly like absent notes.
NoteSchema.pre(/^(find|countDocuments|distinct|update|replace|delete)/, function (this: mongoose.Query<any, any>) {
  this.where({ discoveryDeletedAt: { $exists: false } });
});
NoteSchema.pre('aggregate', function () {
  this.pipeline().unshift({ $match: { discoveryDeletedAt: { $exists: false } } });
});

// 数据库索引优化
// 1. 用户ID索引 - 提升按用户查询笔记的性能
NoteSchema.index({ userId: 1 });
NoteSchema.index({ userId: 1, _id: 1 });

// 原笔记仍在时，重复导入、并发确认和断线重试都只创建一篇。
NoteSchema.index({ userId: 1, importFingerprint: 1 }, {
  unique: true, partialFilterExpression: { importFingerprint: { $type: 'string' } },
});

// 2. 复合索引 - 优化有向量的笔记查询
NoteSchema.index({ userId: 1, embedding: 1 });

// 3. 时间索引 - 提升按时间排序的查询性能
NoteSchema.index({ createdAt: -1 });

// 4. 文本索引 - 支持全文搜索（富文本场景用 contentText）
NoteSchema.index({ title: 'text', summary: 'text', content: 'text', contentText: 'text' });

// 5. 关键词索引 - 提升关键词搜索性能
NoteSchema.index({ keywords: 1 });

// 防止模型重复注册（热更新或多次引入时）
export const Note: mongoose.Model<INote> =
  (mongoose.models.Note as mongoose.Model<INote>) ||
  mongoose.model<INote>('Note', NoteSchema);
