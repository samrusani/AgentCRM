// The person sheet's Add to funnel control: one line above the deal list that creates a deal in a chosen pipeline's
// first stage.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { PersonSheet } from '../src/screens/RecordSheets';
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
let organizationId: string | null;
let createGate: Promise<void> | null;
let createFailure: string | null;

const pipeline = (id: string, name: string, stageCount = 2) => ({
  id,
  name,
  template: 'custom',
  version: 1,
  // Listed out of order so the test proves the lowest seq wins.
  stages: Array.from({ length: stageCount }, (_, index) => ({
    id: `${id}-stage-${stageCount - index}`,
    pipelineId: id,
    name: `Stage ${stageCount - index}`,
    seq: stageCount - index,
  })),
});

const deal = (id: string, pipelineId: string, status = 'open', name = `Deal ${id}`) => ({
  id,
  version: 1,
  name,
  pipelineId,
  stageId: `${pipelineId}-stage-1`,
  organizationId: null,
  personId: 'person-1',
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

const personBody = () => ({
  version: 2,
  claims: [],
  activities: [],
  tasks: [],
  opportunities: deals,
  attributes: [],
  tags: [],
  createdAt: '2026-10-01T10:00:00',
  updatedAt: '2026-11-01T10:00:00',
  id: 'person-1',
  lifecycle: 'lead',
  firstName: 'Ada',
  lastName: 'Quinn',
  email: null,
  title: null,
  organizationId,
  organizationName: organizationId ? 'Acme Capital' : null,
  organization: null,
  location: 'Berlin',
  nextActionAt: null,
  phone: null,
  website: null,
});

beforeEach(() => {
  creates = [];
  deals = [];
  pipelines = [pipeline('pipe-a', 'Fundraising'), pipeline('pipe-b', 'Hiring'), pipeline('pipe-empty', 'Empty', 0)];
  organizationId = 'org-1';
  createGate = null;
  createFailure = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/pipelines') return json(200, { items: pipelines, nextCursor: null });
      if (url.pathname === '/api/opportunities' && method === 'POST') {
        const body = JSON.parse(String(init!.body));
        creates.push(body);
        if (createGate) await createGate;
        if (createFailure) return json(422, { error: { code: 'validation_error', message: createFailure } });
        const stagePipeline = pipelines.find((item) => item.stages.some((stage: any) => stage.id === body.stageId));
        const created = { ...deal(`new-${creates.length}`, stagePipeline.id, 'open', body.name), ...body };
        deals = [...deals, created];
        return json(201, created);
      }
      if (url.pathname === '/api/people/person-1') return json(200, personBody());
      if (url.pathname.endsWith('/enrichment')) return json(200, { run: null, suggestions: [] });
      return json(200, { items: [], nextCursor: null });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}

function renderSheet() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Router initialEntries={['/people']}>
        <Where />
        <PersonSheet id="person-1" onClose={() => {}} onOpenOrganization={() => {}} />
      </Router>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const control = async () => {
  await screen.findByText('Berlin');
  return {
    select: (await screen.findByLabelText('Pipeline')) as HTMLSelectElement,
    button: await screen.findByRole('button', { name: /Add to lead funnel|Adding\.\.\./ }),
  };
};

describe('person sheet add to funnel', () => {
  it('lists every pipeline that has a stage and skips pipelines without one', async () => {
    renderSheet();
    const { select, button } = await control();
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['Fundraising', 'Hiring']);
    expect(button).toHaveClass('btn');
    expect(button).not.toHaveClass('btn--primary');
    expect(button).not.toHaveClass('btn--quiet');
  });

  it('preselects the first pipeline without an open deal', async () => {
    deals = [deal('d1', 'pipe-a')];
    renderSheet();
    const { select } = await control();
    expect(select.value).toBe('pipe-b');
  });

  it('falls back to the first pipeline when every one holds an open deal', async () => {
    deals = [deal('d1', 'pipe-a'), deal('d2', 'pipe-b')];
    renderSheet();
    const { select } = await control();
    expect(select.value).toBe('pipe-a');
  });

  it('creates in the first stage of the chosen pipeline, links the person and organization, and stays put', async () => {
    const user = renderSheet();
    const { select, button } = await control();
    await user.selectOptions(select, 'pipe-b');
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0]).toEqual({
      name: 'Ada Quinn',
      stageId: 'pipe-b-stage-1',
      personId: 'person-1',
      organizationId: 'org-1',
      currency: 'USD',
    });
    // The refetched person now holds the new open deal in that pipeline.
    await waitFor(() => expect(screen.getByText('Already in this funnel.')).toBeInTheDocument());
    expect(screen.getByTestId('where')).toHaveTextContent('/people');
    expect(screen.getByLabelText('Pipeline')).toHaveValue('pipe-b');
  });

  it('omits organizationId for a person without an organization', async () => {
    organizationId = null;
    const user = renderSheet();
    const { button } = await control();
    await user.click(button);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect('organizationId' in creates[0]).toBe(false);
    expect('amountTarget' in creates[0]).toBe(false);
  });

  it('disables the button with a muted line while the chosen pipeline holds an open deal', async () => {
    deals = [deal('d1', 'pipe-a'), deal('d2', 'pipe-b')];
    const user = renderSheet();
    const { select, button } = await control();
    expect(button).toBeDisabled();
    expect(screen.getByText('Already in this funnel.')).toHaveClass('muted');
    await user.selectOptions(select, 'pipe-b');
    expect(button).toBeDisabled();
    expect(creates).toHaveLength(0);
  });

  it('is not blocked by a passed, lost or nurture deal in the chosen pipeline', async () => {
    deals = [deal('d1', 'pipe-a', 'passed'), deal('d2', 'pipe-a', 'lost'), deal('d3', 'pipe-a', 'nurture')];
    renderSheet();
    const { select, button } = await control();
    expect(select.value).toBe('pipe-a');
    expect(button).toBeEnabled();
    expect(screen.queryByText('Already in this funnel.')).toBeNull();
  });

  it('disables both controls while the create is in flight and never fires a second create', async () => {
    let release: () => void = () => {};
    createGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const user = renderSheet();
    const { select, button } = await control();
    await user.click(button);
    await waitFor(() => expect(button).toHaveTextContent('Adding...'));
    expect(button).toBeDisabled();
    expect(select).toBeDisabled();
    await user.click(button);
    expect(creates).toHaveLength(1);
    release();
    await waitFor(() => expect(button).toHaveTextContent('Add to lead funnel'));
    expect(creates).toHaveLength(1);
  });

  it('shows the failure, adds no deal, and clears the message when a retry starts', async () => {
    createFailure = 'Name is too long.';
    const user = renderSheet();
    const { button } = await control();
    await user.click(button);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveClass('muted');
    expect(alert).toHaveTextContent('Name is too long. The deal was not added. Try again.');
    expect(deals).toHaveLength(0);

    let release: () => void = () => {};
    createGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    createFailure = null;
    await user.click(button);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    release();
    await waitFor(() => expect(deals).toHaveLength(1));
  });

  it('renders no control without pipelines that have stages, but keeps the section and New opportunity', async () => {
    pipelines = [pipeline('pipe-empty', 'Empty', 0)];
    renderSheet();
    await screen.findByText('Berlin');
    expect(await screen.findByRole('button', { name: 'New opportunity' })).toBeInTheDocument();
    expect(screen.getByText('Opportunities')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to lead funnel' })).toBeNull();
    expect(screen.queryByLabelText('Pipeline')).toBeNull();
  });

  it('renders no control when there are no pipelines at all', async () => {
    pipelines = [];
    renderSheet();
    await screen.findByText('Berlin');
    expect(await screen.findByRole('button', { name: 'New opportunity' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to lead funnel' })).toBeNull();
  });
});
