'use client';

import { Suspense, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { agentPageHref } from './agents/data';
import styles from './ai.module.scss';

const sections = [
  { label: '笔记发现', href: agentPageHref('note_discovery'), agent: 'note_discovery' },
  { label: '主动提问', href: agentPageHref('proactive_question'), agent: 'proactive_question' },
  { label: '试用名单', href: '/admin/ai/trials', agent: null },
  { label: '用量与异常', href: '/admin/ai', agent: null },
] as const;

function AiNavigation({ pathname, owner }: { pathname: string; owner?: string | null }) {
  return <nav aria-label="AI 子导航" className={styles.routeNav}>
    {sections.map(({ label, href, agent }) => (
      <Link key={href} href={agent ? agentPageHref(agent, owner) : href} aria-current={pathname === href ? 'page' : undefined}>
        {label}
      </Link>
    ))}
  </nav>;
}

function AiNavigationWithAccount({ pathname }: { pathname: string }) {
  const search = useSearchParams();
  const owner = pathname.startsWith('/admin/ai/agents') ? search.get('owner') : null;
  return <AiNavigation pathname={pathname} owner={owner && /^[a-f0-9]{24}$/i.test(owner) ? owner : null} />;
}

export default function AiLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const title = sections.find(section => section.href === pathname)?.label ?? 'AI 管理';

  return <>
    <Suspense fallback={<AiNavigation pathname={pathname} />}>
      <AiNavigationWithAccount pathname={pathname} />
    </Suspense>
    <h1 className={styles.pageTitle}>{title}</h1>
    {children}
  </>;
}
