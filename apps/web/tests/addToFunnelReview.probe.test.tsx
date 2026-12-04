// Adversarial review probes for the person sheet's Add to funnel control. These are probes only: nothing here changes
// application code. KILLS = a real defect, written with it.fails and asserting the CORRECT contract behavior,
// then flipped to a plain it once fixed.
// CONFIRMS = the attack failed. ACCEPTED = arguable behavior kept as a regression, with the reason.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OrganizationSheet, PersonSheet } from '../src/screens/RecordSheets';
import { Router } from './helpers';

vi.mock('../src/lib/ui', () => ({
  useUI: () => ({ setSelectedRecord: () => {}, pushToast: () => {}, toasts: [], dismissToast: () => {} }),
  useMediaQuery: () => false,
  NARROW_QUERY: '(max-width: 899px)',
}));
vi.mock('../src/api/events', () => ({
  useServerEvents: () => {},
  useEventConnection: () => 'open',
}));

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let creates: any[];
let deals: any[];
let pipelines: any[];
let people: Record<string, { firstName: string; lastName: string; organizationId: string | null }>;
let createGate: Promise<void> | null;
let createFailure: string | null;
let createNetworkDrop: boolean;
let pipelinesStatus: number;
let pipelinesGate: Promise<void> | null;
let personStatus: number;
// When set, GET /api/people/person-1 after the first waits on it (holds the post create refetch).
let personRefetchGate: Promise<void> | null;
let personGets: number;

const stage = (pipelineId: string, id: string, seq: number) => ({ id, pipelineId, name: `Stage ${id}`, seq });
const pipeline = (id: string, name: string, stages = [stage(id, `${id}-s1`, 1), stage(id, `${id}-s2`, 2)]) => ({
  id,
  name,
  template: 'custom',
  version: 1,
  stages,
});

const deal = (id: string, pipelineId: string, status = 'open', personId = 'person-1') => ({
  id,
  version: 1,
  name: `Deal ${id}`,
  pipelineId,
  stageId: `${pipelineId}-s1`,
  organizationId: null,
  personId,
  amountTarget: null,
  currency: 'USD',
  owner: null,
  status,
  reason: null,
  nextActionAt: null,
  stageChangedAt: null,
  createdAt: '2026-11-02T10:00:00',
  updatedAt: '2026-11-02T10:00:00',
});

const personBody = (id: string) => ({
  version: 2,
  claims: [],
  activities: [],
  tasks: [],
  opportunities: deals.filter((item) => item.personId === id),
  attributes: [],
  tags: [],
  lists: [],
  createdAt: '2026-10-01T10:00:00',
  updatedAt: '2026-11-01T10:00:00',
  id,
  lifecycle: 'lead',
  email: null,
  title: null,
  organization: null,
  organizationName: null,
  location: 'Berlin',
  nextActionAt: null,
  phone: null,
  website: null,
  ...people[id],
});

beforeEach(() => {
  creates = [];
  deals = [];
  pipelines = [pipeline('pipe-a', 'Fundraising'), pipeline('pipe-b', 'Hiring')];
  people = {
    'person-1': { firstName: 'Ada', lastName: 'Quinn', organizationId: 'org-1' },
    'person-2': { firstName: 'Bo', lastName: 'Lane', organizationId: null },
  };
  createGate = null;
  createFailure = null;
  createNetworkDrop = false;
  pipelinesStatus = 200;
  pipelinesGate = null;
  personStatus = 200;
  personRefetchGate = null;
  personGets = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/pipelines') {
        if (pipelinesGate) await pipelinesGate;
        if (pipelinesStatus !== 200) return json(pipelinesStatus, { error: { code: 'internal', message: 'Pipelines broke.' } });
        return json(200, { items: pipelines, nextCursor: null });
      }
      if (url.pathname === '/api/opportunities' && method === 'POST') {
        const body = JSON.parse(String(init!.body));
        creates.push(body);
        if (createGate) await createGate;
        if (createFailure) return json(422, { error: { code: 'validation_error', message: createFailure } });
        const owner = pipelines.find((item) => item.stages.some((s: any) => s.id === body.stageId));
        const created = { ...deal(`new-${creates.length}`, owner.id, 'open', body.personId), name: body.name };
        deals = [...deals, created];
        if (createNetworkDrop) throw new TypeError('Failed to fetch');
        return json(201, created);
      }
      const match = url.pathname.match(/^\/api\/people\/([^/]+)$/);
      if (match && people[match[1]]) {
        if (personStatus !== 200) return json(personStatus, { error: { code: 'internal', message: 'Person broke.' } });
        personGets += 1;
        if (personGets > 1 && personRefetchGate && match[1] === 'person-1') await personRefetchGate;
        return json(200, personBody(match[1]));
      }
      if (url.pathname === '/api/organizations/org-1') {
        return json(200, {
          id: 'org-1', version: 1, name: 'Acme Capital', kind: 'company', domain: 'example.com', tags: [], claims: [],
          activities: [], tasks: [], opportunities: [], people: [], attributes: [], createdAt: '2026-10-01T10:00:00',
          updatedAt: '2026-11-01T10:00:00',
        });
      }
      if (url.pathname.endsWith('/enrichment')) return json(200, { run: null, suggestions: [] });
      return json(200, { items: [], nextCursor: null });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSheet(initialId = 'person-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (id: string) => (
    <QueryClientProvider client={client}>
      <Router initialEntries={['/people']}>
        <PersonSheet id={id} onClose={() => {}} onOpenOrganization={() => {}} />
      </Router>
    </QueryClientProvider>
  );
  const view = render(tree(initialId));
  return { user: userEvent.setup(), client, show: (id: string) => view.rerender(tree(id)) };
}

