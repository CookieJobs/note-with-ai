/*
Input: 已认证的聊天、会话与主动提问请求
Output: 流式聊天及只读主动提问路由
Pos: 后端 模块
Note: 一旦我被更新，务必更新我的开头注释，以及所属的文件夹的 README
*/
// backend/routes/chat.ts
import express from 'express';
import { getCurrentProactiveQuestion, getProactiveQuestionAnswerStatus, getProactiveQuestionEvidence, getProactiveQuestionPreferences, recordProactiveQuestionVisit, restoreProactiveQuestion, revokeProactiveQuestionFeedback, submitProactiveQuestionFeedback, updateProactiveQuestionPreference } from '../controllers/proactiveQuestionController';
import { 
  saveChatSession, 
  getChatSessions, 
  deleteChatSession, 
  streamChat, 
  summarizeTitle, 
  generateIntro
} from '../controllers/chatController';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../utils/errorHandler';
import { validate } from '../middleware/validate';
import { saveSessionSchema, deleteSessionSchema, streamChatSchema, summarizeTitleSchema } from '../schemas/chatSchemas';

const router = express.Router();

router.post('/proactive-question/visit', authenticateToken, asyncHandler(recordProactiveQuestionVisit));
router.get('/proactive-question/preferences', authenticateToken, asyncHandler(getProactiveQuestionPreferences));
router.patch('/proactive-question/preferences', authenticateToken, asyncHandler(updateProactiveQuestionPreference));
router.post('/proactive-question/:questionId/feedback', authenticateToken, asyncHandler(submitProactiveQuestionFeedback));
router.delete('/proactive-question/feedback/:feedbackId', authenticateToken, asyncHandler(revokeProactiveQuestionFeedback));
router.post('/proactive-question/restore', authenticateToken, asyncHandler(restoreProactiveQuestion));
router.get('/proactive-question/current', authenticateToken, asyncHandler(getCurrentProactiveQuestion));
router.get('/proactive-question/:questionId/answer-status', authenticateToken, asyncHandler(getProactiveQuestionAnswerStatus));
router.get('/proactive-question/:questionId/evidence', authenticateToken, asyncHandler(getProactiveQuestionEvidence));

// 保存聊天记录
router.post('/save', authenticateToken, validate(saveSessionSchema), asyncHandler(saveChatSession));

// 获取所有聊天记录
router.get('/sessions', authenticateToken, asyncHandler(getChatSessions));

// 删除聊天记录
router.delete('/:sessionId', authenticateToken, validate(deleteSessionSchema), asyncHandler(deleteChatSession));

// 聊天标题自动摘要接口
router.post('/summarizeTitle', authenticateToken, validate(summarizeTitleSchema), asyncHandler(summarizeTitle));

// 聊天主链路：流式输出 chunk，并在结束前返回 committed session 快照
router.post('/', authenticateToken, validate(streamChatSchema), asyncHandler(streamChat));

// AI 关怀助手开场白
router.get('/robot/intro', authenticateToken, asyncHandler(generateIntro));

export default router;
