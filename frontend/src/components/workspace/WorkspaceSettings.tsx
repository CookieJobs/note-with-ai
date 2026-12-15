/*
Input: 工作区外观偏好与关闭动作
Output: 全屏设置与导入入口，不卸载业务内容
Pos: frontend/src/components/workspace
Note: 修改时同步本目录 README。
*/
'use client';

import { useEffect, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { Moon, Sun, Monitor, ArrowLeft, Palette, UserRound, Sparkles, FileUp } from 'lucide-react';
import type { WorkspacePreferences } from './useWorkspacePreferences';
import { useWorkspace, type WorkspaceSettingsTab } from './WorkspaceContext';
import ProactiveQuestionSettings from './ProactiveQuestionSettings';
import ScheduledDiscoverySettings from '../../app/inspiration/components/ScheduledDiscoverySettings';
import { resolveAvatarDisplay } from '../../app/profile/avatarPresets';
import styles from './Workspace.module.scss';

type Props = { open: boolean; fromProfile: boolean; tab: WorkspaceSettingsTab; setTab: (tab: WorkspaceSettingsTab) => void; onClose: () => void; returnFocus: RefObject<HTMLElement | null>; preferences: WorkspacePreferences; setPreferences: Dispatch<SetStateAction<WorkspacePreferences>>; storageError: boolean };
export default function WorkspaceSettings({ open, fromProfile, tab, setTab, onClose, returnFocus, preferences, setPreferences, storageError }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const content = useRef<HTMLElement>(null);
  const workspace = useWorkspace();
  const user = workspace?.user;
  const avatar = resolveAvatarDisplay(user?.avatar, user?.username || '');
  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [open, tab]);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) { dialog.close(); returnFocus.current?.focus(); }
  }, [open, returnFocus]);
  const tabs = [
    { id: 'appearance', label: '外观', Icon: Palette },
    { id: 'inspiration', label: 'AI 偏好', Icon: Sparkles },
    { id: 'account', label: '账户', Icon: UserRound },
  ] as const;
  const title = tabs.find(item => item.id === tab)?.label;
  return <dialog ref={ref} aria-label="设置" className={styles.settings}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    {open && <div className={styles.settingsLayout}>
      <header className={styles.settingsHeader}>
        <button type="button" onClick={onClose}>
          <ArrowLeft size={17} aria-hidden="true" />{fromProfile ? '返回个人页面' : '返回工作区'}
        </button>
        <h1>设置</h1>
      </header>
      <nav className={styles.settingsTabs} aria-label="设置分类">
        {tabs.map(({ id, label, Icon }) => <button type="button" key={id} aria-current={tab === id ? 'page' : undefined}
          onClick={() => setTab(id)}><Icon size={17} />{label}</button>)}
        {workspace?.user?.id && <button className={styles.importAction} type="button" aria-haspopup="dialog"
          onClick={workspace.openNoteImport}><FileUp size={17} aria-hidden="true" />导入笔记</button>}
      </nav>
      <section ref={content} className={styles.settingsContent} aria-label={title}>
        <h2>{title}</h2>
        {tab === 'appearance' && <>
          <p className={styles.muted}>调整笔记和对话的阅读体验。</p>
          <div className={styles.themes} role="radiogroup" aria-label="主题">{([{ value: 'light', label: '浅色', Icon: Sun }, { value: 'dark', label: '深色', Icon: Moon }, { value: 'system', label: '跟随系统', Icon: Monitor }] as const).map(({ value, label, Icon }) => <button type="button" key={value} role="radio" aria-checked={preferences.theme === value} onClick={() => setPreferences(previous => ({ ...previous, theme: value }))}><span data-preview={value} className={styles.themePreview}><i /><i /></span><span><Icon size={16} />{label}</span></button>)}</div>
          <div className={styles.settingRow}><div><strong>正文字号</strong><p>用于笔记正文与对话回答。</p></div><div className={styles.segments} role="group" aria-label="正文字号">{([{ value: 'small', label: '小' }, { value: 'standard', label: '标准' }, { value: 'large', label: '大' }] as const).map(({ value, label }) => <button type="button" key={value} aria-pressed={preferences.readingSize === value} onClick={() => setPreferences(previous => ({ ...previous, readingSize: value }))}>{label}</button>)}</div></div>
          <div className={styles.settingRow}><div><strong>减少动态效果</strong><p>保留状态变化，减少过渡动画。</p></div><button type="button" role="switch" aria-label="减少动态效果" aria-checked={preferences.reduceMotion} className={styles.switch} onClick={() => setPreferences(previous => ({ ...previous, reduceMotion: !previous.reduceMotion }))}><span /></button></div>
          <p className={styles.preferenceNote}>外观偏好保存在当前浏览器，仅用于 NoteWithAI 工作区。</p>
          {storageError && <p role="status" className={styles.error}>当前浏览器无法保存偏好，本次选择仍然有效。</p>}
        </>}
        {tab === 'inspiration' && <>
          {workspace?.inspirationSettings && <ScheduledDiscoverySettings controller={workspace.inspirationSettings} />}
          <ProactiveQuestionSettings key={user?.id} />
        </>}
        {tab === 'account' && <>
          <div className={styles.settingRow}>
            <div className={styles.settingsIdentity}>
              <span className={styles.avatar} aria-hidden="true">
                {avatar.src && avatar.src !== failedAvatar
                  ? <img src={avatar.src} alt="" onError={() => setFailedAvatar(avatar.src)} />
                  : avatar.initials}
              </span>
              <strong>{user?.username || '我的账户'}</strong>
            </div>
            <button className={styles.button} type="button" onClick={() => workspace?.openAccountDialog?.('profile')}>编辑资料</button>
          </div>
          <div className={styles.settingRow}>
            <div><strong>登录邮箱</strong><p>{user?.email}</p></div>
            <span className={styles.readOnly}>只读</span>
          </div>
          <div className={styles.settingRow}>
            <div><strong>密码</strong><p>修改密码后需要重新登录。</p></div>
            <button className={styles.button} type="button" onClick={() => workspace?.openAccountDialog?.('password')}>修改密码</button>
          </div>
        </>}
      </section>
    </div>}
  </dialog>;
}
