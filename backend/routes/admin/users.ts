import { getAdminProactiveQuestionAccess, setAdminProactiveQuestionAccess } from '../../services/proactiveQuestionRollout';
import express from 'express';
import { asyncHandler, ErrorHandler, ResponseHandler } from '../../utils/errorHandler';
import { requireAdmin, requireAdminMutationOrigin, requireAdminPermission } from '../../middleware/adminAuth';
import { getUser, listUsers, setUserActive } from '../../services/admin/adminUserService';
import { getAdminNoteDiscoveryAccess, setAdminNoteDiscoveryAccess } from '../../services/admin/adminNoteDiscoveryService';
import { runAuditedAdminCommand } from '../../services/admin/adminAuditService';
import { validateAdminDateRange } from '../../utils/adminQueryValidation';

const router = express.Router();
router.use(requireAdmin, requireAdminPermission('users:read'));
router.get('/', asyncHandler(async (req, res) => {
  const raw = req.query; const limit = raw.limit === undefined ? 20 : Number(raw.limit);
  const page = raw.page === undefined ? 1 : Number(raw.page);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(page) || page < 1) throw ErrorHandler.createValidationError('分页参数无效');
  if (raw.status !== undefined && raw.status !== 'active' && raw.status !== 'disabled') throw ErrorHandler.createValidationError('status 无效');
  validateAdminDateRange(raw.createdFrom, raw.createdTo);
  const data = await listUsers({ query: typeof raw.query === 'string' ? raw.query : undefined, status: raw.status === 'active' || raw.status === 'disabled' ? raw.status : undefined, from: typeof raw.createdFrom === 'string' ? raw.createdFrom : undefined, to: typeof raw.createdTo === 'string' ? raw.createdTo : undefined, page, limit, role: req.admin!.role });
  ResponseHandler.success(res, data);
}));
router.get('/:id', asyncHandler(async (req, res) => ResponseHandler.success(res, await getUser(req.params.id, req.admin!.role))));
router.post('/:id/status', requireAdminPermission('users:status'), requireAdminMutationOrigin, asyncHandler(async (req, res) => {
  const { isActive, reason } = req.body ?? {};
  if (typeof isActive !== 'boolean' || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 200) throw ErrorHandler.createValidationError('状态变更原因需为 5-200 个字符');
  const result = await runAuditedAdminCommand({ actorId: req.admin!.id, requestId: req.requestId, action: 'user.status_changed', targetType: 'User', targetId: req.params.id, metadata: { reason: reason.trim(), nextStatus: isActive ? 'active' : 'disabled' } }, () => setUserActive(req.params.id, isActive));
  ResponseHandler.success(res, result);
}));
router.get('/:id/note-discovery-access', asyncHandler(async (req, res) => {
  ResponseHandler.success(res, await getAdminNoteDiscoveryAccess(req.params.id));
}));
router.post('/:id/note-discovery-access', requireAdminPermission('users:status'), requireAdminMutationOrigin, asyncHandler(async (req, res) => {
  const { granted, reason } = req.body ?? {};
  if (typeof granted !== 'boolean' || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 200) {
    throw ErrorHandler.createValidationError('请提供明确的试用权限和 5-200 个字符的变更原因');
  }
  const result = await runAuditedAdminCommand({
    actorId: req.admin!.id,
    requestId: req.requestId,
    action: 'user.note_discovery_access_changed',
    targetType: 'User',
    targetId: req.params.id,
    metadata: { reason: reason.trim(), nextStatus: granted ? 'granted' : 'revoked' },
  }, () => setAdminNoteDiscoveryAccess(req.params.id, granted));
  ResponseHandler.success(res, result);
}));
router.get('/:id/proactive-question-access', asyncHandler(async (req, res) => {
  ResponseHandler.success(res, await getAdminProactiveQuestionAccess(req.params.id));
}));
router.post('/:id/proactive-question-access', requireAdminPermission('users:status'), requireAdminMutationOrigin, asyncHandler(async (req, res) => {
  const { granted, reason } = req.body ?? {};
  if (typeof granted !== 'boolean' || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 200) {
    throw ErrorHandler.createValidationError('请提供明确的状态和 5-200 个字符的变更原因');
  }
  const result = await runAuditedAdminCommand({
    actorId: req.admin!.id,
    requestId: req.requestId,
    action: 'user.proactive_question_access_changed',
    targetType: 'User',
    targetId: req.params.id,
    metadata: { reason: reason.trim(), nextStatus: granted ? 'granted' : 'revoked' },
  }, () => setAdminProactiveQuestionAccess(req.params.id, granted));
  ResponseHandler.success(res, result);
}));
export default router;
