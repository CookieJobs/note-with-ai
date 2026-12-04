import AgentTrialTable from '../agents/AgentTrialTable';
import ai from '../ai.module.scss';

export default async function AgentTrialsPage({ searchParams }: {
  searchParams: Promise<{ q?: string | string[]; granted?: string | string[]; page?: string | string[] }>;
}) {
  const params = await searchParams;
  const query = typeof params.q === 'string' ? params.q.trim().slice(0, 120) : '';
  const granted = params.granted === 'note_discovery' || params.granted === 'proactive_question' ? params.granted : '';
  const requestedPage = typeof params.page === 'string' ? Number(params.page) : 1;
  const page = Number.isInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 500 ? requestedPage : 1;

  return <div className={ai.workspace}>
    <AgentTrialTable key={query} query={query} granted={granted} page={page} />
  </div>;
}
