// The capture panel's funnel row and contact request checkbox. The shadow root is closed, so attachShadow is wrapped.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPanel, OPTIONS_MESSAGE } from '../src/content/panel';

const realAttach = Element.prototype.attachShadow;
let roots: ShadowRoot[] = [];

beforeEach(() => {
  roots = [];
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const shadow = realAttach.call(this, init);
    roots.push(shadow);
    return shadow;
  };
  history.pushState({}, '', '/in/satya-nadella/');
});
afterEach(() => {
  Element.prototype.attachShadow = realAttach;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const PIPELINES = { ok: true, pipelines: [{ id: 'pl1', name: 'Sales' }, { id: 'pl2', name: 'Partners' }] };
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

type Reply = (msg: any) => unknown;

function open(reply: Reply, source: 'linkedin' | 'x' = 'linkedin') {
  const sendMessage = vi.fn(async (msg: any) => reply(msg));
  vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
  let key: string | null = 'satya-nadella';
  const handle = openPanel({ variant: 'existing', source, profileKey: 'satya-nadella', currentKey: () => key });
  const root = roots[roots.length - 1]!;
  return {
    handle,
    root,
    sendMessage,
    leave: () => (key = 'someone-else'),
    kinds: () => sendMessage.mock.calls.map((c) => c[0].kind as string),
    calls: (kind: string) => sendMessage.mock.calls.map((c) => c[0]).filter((m) => m.kind === kind),
    select: () => root.querySelector<HTMLSelectElement>('select'),
    add: () => root.querySelector<HTMLButtonElement>('.secondary'),
    fstatus: () => root.querySelector<HTMLElement>('.fstatus'),
    nstatus: () => root.querySelector<HTMLElement>('.status')!,
    check: () => root.querySelector<HTMLInputElement>('.contact input'),
  };
}

const lists = (funnel: Reply = () => ({ ok: true, personName: 'Satya Nadella', pipelineName: 'Sales' })): Reply => (msg) =>
  msg.kind === 'pipelines' ? PIPELINES : funnel(msg);

describe('funnel row', () => {
  it('asks for the pipeline list once on open and shows no row until it arrives', async () => {
    let release!: (v: unknown) => void;
    const p = open((msg) => (msg.kind === 'pipelines' ? new Promise((r) => (release = r)) : undefined));
    expect(p.calls('pipelines')).toEqual([{ kind: 'pipelines' }]);
    await flush();
    expect(p.select()).toBeNull();
    expect(p.add()).toBeNull();
    release(PIPELINES);
    await flush();
    expect(p.select()).not.toBeNull();
    expect(p.calls('pipelines')).toHaveLength(1);
  });

  it('shows no row when the list failed, was empty, was unreadable, or got no answer', async () => {
    for (const answer of [
      { ok: false, code: 'network', message: 'down' },
      { ok: true, pipelines: [] },
      { ok: true },
      undefined,
    ]) {
      const p = open(() => answer);
      await flush();
      expect(p.select()).toBeNull();
      expect(p.add()).toBeNull();
      expect(p.root.querySelector('.fstatus')).toBeNull();
      expect(p.root.querySelector('.funnel')).toBeNull();
    }
  });

  it('renders the names, an sr-only Pipeline label, and the button, between the fields and the notes', async () => {
    const p = open(lists());
    await flush();
    expect(Array.from(p.select()!.options).map((o) => o.textContent)).toEqual(['Sales', 'Partners']);
    expect(Array.from(p.select()!.options).map((o) => o.value)).toEqual(['pl1', 'pl2']);
    const label = p.root.querySelector<HTMLLabelElement>('label.sr-only')!;
    expect(label.textContent).toBe('Pipeline');
    expect(label.htmlFor).toBe(p.select()!.id);
    expect(p.add()!.textContent).toBe('Add to lead funnel');
    expect(p.root.querySelector('style')!.textContent).toContain('.sr-only');
    const all = Array.from(p.root.querySelectorAll('select, .contact, textarea'));
    expect(all.map((n) => n.tagName + (n.className ? '.' + n.className : ''))).toEqual(['SELECT', 'LABEL.contact', 'TEXTAREA']);
  });

  it('appears in the created variant too', async () => {
    const sendMessage = vi.fn(async (msg: any) => (msg.kind === 'pipelines' ? PIPELINES : undefined));
    vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
    const sent = { source: 'linkedin' as const, url: 'https://www.linkedin.com/in/satya-nadella', name: 'Satya Nadella' };
    openPanel({ variant: 'created', sent, source: 'linkedin', profileKey: 'satya-nadella', currentKey: () => 'satya-nadella' });
    await flush();
    expect(roots[roots.length - 1]!.querySelector('select')).not.toBeNull();
  });

  it('a click sends the profile identity and the chosen pipeline id, with no query or hash', async () => {
    history.pushState({}, '', '/in/satya-nadella/details/skills/?trk=x#frag');
    const p = open(lists());
    await flush();
    p.select()!.value = 'pl2';
    p.add()!.click();
    await flush();
    expect(p.calls('funnel')).toEqual([
      { kind: 'funnel', payload: { source: 'linkedin', url: `${location.origin}/in/satya-nadella/details/skills/`, pipelineId: 'pl2' } },
    ]);
  });

  it('is disabled while in flight, says Adding., and sends once per click', async () => {
    let release!: (v: unknown) => void;
    const p = open(lists(() => new Promise((r) => (release = r))));
    await flush();
    p.add()!.click();
    p.add()!.click();
    p.add()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(p.add()!.disabled).toBe(true);
    expect(p.fstatus()!.textContent).toBe('Adding.');
    expect(p.calls('funnel')).toHaveLength(1);
    release({ ok: true, personName: 'Satya Nadella', pipelineName: 'Sales' });
    await flush();
    expect(p.calls('funnel')).toHaveLength(1);
  });

  it('success shows Added to <pipeline name>. in the success tone and keeps the button disabled until the select changes', async () => {
    const p = open(lists());
    await flush();
    p.add()!.click();
    await flush();
    expect(p.fstatus()!.textContent).toBe('Added to Sales.');
    expect(p.fstatus()!.dataset.tone).toBe('success');
    expect(p.add()!.disabled).toBe(true);
    p.add()!.click();
    await flush();
    expect(p.calls('funnel')).toHaveLength(1);
    p.select()!.value = 'pl2';
    p.select()!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(p.add()!.disabled).toBe(false);
    expect(p.fstatus()!.textContent).toBe('');
  });

  it('the funnel status is its own line: the note status stays empty', async () => {
    const p = open(lists());
    await flush();
    p.add()!.click();
    await flush();
    expect(p.nstatus().textContent).toBe('');
  });

  it('shows the server sentence for already_in_funnel and a stale pipeline, in the amber tone, and re-enables', async () => {
    for (const message of ['Already in this funnel.', 'This pipeline no longer exists. Close the panel and open it again.']) {
      const p = open(lists(() => ({ ok: false, code: 'not_found', message })));
      await flush();
      p.add()!.click();
      await flush();
      expect(p.fstatus()!.textContent).toBe(message);
      expect(p.fstatus()!.dataset.tone).toBe('error');
      expect(p.add()!.disabled).toBe(false);
    }
  });

  it('names the options page for unauthorized and unconfigured, and has a plain line for no answer', async () => {
    for (const code of ['unauthorized', 'unconfigured']) {
      const p = open(lists(() => ({ ok: false, code, message: 'x' })));
      await flush();
      p.add()!.click();
      await flush();
      expect(p.fstatus()!.textContent).toBe(OPTIONS_MESSAGE);
    }
    const silent = open(lists(() => undefined));
    await flush();
    silent.add()!.click();
    await flush();
    expect(silent.fstatus()!.dataset.tone).toBe('error');
    expect(silent.fstatus()!.textContent).toContain('No answer');
  });

  it('applies the reply only while the address bar shows the same profile, and does not send after leaving', async () => {
    let release!: (v: unknown) => void;
    const p = open(lists(() => new Promise((r) => (release = r))));
    await flush();
    p.add()!.click();
    p.leave();
    release({ ok: true, personName: 'Satya Nadella', pipelineName: 'Sales' });
    await flush();
    expect(p.fstatus()!.textContent).toBe('Adding.');
    p.add()!.click();
    await flush();
    expect(p.calls('funnel')).toHaveLength(1);
  });
});

describe('contact request checkbox', () => {
  const NOTE = 'Contact request sent on LinkedIn.';

  it('is on LinkedIn panels only, directly above the notes box, unchecked', () => {
    const p = open(() => undefined);
    const box = p.check()!;
    expect(box.type).toBe('checkbox');
    expect(box.checked).toBe(false);
    expect(p.root.querySelector('.contact')!.textContent).toBe('Contact request sent');
    expect(p.root.querySelector('.contact')!.nextElementSibling!.tagName).toBe('TEXTAREA');
    expect(open(() => undefined, 'x').check()).toBeNull();
  });

  it('checking sends the fixed note once through the note message with the profile identity', async () => {
    const p = open(() => ({ ok: true, personName: 'Satya Nadella' }));
    p.check()!.click();
    await flush();
    expect(p.calls('note')).toEqual([
      { kind: 'note', payload: { source: 'linkedin', url: `${location.origin}/in/satya-nadella/`, note: NOTE } },
    ]);
  });

  it('is disabled while saving, and checked and disabled after success with the usual Saved to line', async () => {
    let release!: (v: unknown) => void;
    const p = open((msg) => (msg.kind === 'note' ? new Promise((r) => (release = r)) : undefined));
    p.check()!.click();
    expect(p.check()!.disabled).toBe(true);
    expect(p.nstatus().textContent).toBe('Saving.');
    release({ ok: true, personName: 'Satya Nadella' });
    await flush();
    expect(p.check()!.checked).toBe(true);
    expect(p.check()!.disabled).toBe(true);
    expect(p.nstatus().textContent).toBe('Saved to Satya Nadella.');
    expect(p.nstatus().dataset.tone).toBe('success');
    expect(p.calls('note')).toHaveLength(1);
  });

  it('a failure unchecks it, re-enables it, and shows the note error; a retry sends again', async () => {
    let n = 0;
    const p = open((msg) => (msg.kind === 'note' ? (n++ === 0 ? { ok: false, code: 'http', message: 'Server said no.' } : { ok: true, personName: 'Satya Nadella' }) : undefined));
    p.check()!.click();
    await flush();
    expect(p.check()!.checked).toBe(false);
    expect(p.check()!.disabled).toBe(false);
    expect(p.nstatus().textContent).toBe('Server said no.');
    expect(p.nstatus().dataset.tone).toBe('error');
    p.check()!.click();
    await flush();
    expect(p.check()!.checked).toBe(true);
    expect(p.calls('note')).toHaveLength(2);
  });

  it('names the options page when the token is the problem', async () => {
    const p = open((msg) => (msg.kind === 'note' ? { ok: false, code: 'unauthorized', message: 'x' } : undefined));
    p.check()!.click();
    await flush();
    expect(p.nstatus().textContent).toBe(OPTIONS_MESSAGE);
  });

  it('unchecking by hand before any send does nothing', async () => {
    const p = open(() => undefined);
    const box = p.check()!;
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(p.calls('note')).toHaveLength(0);
  });

  it('while the checkbox is saving, Save note is disabled too', async () => {
    let release!: (v: unknown) => void;
    const p = open((msg) => (msg.kind === 'note' ? new Promise((r) => (release = r)) : undefined));
    const textarea = p.root.querySelector('textarea')!;
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    p.check()!.click();
    expect(p.root.querySelector<HTMLButtonElement>('.save')!.disabled).toBe(true);
    release({ ok: true, personName: 'Satya Nadella' });
    await flush();
    expect(p.root.querySelector<HTMLButtonElement>('.save')!.disabled).toBe(false);
    expect(textarea.value).toBe('hello');
  });
});
