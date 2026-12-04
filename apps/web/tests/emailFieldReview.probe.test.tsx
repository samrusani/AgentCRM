// Adversarial review probes for the editable person Email row. These are probes only: nothing here changes
// application code. KILLS = a real defect, written with it.fails and asserting the CORRECT contract behavior.
// CONFIRMS = the attack failed. ACCEPTED = hostile input taken per contract.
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
let version: number;
let claims: unknown[];
// Returns a failure for the Nth (1 based) PATCH, or null to let it succeed.
let failFor: (n: number) => { status: number; code: string; message: string; current?: unknown } | null;

const personBody = () => ({
  version, claims, activities: [], tasks: [], opportunities: [], attributes: [], tags: [],
  createdAt: '2026-10-01T10:00:00', updatedAt: '2026-11-01T10:00:00',
  id: 'person-1', lifecycle: 'lead', firstName: 'Ada', lastName: 'Quinn', email,
  title: null, organizationId: null, organizationName: null, organization: null,
  location: 'Berlin', nextActionAt: null, phone: null, website: null,
});

beforeEach(() => {
  patches = [];
  email = 'ada@example.com';
  version = 2;
  claims = [];
  failFor = () => null;
  (window as any).__pwned = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if ((init?.method ?? 'GET') === 'PATCH') {
        const body = JSON.parse(String(init!.body));
        patches.push(body);
        const failure = failFor(patches.length);
        if (failure) return json(failure.status, { error: { code: failure.code, message: failure.message, current: failure.current } });
        email = body.fields.email ?? null;
        version += 1;
        return json(200, personBody());
      }
      if (url.pathname === '/api/people/person-1') return json(200, personBody());
      if (url.pathname.endsWith('/enrichment')) return json(200, { run: null, suggestions: [] });
      return json(200, { items: [], nextCursor: null });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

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
const emailRow = (): HTMLElement =>
  screen.getAllByText('Email').find((element) => element.tagName === 'DT')!.parentElement as HTMLElement;
const edit = async (user: ReturnType<typeof userEvent.setup>) => {
  await screen.findByText('Berlin');
  await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
  return screen.getByRole('textbox', { name: 'Email' });
};
const CLAIM = {
  id: 'c1', entityType: 'person', entityId: 'person-1', field: 'email', value: 'ada@example.com',
  sourceUrl: null, sourceType: 'csv_import', observedAt: '2026-10-01T10:00:00', status: 'single_source',
};

describe('hostile stored values render as inert text', () => {
  it.each([
    '<img src=x onerror="window.__pwned=1">',
    'javascript:alert(1)',
    'mailto:ada@example.com',
    '<a href="https://evil.example">click</a>',
  ])('CONFIRMS: %s is text only, no element, no anchor, no mailto link', async (hostile) => {
    email = hostile;
    renderSheet();
    await screen.findByText('Berlin');
    const row = emailRow();
    expect(within(row).getByText(hostile).tagName).toBe('SPAN');
    expect(row.querySelector('img, a, script')).toBeNull();
    expect(row.querySelector('[href], [onerror]')).toBeNull();
    expect((window as any).__pwned).toBe(0);
  });

  it('CONFIRMS: a hostile value opened for editing sits in the input value, not as markup', async () => {
    email = '<img src=x onerror="window.__pwned=1">';
    const input = await edit(renderSheet());
    expect(input).toHaveValue(email);
    expect(emailRow().querySelector('img')).toBeNull();
  });
});

describe('save payloads', () => {
  it('CONFIRMS: whitespace-only input over a stored address sends null (EditableValue trims, saveField maps empty to null)', async () => {
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, '   {Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ expectedVersion: 2, fields: { email: null } });
  });

  it('CONFIRMS: whitespace-only input when nothing is stored is no change and sends no PATCH', async () => {
    email = null;
    const user = renderSheet();
    const input = await edit(user);
    await user.type(input, '   {Enter}');
    expect(patches).toHaveLength(0);
    expect(within(emailRow()).getByText('Not set')).toBeInTheDocument();
  });

  it('CONFIRMS: surrounding whitespace is trimmed before the PATCH', async () => {
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, '  new@example.com  {Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].fields).toEqual({ email: 'new@example.com' });
  });

  it('CONFIRMS: a case-only change is a real change and is sent as typed', async () => {
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'ADA@example.com{Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].fields).toEqual({ email: 'ADA@example.com' });
  });

  it('CONFIRMS: a double Enter produces exactly one PATCH', async () => {
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'new@example.com');
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(patches.length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(patches).toHaveLength(1);
  });
});

describe('untouched draft guard', () => {
  it.each([' ada@example.com ', 'Ada@Example.COM', 'a d@x', 'ada@example.com\t'])(
    'CONFIRMS: opening the pencil on stored %j and blurring sends no PATCH',
    async (stored) => {
      email = stored;
      const user = renderSheet();
      const input = await edit(user);
      expect(input).toHaveValue(stored);
      await user.click(screen.getByText('Berlin'));
      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull());
      expect(patches).toHaveLength(0);
    },
  );

  it('CONFIRMS: Enter on an untouched draft sends no PATCH and closes', async () => {
    const user = renderSheet();
    await edit(user);
    await user.keyboard('{Enter}');
    expect(patches).toHaveLength(0);
    expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull();
  });

  it('CONFIRMS: Escape cancels a typed change without a PATCH', async () => {
    const user = renderSheet();
    const input = await edit(user);
    await user.type(input, 'zzz');
    await user.keyboard('{Escape}');
    expect(patches).toHaveLength(0);
    expect(within(emailRow()).getByText('ada@example.com')).toBeInTheDocument();
  });
});

describe('conflicts', () => {
  const dup = { status: 409, code: 'conflict', message: 'A person with this email address already exists.' };

  it('CONFIRMS: a 409 duplicate shows the server sentence, no Save over button, and Reload recovers the stored value', async () => {
    failFor = (n) => (n === 1 ? dup : null);
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'taken@example.com{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('A person with this email address already exists.');
    expect(within(alert).queryByRole('button', { name: 'Save my value over it' })).toBeNull();
    await user.click(within(alert).getByRole('button', { name: 'Reload record' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(within(emailRow()).getByText('ada@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull();
  });

  it('CONFIRMS: version conflict then "Save my value over it" resends the value with the current version', async () => {
    failFor = (n) =>
      n === 1 ? { status: 409, code: 'version_conflict', message: 'Version conflict.', current: { version: 5, email: 'new@example.com' } } : null;
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'mine@example.com{Enter}');
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Save my value over it' }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[0]).toEqual({ expectedVersion: 2, fields: { email: 'mine@example.com' } });
    expect(patches[1]).toEqual({ expectedVersion: 5, fields: { email: 'mine@example.com' } });
  });

  it('CONFIRMS: a hostile quoted current value in the conflict message is text, never markup', async () => {
    const hostile = '<img src=x onerror="window.__pwned=1">';
    failFor = (n) => (n === 1 ? { status: 409, code: 'version_conflict', message: 'v', current: { version: 5, email: hostile } } : null);
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'mine@example.com{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(hostile);
    expect(alert.querySelector('img, script, a')).toBeNull();
    expect((window as any).__pwned).toBe(0);
  });

  it('CONFIRMS: a typed hostile draft echoed in the failure message is text, never markup', async () => {
    failFor = (n) => (n === 1 ? { status: 409, code: 'version_conflict', message: 'v', current: { version: 5, email: 'x@example.com' } } : null);
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, '<b>bold</b>{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('b')).toBeNull();
    expect(alert).toHaveTextContent('<b>bold</b>');
  });

  it('CONFIRMS: a server message containing markup is text', async () => {
    failFor = (n) => (n === 1 ? { status: 400, code: 'validation_failed', message: '<img src=x onerror="window.__pwned=1">' } : null);
    const user = renderSheet();
    const input = await edit(user);
    await user.type(input, 'q{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('img')).toBeNull();
    expect((window as any).__pwned).toBe(0);
  });
});

describe('claims chip', () => {
  it('CONFIRMS: the email claims chip stays on the row in view mode and in edit mode', async () => {
    claims = [CLAIM];
    const user = renderSheet();
    await screen.findByText('Berlin');
    const chip = () => within(emailRow()).getByRole('button', { name: /Evidence for email/ });
    expect(chip()).toBeInTheDocument();
    await user.click(within(emailRow()).getByRole('button', { name: 'Edit email' }));
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument();
    expect(chip()).toBeInTheDocument();
  });

  it('CONFIRMS: the chip is still there after a save', async () => {
    claims = [CLAIM];
    const user = renderSheet();
    const input = await edit(user);
    await user.clear(input);
    await user.type(input, 'n@example.com{Enter}');
    await waitFor(() => expect(patches).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull());
    expect(within(emailRow()).getByRole('button', { name: /Evidence for email/ })).toBeInTheDocument();
  });
});
