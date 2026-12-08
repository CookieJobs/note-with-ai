/*
Input: 聊天消息、笔记来源绑定、讨论轮次与主动提问首答
Output: 保存会话绑定、回答来源快照与重放标识的 Chat 模型
Pos: 后端聊天数据模型
Note: 一旦我被更新，务必更新我的开头注释，以及所属的文件夹的 README
*/
// backend/models/Chat.ts
import mongoose from 'mongoose';

const SourceSnapshotSchema = new mongoose.Schema({
  noteId: { type: String, required: true },
  title: String,
  contentText: { type: String, required: true },
  revision: { type: Number, required: true },
  updatedAt: { type: String, required: true },
  hasImages: { type: Boolean, required: true },
}, { _id: false });

const MessageSchema = new mongoose.Schema({
  role: { type: String, enum: ['user', 'assistant'], required: true },
  content: { type: String, required: true },
  noteTurnRequestId: String,
  sourceSnapshot: { type: SourceSnapshotSchema, default: undefined },
  sourceSnapshots: { type: [SourceSnapshotSchema], default: undefined },
});

const ChatSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true },
    messages: [MessageSchema],
    lastDiscoveryTurnId: mongoose.Schema.Types.ObjectId,
    sourceMode: { type: String, enum: ['single_note', 'multi_note_discovery', 'proactive_question'], default: 'single_note', immutable: true },
    questionTopicKey: { type: String, select: false, immutable: true },
    questionAngle: { type: String, select: false, immutable: true },
    questionId: { type: String, immutable: true },
    questionRequestId: { type: String, immutable: true, select: false },
    questionAnswerHash: { type: String, immutable: true, select: false },
    discoveryId: { type: mongoose.Schema.Types.ObjectId, immutable: true },
    selectedSourceIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined, immutable: true },
    sourceNoteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Note' },
    relatedNotes: [{
      noteId: { type: mongoose.Schema.Types.ObjectId, ref: 'Note' },
      title: String,
      content: String,
      excerpt: String,
      sourceType: { type: String, enum: ['text', 'image', 'mixed'] },
      imageCount: Number,
      firstImageSrc: String,
      createdAtSource: { type: String, enum: ['note'] },
      score: Number,
      matchType: String,
      reason: String,
      createdAt: Date
    }],
  },
  { timestamps: true }
);

// 数据库索引优化
// 1. 用户ID索引 - 提升按用户查询聊天会话的性能
ChatSchema.index({ userId: 1 });

// 2. 复合索引 - 优化按用户和时间查询
ChatSchema.index({ userId: 1, updatedAt: -1 });

// 3. 时间索引 - 提升按时间排序的查询性能
ChatSchema.index({ createdAt: -1 });
ChatSchema.index({ updatedAt: -1 });

// 4. 标题文本索引 - 支持聊天标题搜索
ChatSchema.index({ title: 'text' });

ChatSchema.index({ sourceMode: 1, createdAt: -1, _id: -1 }, { partialFilterExpression: { sourceMode: 'proactive_question' } });
ChatSchema.index({ userId: 1, questionId: 1 }, {
  unique: true, partialFilterExpression: { sourceMode: 'proactive_question' },
});

// ✅ 正确导出 Chat 模型
const Chat = mongoose.model('Chat', ChatSchema);
export default Chat;
