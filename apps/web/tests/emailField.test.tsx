// The person sheet's Email row: edited in place like Phone, plain text (never a link), empty saves null, and a
// refusal from the server shows inline.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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

let patches: any[];
let email: string | null;
let failure: { status: number; code: string; message: string; current?: unknown } | null;

const personBody = () => ({
  version: 2,
  claims: [],
  activities: [],
  tasks: [],
  opportunities: [],
  attributes: [],
  tags: [],
  createdAt: '2026-10-01T10:00:00',
  updatedAt: '2026-11-01T10:00:00',
  id: 'person-1',
  lifecycle: 'lead',
  firstName: 'Ada',
  lastName: 'Quinn',
  email,
  title: null,
  organizationId: null,
  organizationName: null,
  organization: null,
  location: 'Berlin',
  nextActionAt: null,
  phone: null,
  website: null,
});

beforeEach(() => {
  patches = [];
  email = 'ada@example.com';
  failure = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if ((init?.method ?? 'GET') === 'PATCH') {
        const body = JSON.parse(String(init!.body));
        patches.push(body);
        if (failure) {
          return json(failure.status, { error: { code: failure.code, message: failure.message, current: failure.current } });
        }
        email = body.fields.email ?? null;
        return json(200, personBody());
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

function renderSheet() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Router>
        <PersonSheet id="person-1" onClose={() => {}} onOpenOrganization={() => {}} />
      </Router>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const emailRow = (): HTMLElement => {
  const term = screen.getAllByText('Email').find((element) => element.tagName === 'DT');
  return term!.parentElement as HTMLElement;
};

describe('person sheet email row', () => {
  it('shows the address as plain text with an edit pencil and no link', async () => {
    renderSheet();
    await screen.findByText('Berlin');
    const text = within(emailRow()).getByText('ada@example.com');
    expect(text.tagName).toBe('SPAN');
    expect(emailRow().querySelector('a')).toBeNull();
    expect(within(emailRow()).getByRole('button', { name: 'Edit email' })).toBeInTheDocument();
  });

  it('shows a muted Not set when there is no address', async () => {
    email = null;
    renderSheet();
    await screen.findByText('Berlin');
    expect(within(emailRow()).getByText('Not set')).toHaveClass('muted');
  });

  it('opens an input prefilled with the address and saves a new one with the version', async () => {
    const user = renderSheet();
    await screen.findByText('Berlin');
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    const input = screen.getByRole('textbox', { name: 'Email' });
    expect(input).toHaveValue('ada@example.com');
    await user.clear(input);
    await user.type(input, 'ada@acme.example{Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ expectedVersion: 2, fields: { email: 'ada@acme.example' } });
  });

  it('saves null when the input is cleared', async () => {
    const user = renderSheet();
    await screen.findByText('Berlin');
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    await user.clear(screen.getByRole('textbox', { name: 'Email' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ expectedVersion: 2, fields: { email: null } });
  });

  it('shows the server message inline when the address is refused', async () => {
    failure = { status: 400, code: 'validation_failed', message: 'Enter a valid email address.' };
    const user = renderSheet();
    await screen.findByText('Berlin');
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'x{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a valid email address.');
  });

  it("shows the server's sentence when another person holds the address", async () => {
    failure = { status: 409, code: 'conflict', message: 'A person with this email address already exists.' };
    const user = renderSheet();
    await screen.findByText('Berlin');
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    await user.type(screen.getByRole('textbox', { name: 'Email' }), '2{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('A person with this email address already exists.');
  });

  it('shows the conflict wording when the record changed under the edit', async () => {
    failure = { status: 409, code: 'version_conflict', message: 'Version conflict.', current: { version: 5, email: 'new@example.com' } };
    const user = renderSheet();
    await screen.findByText('Berlin');
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    await user.type(screen.getByRole('textbox', { name: 'Email' }), '2{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Email changed since you opened this record.');
    expect(alert).toHaveTextContent('It is now "new@example.com".');
  });
});