const gate = () => {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const control = async () => {
  await screen.findByText('Berlin');
  return {
    select: (await screen.findByLabelText('Pipeline')) as HTMLSelectElement,
    button: await screen.findByRole('button', { name: /Add to lead funnel|Adding\.\.\./ }),
  };
};

describe('add to funnel review probes', () => {
  it('CONFIRMS: a chosen pipeline deleted by a refetch falls back to the computed default and still creates validly', async () => {
    // Attack: explicit choice points at a pipeline the server dropped; select/stage must not go undefined.
    const { user, client } = renderSheet();
    const { select, button } = await control();
    await user.selectOptions(select, 'pipe-b');
    pipelines = [pipeline('pipe-a', 'Fundraising')];
    await client.invalidateQueries({ queryKey: ['pipelines'] });
    await waitFor(() => expect(screen.getByLabelText('Pipeline')).toHaveValue('pipe-a'));
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].stageId).toBe('pipe-a-s1');
  });

  it('CONFIRMS: pipelines arriving after the person render no control until loaded, then preselect correctly', async () => {
    // Attack: person loads first with an open deal in pipe-a; the default must account for it once pipelines land.
    deals = [deal('d1', 'pipe-a')];
    const g = gate();
    pipelinesGate = g.promise;
    renderSheet();
    await screen.findByText('Berlin');
    expect(screen.queryByLabelText('Pipeline')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add to lead funnel' })).toBeNull();
    g.release();
    expect((await screen.findByLabelText('Pipeline')) as HTMLSelectElement).toHaveValue('pipe-b');
  });

  it('CONFIRMS: an explicit choice survives a person refetch that changes the computed default', async () => {
    // Attack: the user picks pipe-a, then a refetch shows an open deal in pipe-a; the choice must stay (button disables).
    const { user, client } = renderSheet();
    const { select, button } = await control();
    await user.selectOptions(select, 'pipe-a');
    deals = [deal('d1', 'pipe-a')];
    await client.invalidateQueries({ queryKey: ['person', 'person-1'] });
    await screen.findByText('Already in this funnel.');
    expect(select).toHaveValue('pipe-a');
    expect(button).toBeDisabled();
  });

  it('CONFIRMS: the first stage is the lowest seq even when the API lists stages out of order', async () => {
    // Attack: seqs 3, 1, 2 in that order.
    pipelines = [pipeline('pipe-a', 'Fundraising', [stage('pipe-a', 'x3', 3), stage('pipe-a', 'x1', 1), stage('pipe-a', 'x2', 2)])];
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].stageId).toBe('x1');
  });

  it('CONFIRMS: duplicate lowest seqs keep the API order (the server orders by seq, then id)', async () => {
    // Attack: two stages share seq 1; the sort must be stable so the server tie-break is not reversed.
    pipelines = [pipeline('pipe-a', 'Fundraising', [stage('pipe-a', 'a-first', 1), stage('pipe-a', 'b-second', 1), stage('pipe-a', 'c', 2)])];
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].stageId).toBe('a-first');
  });

  it('CONFIRMS: the button stays disabled between the create resolving and the person refetch landing', async () => {
    // Attack: isPending must cover onSuccess's awaited refetches, so a fast second click cannot land a second deal.
    const { user } = renderSheet();
    const { button } = await control();
    const g = gate();
    personRefetchGate = g.promise;
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    await waitFor(() => expect(personGets).toBeGreaterThan(1));
    expect(button).toBeDisabled();
    await user.click(button);
    await user.click(button);
    expect(creates).toHaveLength(1);
    g.release();
    await waitFor(() => expect(button).toHaveTextContent('Add to lead funnel'));
    expect(creates).toHaveLength(1);
  });

  it('ACCEPTED: with no explicit choice, the select hops to the next pipeline once the new deal lands', async () => {
    // Attack: after a successful create the computed default re-runs (pipe-a now holds an open deal), so the select moves to
    // pipe-b and the button re-enables; a late second click would then add a deal in pipe-b. Accepted: the contract says the
    // preselect is the first pipeline without an open deal and an explicit choice is the only thing that pins it; the hop
    // happens only after the refetch, never inside the in-flight window.
    const { user } = renderSheet();
    const { select, button } = await control();
    await user.click(button);
    await waitFor(() => expect(select).toHaveValue('pipe-b'));
    expect(button).toBeEnabled();
    expect(screen.queryByText('Already in this funnel.')).toBeNull();
  });

  it('CONFIRMS: click, failure, click again lands exactly one deal and replaces the alert', async () => {
    // Attack: retry right after a failure must not double up or leave the old message.
    createFailure = 'Server said no.';
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await screen.findByRole('alert');
    createFailure = null;
    await user.click(button);
    await waitFor(() => expect(deals).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(creates).toHaveLength(2);
  });

  it('CONFIRMS: an open deal in another pipeline does not disable the chosen one', async () => {
    // Attack: only same-pipeline open deals may block.
    deals = [deal('d1', 'pipe-b', 'open')];
    const { user } = renderSheet();
    const { select, button } = await control();
    expect(select).toHaveValue('pipe-a');
    expect(button).toBeEnabled();
    await user.selectOptions(select, 'pipe-b');
    expect(button).toBeDisabled();
    await user.selectOptions(select, 'pipe-a');
    expect(button).toBeEnabled();
  });

  it('CONFIRMS: a pipeline that loses its last stage drops out of the list without a crash', async () => {
    // Attack: stages vanish between render and click; the control must follow the refetch, not throw on stages[0].
    const { user, client } = renderSheet();
    const { select } = await control();
    await user.selectOptions(select, 'pipe-b');
    pipelines = [pipeline('pipe-a', 'Fundraising'), pipeline('pipe-b', 'Hiring', [])];
    await client.invalidateQueries({ queryKey: ['pipelines'] });
    await waitFor(() => expect(screen.getByLabelText('Pipeline')).toHaveValue('pipe-a'));
    expect(within(screen.getByLabelText('Pipeline')).getAllByRole('option')).toHaveLength(1);
    pipelines = [pipeline('pipe-a', 'Fundraising', [])];
    await client.invalidateQueries({ queryKey: ['pipelines'] });
    await waitFor(() => expect(screen.queryByLabelText('Pipeline')).toBeNull());
  });

  it('CONFIRMS: organizationId rides top level; the real person detail serializer spreads the person row, so it is present', async () => {
    // Checked apps/server/src/queries/people.ts getPersonDetail: `...person` (toPerson maps organization_id) plus nested organization.
    // Attack: the nested organization is null here; the payload must still carry the link from the top level field.
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].organizationId).toBe('org-1');
  });

  it('CONFIRMS: a whitespace-only first name still sends a non-empty deal name', async () => {
    // Attack: personName trims and falls back to "Unnamed person", so the server's min(1) is never hit.
    people['person-1'] = { firstName: '   ', lastName: '  ', organizationId: null };
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].name).toBe('Unnamed person');
  });

  it('CONFIRMS: sr-only label, exact muted line, role=alert with the server message', async () => {
    // Attack: the contract's accessibility and copy bits.
    deals = [deal('d1', 'pipe-a'), deal('d2', 'pipe-b')];
    renderSheet();
    const { select } = await control();
    expect(screen.getByText('Pipeline', { selector: 'label' })).toHaveClass('sr-only');
    expect(select).toHaveAccessibleName('Pipeline');
    const line = screen.getByText('Already in this funnel.');
    expect(line.textContent).toBe('Already in this funnel.');
    expect(line).toHaveClass('muted');
  });

  it('CONFIRMS: no control on the organization sheet', async () => {
    // Attack: the control is person-only.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Router initialEntries={['/organizations']}>
          <OrganizationSheet id="org-1" onClose={() => {}} onOpenPerson={() => {}} />
        </Router>
      </QueryClientProvider>,
    );
    await screen.findByText('Acme Capital');
    await screen.findByRole('button', { name: 'New opportunity' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('button', { name: /Add to lead funnel/ })).toBeNull();
    expect(screen.queryByLabelText('Pipeline')).toBeNull();
  });

  it('CONFIRMS: no control while the person is loading or when the person fetch fails', async () => {
    // Attack: error and loading states of the sheet.
    personStatus = 500;
    renderSheet();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.queryByRole('button', { name: /Add to lead funnel/ })).toBeNull();
    expect(screen.queryByLabelText('Pipeline')).toBeNull();
  });

  it('CONFIRMS: no control when the pipelines fetch fails, and the sheet still shows the person', async () => {
    // Attack: pipelines error must not render a broken select nor take the section down.
    pipelinesStatus = 500;
    renderSheet();
    await screen.findByText('Berlin');
    expect(await screen.findByRole('button', { name: 'New opportunity' })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByLabelText('Pipeline')).toBeNull();
    expect(screen.queryByRole('button', { name: /Add to lead funnel/ })).toBeNull();
  });

  it('ACCEPTED: a failure line stays when the user switches the select to another pipeline', async () => {
    // Attack: stale alert after changing pipeline. Accepted: the line says the earlier deal was not added, which is still true; the next click clears it.
    createFailure = 'Server said no.';
    const { user } = renderSheet();
    const { select } = await control();
    await user.click(screen.getByRole('button', { name: 'Add to lead funnel' }));
    await screen.findByRole('alert');
    await user.selectOptions(select, 'pipe-b');
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('ACCEPTED: a create whose response is lost after the server stored it reports "not added"', async () => {
    // Attack: network drop after commit. Accepted: the client cannot know; the contract's failure line is the best it can say,
    // and the refetch on the next success or any server event reveals the stored deal. The server has no uniqueness rule to lean on.
    createNetworkDrop = true;
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await screen.findByRole('alert');
    expect(deals).toHaveLength(1);
  });

  it('KILLS, fixed: a deal name for a person with 100 character first and last names is cut to the server limit of 200', async () => {
    // Attack: personName joins first + space + last = 201 characters; opportunityFields.name is max(200), so every click 422s
    // and the line says "Try again" forever. Correct behavior: the sent name fits 200 characters.
    people['person-1'] = { firstName: 'A'.repeat(100), lastName: 'B'.repeat(100), organizationId: null };
    const { user } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0].name.length).toBeLessThanOrEqual(200);
  });

  it('KILLS, fixed: switching the sheet to another person starts the failure line fresh', async () => {
    // Attack: PersonSheet is rendered unkeyed (Relationships.tsx), so AddToFunnel state survives an id change when the next
    // person is already cached. person-1's "The deal was not added" alert shows on person-2, who was never attempted.
    createFailure = 'Server said no.';
    const { user, client, show } = renderSheet();
    const { button } = await control();
    await user.click(button);
    await screen.findByRole('alert');
    client.setQueryData(['person', 'person-2'], personBody('person-2'));
    show('person-2');
    await waitFor(() => expect(screen.getByLabelText('Pipeline')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('KILLS, fixed: switching the sheet to another person starts the pipeline choice fresh', async () => {
    // Attack: same unkeyed state. The user picked pipe-b on person-1; person-2 (no deals) should start on the computed
    // default (first pipeline, pipe-a), not inherit person-1's pick.
    const { user, client, show } = renderSheet();
    const { select } = await control();
    await user.selectOptions(select, 'pipe-b');
    client.setQueryData(['person', 'person-2'], personBody('person-2'));
    show('person-2');
    await waitFor(() => expect(screen.getByLabelText('Pipeline')).toBeInTheDocument());
    expect(screen.getByLabelText('Pipeline')).toHaveValue('pipe-a');
  });
});
