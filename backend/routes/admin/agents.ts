import express from 'express';
import { readAdminTaskQueue } from '../../services/admin/adminTaskQueue';
import { z } from 'zod';
import User from '../../models/User';
import { hasAdminPermission, requireAdminMutationOrigin, requireAdminPermission } from '../../middleware/adminAuth';
import { asyncHandler, ErrorHandler, ResponseHandler } from '../../utils/errorHandler';
import {
  getAgentAccountDiagnostics, getAgentManagementStatus, getAgentResultContent, getAgentResultMetrics,
  listAgentAccounts, listAgentResults, listAgentRuns, type AgentKind,
} from '../../services/admin/adminAgentManagement';
import { runAuditedAdminCommand } from '../../services/admin/adminAuditService';
import { getAdminNoteDiscoveryAccess, setAdminNoteDiscoveryAccess } from '../../services/admin/adminNoteDiscoveryService';
import { setNoteDiscoveryEnvironment, getNoteDiscoveryEnvironment } from '../../services/noteDiscoveryEnvironment';
import {
  getAdminProactiveQuestionAccess, getProactiveQuestionRollout, setAdminProactiveQuestionAccess,
  setAdminProactiveQuestionEnabled,
} from '../../services/proactiveQuestionRollout';
import { DISCOVERY_RUN_STATUSES } from '../../types/noteDiscovery';

const router = express.Router();
const agentSchema = z.enum(['note_discovery', 'proactive_question']);
const resultKind = z.enum(['discovery', 'current', 'answered']);
const idSchema = z.string().regex(/^[a-f\d]{24}$/i).transform(value => value.toLowerCase());
const pageSchema = z.coerce.number().int().min(1).max(500).default(1);
const reasonSchema = z.string().trim().min(5).max(200);
const bulkSchema = z.strictObject({
  users: z.array(idSchema).min(1).max(50),
  agents: z.array(agentSchema).min(1).max(2),
  granted: z.boolean(),
  enable: z.boolean().default(false),
  reason: reasonSchema,
}).refine(input => input.granted || !input.enable);

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw ErrorHandler.createValidationError('请检查查询条件、所选用户和操作原因');
  return result.data;
}

router.get('/status', asyncHandler(async (_req, res) => {
  ResponseHandler.success(res, await getAgentManagementStatus());
}));
router.get('/accounts', requireAdminPermission('users:read'), asyncHandler(async (req, res) => {
  ResponseHandler.success(res, await listAgentAccounts(parse(z.strictObject({
    q: z.string().trim().max(120).default(''), granted: agentSchema.optional(), page: pageSchema,
  }), req.query)));
}));
router.get('/diagnostics', requireAdminPermission('users:read'), asyncHandler(async (req, res) => {
  const { agent, owner } = parse(z.strictObject({ agent: agentSchema, owner: idSchema }), req.query);
  ResponseHandler.success(res, await getAgentAccountDiagnostics(agent, owner));
}));
router.get('/queue', asyncHandler(async (req, res) => {
  const input = parse(z.strictObject({
    agent: z.enum(['note_discovery', 'proactive_question', 'inspiration']),
    id: idSchema.optional(), owner: idSchema.optional(), page: pageSchema,
    state: z.enum(['waiting', 'scheduled', 'running', 'expired', 'deferred', 'holding_result']).optional(),
  }), req.query);
  ResponseHandler.success(res, await readAdminTaskQueue(input));
}));
router.get('/runs', asyncHandler(async (req, res) => {
  ResponseHandler.success(res, await listAgentRuns(parse(z.strictObject({
    agent: agentSchema, id: idSchema.optional(), owner: idSchema.optional(), status: z.enum(DISCOVERY_RUN_STATUSES).optional(), page: pageSchema,
  }), req.query)));
}));
router.get('/metrics', asyncHandler(async (req, res) => {
  const { agent } = parse(z.strictObject({ agent: agentSchema }), req.query);
  ResponseHandler.success(res, await getAgentResultMetrics(agent));
}));
router.get('/results', asyncHandler(async (req, res) => {
  const { kind, page, owner } = parse(z.strictObject({ kind: resultKind, page: pageSchema, owner: idSchema.optional() }), req.query);
  ResponseHandler.success(res, await listAgentResults(kind, page, owner));
}));
router.post('/review', requireAdminPermission('ai:agent_content_review'), requireAdminMutationOrigin, asyncHandler(async (req, res) => {
  const { kind, owner, id, reason } = parse(z.strictObject({ kind: resultKind, owner: idSchema, id: idSchema, reason: reasonSchema }), req.body);
  const result = await runAuditedAdminCommand({
    actorId: req.admin!.id, requestId: req.requestId, action: 'ai.agent_content_reviewed',
    targetType: kind === 'discovery' ? 'NoteDiscovery' : kind === 'current' ? 'ProactiveQuestion' : 'Chat',
    targetId: id, metadata: { reason },
  }, () => getAgentResultContent(kind, id, owner));
  ResponseHandler.success(res, result);
}));

