'use client';

import { toast } from 'sonner';
import styles from '../admin.module.scss';

export default function TaskIdCell({ id }: { id: string }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      toast.success('任务 ID 已复制');
    } catch {
      toast.error('复制失败，请手动复制任务 ID');
    }
  }

  return <td className={styles.taskIdCell}>
    <button type="button" className={styles.taskIdCopy} aria-label={`复制任务 ID ${id}`} onClick={() => void copy()}><code>{id}</code></button>
  </td>;
}
