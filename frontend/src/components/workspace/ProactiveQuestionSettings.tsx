'use client';

import { useEffect, useState } from 'react';
import { authFetch } from '../../utils/auth';
import { proactiveQuestionEndpoint, readProactiveQuestionPreferences } from '../../services/proactiveQuestions';
import styles from './Workspace.module.scss';

interface Preference {
  automaticEnabled: boolean;
  feedback: { id: string; action: string; questionText?: string; createdAt?: string }[];
}

const endpoint = proactiveQuestionEndpoint + '/preferences';

export default function ProactiveQuestionSettings() {
  const [preference, setPreference] = useState<Preference | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoadFailed(false);
    void readProactiveQuestionPreferences(controller.signal).then(async response => {
      if (response.status === 404) return;
      if (!response.ok) throw new Error('preference_read_failed');
      const { data } = await response.json();
      if (controller.signal.aborted) return;
      if (typeof data?.automaticEnabled !== 'boolean' || !Array.isArray(data.feedback)) throw new Error('preference_read_failed');
      setPreference(data);
    }).catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [loadAttempt]);

  async function update(next: boolean | string) {
    if (!preference || pending) return;
    setPending(true);
    setError('');
    try {
      const response = typeof next === 'boolean'
        ? await authFetch(endpoint, { method: 'PATCH', body: JSON.stringify({ automaticEnabled: next }) })
        : await authFetch('/api/chat/proactive-question/feedback/' + next, { method: 'DELETE' });
      if (!response.ok) throw new Error('preference_write_failed');
      setPreference(current => current && (typeof next === 'boolean'
        ? { ...current, automaticEnabled: next }
        : { ...current, feedback: current.feedback.filter(item => item.id !== next) }));
      window.dispatchEvent(new Event('proactive-question-preference-change'));
    } catch { setError('暂时无法保存，请重试。'); }
    finally { setPending(false); }
  }

  if (!preference) return loadFailed ? <div className={styles.settingRow}>
    <p role="alert">暂时无法读取主动提问设置。</p>
    <button className={styles.button} type="button" onClick={() => setLoadAttempt(value => value + 1)}>重试</button>
  </div> : null;
  return <>
    <div className={styles.settingRow}>
      <div><strong>在 AI 对话中显示为我准备的问题</strong><p>根据你的笔记和此前回答，在后台准备值得聊的问题。</p></div>
      <button type="button" role="switch" aria-label="在 AI 对话中显示为我准备的问题"
        aria-checked={preference.automaticEnabled} disabled={pending} className={styles.switch}
        onClick={() => void update(!preference.automaticEnabled)}><span /></button>
    </div>
    {!!preference.feedback.length && <details><summary>已隐藏的主题</summary>
      {preference.feedback.map(item => <div key={item.id} className={styles.settingRow}>
        <div><strong>{item.questionText || '较早隐藏的问题'}</strong><p>
          {item.action === 'resolved' ? '这件事已想清楚' : item.action === 'incorrect' ? '前提不对' : item.action === 'replace' ? '换过这道题' : '曾提交反馈'}
          {item.createdAt && <> · <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })}</time></>}
        </p></div><button className={styles.button} type="button" disabled={pending}
          onClick={() => void update(item.id)}>撤销</button>
      </div>)}</details>}
    {error && <p role="alert">{error}</p>}
  </>;
}