const grantHandlers = {
  note_discovery: { read: getAdminNoteDiscoveryAccess, write: setAdminNoteDiscoveryAccess },
  proactive_question: { read: getAdminProactiveQuestionAccess, write: setAdminProactiveQuestionAccess },
};
const envHandlers = {
  note_discovery: { read: getNoteDiscoveryEnvironment, write: setNoteDiscoveryEnvironment },
  proactive_question: { read: getProactiveQuestionRollout, write: setAdminProactiveQuestionEnabled },
};

type Outcome = 'updated' | 'unchanged' | 'failed' | 'unconfirmed';

router.post('/access', requireAdminPermission('users:status'), requireAdminMutationOrigin, asyncHandler(async (req, res) => {
  const input = parse(bulkSchema, req.body);
  const actor = req.admin!;
  if (input.enable && !hasAdminPermission(actor.role, 'ai:discovery_manage')) {
    throw ErrorHandler.createAuthorizationError('没有开启 Agent 生成的权限');
  }
  const users = [...new Set(input.users)];
  const agents: AgentKind[] = (['note_discovery', 'proactive_question'] as const).filter(agent => input.agents.includes(agent));
  const items: { owner: string; agent: AgentKind; outcome: Outcome; granted?: boolean; message?: string }[] = [];
  const switches: { agent: AgentKind; outcome: Outcome; enabled?: boolean; message?: string }[] = [];
  const reason = input.reason;
  for (const agent of agents) {
    const handlers = grantHandlers[agent];
    for (const owner of users) {
      try {
        const initial = await handlers.read(owner);
        if (input.granted && await User.exists({ _id: owner, isActive: false })) {
          items.push({ owner, agent, outcome: 'failed', granted: initial.granted, message: '账号已禁用' });
          continue;
        }
        if (initial.granted === input.granted) {
          items.push({ owner, agent, outcome: 'unchanged', granted: initial.granted });
          continue;
        }
        const updated = await runAuditedAdminCommand({
          actorId: actor.id, requestId: `${req.requestId}:${agent}:${owner}`,
          action: `user.${agent}_access_changed`, targetType: 'User', targetId: owner,
          metadata: { reason, nextStatus: input.granted ? 'granted' : 'revoked' },
        }, () => handlers.write(owner, input.granted));
        items.push({ owner, agent, outcome: 'updated', granted: updated.granted });
      } catch (error) {
        const verified = await handlers.read(owner).catch(() => null);
        const rejected = error instanceof Error && 'statusCode' in error
          && (error.statusCode === 400 || error.statusCode === 404);
        const outcome = (verified && verified.granted !== input.granted) || rejected ? 'failed' : 'unconfirmed';
        items.push({ owner, agent, outcome, granted: verified?.granted, ...(rejected ? { message: error.message } : {}) });
      }
    }
  }
  if (input.enable) {
    for (const agent of agents) {
      if (!items.some(item => item.agent === agent && item.granted === true && item.outcome !== 'failed')) {
        switches.push({ agent, outcome: 'failed', message: '没有成功获准试用的账号' });
        continue;
      }
      const handlers = envHandlers[agent];
      try {
        const existing = await handlers.read();
        if (existing.enabled) {
          switches.push({ agent, outcome: 'unchanged', enabled: true });
          continue;
        }
        const updated = await runAuditedAdminCommand<{ enabled: boolean }>({
          actorId: actor.id, requestId: `${req.requestId}:${agent}:switch`, action: `ai.${agent}_environment_changed`,
          targetType: agent === 'note_discovery' ? 'NoteDiscoveryEnvironment' : 'ProactiveQuestionRollout',
          targetId: agent.replace('_', '-'), metadata: { reason, nextStatus: 'enabled' },
        }, () => handlers.write(true));
        switches.push({ agent, outcome: 'updated', enabled: updated.enabled });
      } catch (error) {
        const verified = await handlers.read().catch(() => null);
        const message = error instanceof Error && 'statusCode' in error && error.statusCode === 400 ? error.message : undefined;
        switches.push({ agent, outcome: verified?.enabled === false ? 'failed' : 'unconfirmed', enabled: verified?.enabled, message });
      }
    }
  }
  ResponseHandler.success(res, { items, switches });
}));
export default router;
