'use client';

import { useEffect, useState } from 'react';
import { authFetch } from '../../utils/auth';
import { proactiveQuestionEndpoint, readProactiveQuestionPreferences } from '../../services/proactiveQuestions';
import styles from './Workspace.module.scss';

interface Preference {
  automaticEnabled: boolean;
  feedback: { id: string; action: string; topicKey: string }[];
}

const endpoint = proactiveQuestionEndpoint + '/preferences';

export default function ProactiveQuestionSettings() {
  const [preference, setPreference] = useState<Preference | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void readProactiveQuestionPreferences(controller.signal).then(async response => {
      if (!response.ok) return;
      const { data } = await response.json();
      if (!controller.signal.aborted && typeof data?.automaticEnabled === 'boolean' && Array.isArray(data.feedback)) {
        setPreference(data);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, []);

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

  if (!preference) return null;
  return <>
    <div className={styles.settingRow}>
      <div><strong>在 AI 对话中显示为我准备的问题</strong><p>根据你的笔记和此前回答，在后台准备值得聊的问题。</p></div>
      <button type="button" role="switch" aria-label="在 AI 对话中显示为我准备的问题"
        aria-checked={preference.automaticEnabled} disabled={pending} className={styles.switch}
        onClick={() => void update(!preference.automaticEnabled)}><span /></button>
    </div>
    {!!preference.feedback.length && <details><summary>已隐藏的主题</summary>
      {preference.feedback.map(item => <div key={item.id} className={styles.settingRow}>
        <span>{item.topicKey}</span><button className={styles.button} type="button" disabled={pending}
          onClick={() => void update(item.id)}>撤销</button>
      </div>)}</details>}
    {error && <p role="alert">{error}</p>}
  </>;
}
