import AgentOverview from './AgentOverview';
import type { Agent } from './data';

export type AgentPageProps = { searchParams: Promise<{ owner?: string | string[] }> };

export default async function AgentPage({ agent, searchParams }: AgentPageProps & { agent: Agent }) {
  const { owner } = await searchParams;
  return <AgentOverview agent={agent} owner={typeof owner === 'string' && /^[a-f0-9]{24}$/i.test(owner) ? owner : null} />;
}
