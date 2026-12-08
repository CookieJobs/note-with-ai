import { useEffect, useState } from 'react';

import styles from '../admin.module.scss';
import ai from './ai.module.scss';
import ReasonDialog from '../components/ReasonDialog';
import { adminFetch } from '../lib/adminApi';
import type { NoteDiscoveryEnvironment } from '../lib/contracts';

const endpoint = '/api/admin/ai/note-discovery-billing';
const groups = [
  { title: '模型单价', unit: '元／百万 Token', fields: [
    { key: 'inputPrice', label: '生成模型输入单价' },
    { key: 'outputPrice', label: '生成模型输出单价' },
    { key: 'embeddingPrice', label: '向量模型单价' },
  ] },
  { title: '预算上限', unit: '元', fields: [
    { key: 'userDaily', label: '每用户每日上限' },
    { key: 'globalDaily', label: '全局每日上限' },
    { key: 'reservation', label: '单次预留上限' },
  ] },
] as const;
type BillingValues = Record<typeof groups[number]['fields'][number]['key'], string>;
type BillingForm = {
  model: string;
  embeddingProvider: string;
  embeddingModel: string;
  enabled: boolean;
  usageLimitsEnabled?: boolean;
  values: BillingValues;
};

export default function NoteDiscoveryBillingForm({ onSaved }: {
  onSaved: (environment: NoteDiscoveryEnvironment) => void;
}) {
  const [billing, setBilling] = useState<BillingForm | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void adminFetch<BillingForm>(endpoint, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setBilling(result); })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '读取计费配置失败');
      });
    return () => controller.abort();
  }, []);

  if (error) return <p role="alert" className={styles.error}>{error}</p>;
  if (!billing) return <p role="status">正在读取计费与预算…</p>;
  const visibleGroups = billing.usageLimitsEnabled === false ? groups.slice(0, 1) : groups;
  const saveLabel = billing.usageLimitsEnabled === false ? '保存模型单价' : '保存计费与预算';
  return (
    <form className={ai.billingForm} onSubmit={(event) => { event.preventDefault(); setConfirm(true); }}>
      <dl className={ai.billingModels}>
        <div><dt>生成模型</dt><dd>{billing.model}</dd></div>
        <div><dt>向量模型</dt><dd>{billing.embeddingProvider} / {billing.embeddingModel}</dd></div>
      </dl>
      {billing.enabled && <p className={ai.inlineNotice}>关闭环境总开关后可以修改计费与预算。</p>}
      {visibleGroups.map(({ title, unit, fields }) => <fieldset key={title} className={ai.billingGroup}>
        <legend>{title}</legend>
        <div className={ai.billingFields}>
          {fields.map(({ key, label }) => (
            <label key={key} className={styles.field}>
              {label}（{unit}）
              <input
                required
                inputMode="decimal"
                disabled={billing.enabled}
                value={billing.values[key]}
                onChange={(event) => {
                  const value = event.target.value;
                  setBilling((current) => current && { ...current, values: { ...current.values, [key]: value } });
                }}
              />
            </label>
          ))}
        </div>
      </fieldset>)}
      {!billing.enabled && <div><button className={styles.primaryButton} type="submit">{saveLabel}</button></div>}
      {confirm && (
        <ReasonDialog
          title={billing.usageLimitsEnabled === false ? '保存笔记发现模型单价' : '保存笔记发现计费与预算'}
          onClose={() => setConfirm(false)}
          onSubmit={async (reason) => {
            const status = await adminFetch<NoteDiscoveryEnvironment>(endpoint, {
              method: 'POST',
              body: JSON.stringify({
                ...billing.values, model: billing.model, embeddingProvider: billing.embeddingProvider,
                embeddingModel: billing.embeddingModel, reason,
              }),
            });
            onSaved(status);
          }}
        />
      )}
    </form>
  );
}
