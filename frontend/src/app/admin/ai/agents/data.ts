'use client';

import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminApi';

export type Agent = 'note_discovery' | 'proactive_question';
export type ResultKind = 'discovery' | 'current' | 'answered';
export type Loop = { startedAt?: string; completedAt?: string; failedAt?: string };
export type Status = Record<Agent, { enabled: boolean; runnable: boolean; grantedCount: number; loop: Loop | null }> & {
  worker: { online: boolean; seenAt: string | null };
};
export type Page<T> = { items: T[]; hasNext: boolean };
export type Account = { id: string; username: string; maskedEmail: string; isActive: boolean } & Record<Agent, boolean>;
export type ProviderCall = {
  attempt: number; requestId: string; model: string; startedAt: string; durationMs?: number;
  delivery?: string; response?: string; phase?: string; code?: string; httpStatus?: number;
};
export type Run = { id: string; owner: string; status: string; createdAt: string; startedAt?: string; finishedAt?: string; failure?: string; costMicros?: number | null; providerCalls?: ProviderCall[] };
export type Result = { id: string; owner: string; at: string | null; expiresAt?: string; status: string };
export type Diagnostics = {
  eligible: boolean; automaticEnabled: boolean; hasCandidate: boolean; nextCheckAt?: string;
  inspected: boolean; deferredReason?: string; failureCount: number; lastOutcome?: string; last?: { status: string };
};
export type Review = { title: string; paragraphs: string[]; checkedSourceCount?: number };
export type BulkResult = {
  items: { owner: string; agent: Agent; outcome: string; message?: string }[];
  switches: { agent: Agent; outcome: string; message?: string }[];
};

export const endpoint = '/api/admin/ai/agents';
export const agentNames: Record<Agent, string> = { note_discovery: '笔记发现', proactive_question: '主动提问' };
export function agentPageHref(agent: Agent, owner?: string | null) {
  const path = agent === 'note_discovery' ? '/admin/ai/agents' : '/admin/ai/agents/proactive-question';
  return owner ? `${path}?owner=${encodeURIComponent(owner)}#agent-operations` : path;
}

export const runLabels: Record<string, string> = {
  queued: '等待执行', running: '执行中', completed: '已完成', no_result: '没有合适结果', failed: '失败', cancelled: '已取消',
  current: '当前题目', answered: '已回答', ready: '已准备', stale: '已失效', dismissed: '已略过',
};

export const reasons: Record<string, string> = {
  budget_exhausted: '预算预留未通过', provider_unavailable: '模型服务配置未就绪',
  daily_limit: '已达每日运行上限', billing_changed: '计费配置变更',
  provider_failed: '模型服务失败', usage_unknown: '模型请求状态或用量未确认', limit_exceeded: '超过执行限制',
  expired_lease: '任务超时', internal_error: '内部错误',
  context_limit: '选题上下文超限', tool_limit: '工具调用超限', invalid_response: '输出格式校验未通过',
  unread_evidence: '引用了未读取的依据', unchecked_search: '搜索结果未完成核对',
  thin_evidence: '现有依据不足', already_answered: '问题已回答', duplicate: '题目重复',
  unsupported_relation: '原文无法支持这项关联', excerpt_mismatch: '摘录与原文不一致',
  stale_revision: '笔记版本已变化', read_failed: '读取原文失败',
  prior_feedback: '符合已有略过或纠正反馈', recent_duplicate: '与近期已问的问题重复',
  publication_failed: '发布题目时失败', publication_stale: '发布前任务已失效',
};

export function useAgentRead<T>(url: string | null, version = 0, refreshMs?: number): { data?: T; error?: string } {
  const [state, setState] = useState<{ url: string; version: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    let current: AbortController | undefined;
    function load(path: string) {
      if (current) return;
      const controller = new AbortController();
      current = controller;
      void adminFetch<T>(path, { signal: controller.signal }).then(data => {
        if (!controller.signal.aborted) setState({ url: path, version, data });
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ url: path, version, error: error instanceof Error ? error.message : '读取失败' });
      }).finally(() => { current = undefined; });
    }
    load(url);
    const timer = refreshMs ? setInterval(() => load(url), refreshMs) : undefined;
    return () => { clearInterval(timer); current?.abort(); };
  }, [url, version, refreshMs]);
  return state && state.url === url && state.version === version ? state : {};
}
