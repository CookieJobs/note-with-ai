import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReadonlyURLSearchParams, usePathname, useSearchParams } from 'next/navigation';
import AiLayout from './layout';

vi.mock('next/navigation', async importOriginal => ({
  ...await importOriginal<typeof import('next/navigation')>(), usePathname: vi.fn(), useSearchParams: vi.fn(),
}));
afterEach(cleanup);

it('shows one stable set of destinations, a single current tab and the page title', () => {
  const route = vi.mocked(usePathname);
  const params = vi.mocked(useSearchParams);
  params.mockReturnValue(new ReadonlyURLSearchParams());
  route.mockReturnValue('/admin/ai/agents');
  const view = render(<AiLayout><p>页面内容</p></AiLayout>);
  const nav = screen.getByRole('navigation', { name: 'AI 子导航' });
  const links = within(nav).getAllByRole('link');
  expect(links.map(link => link.textContent)).toEqual(['笔记发现', '主动提问', '试用名单', '用量与异常']);

  const destinations = ['/admin/ai/agents', '/admin/ai/agents/proactive-question', '/admin/ai/trials', '/admin/ai'];
  destinations.forEach((path, index) => {
    route.mockReturnValue(path);
    view.rerender(<AiLayout><p>页面内容</p></AiLayout>);
    expect(screen.getByRole('navigation', { name: 'AI 子导航' })).toBe(nav);
    expect(within(nav).getAllByRole('link', { current: 'page' })).toEqual([links[index]]);
    expect(links[index]).toHaveAttribute('href', path);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(links[index].textContent!);
  });

  const owner = '111111111111111111111111';
  route.mockReturnValue(destinations[1]);
  params.mockReturnValue(new ReadonlyURLSearchParams({ owner }));
  view.rerender(<AiLayout><p>账号诊断</p></AiLayout>);
  expect(links[0]).toHaveAttribute('href', destinations[0] + '?owner=' + owner + '#agent-operations');
  expect(links[2]).toHaveAttribute('href', destinations[2]);
});
