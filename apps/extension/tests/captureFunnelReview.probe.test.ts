// Adversarial review probes for the capture funnel and capture birthday wave (panel and parser). Names start with
// KILLS (a real defect, written with it.fails asserting the CORRECT behavior, flipped to a plain it once fixed), CONFIRMS (the attack failed, kept as
// a regression) or ACCEPTED (arguable, kept with the reason). Nothing here changes application code.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPanel, PANEL_HOST_ID } from '../src/content/panel';
import { parseContactInfo } from '../src/extract/contactInfo';
import { extractLinkedinProfile } from '../src/extract/linkedin';
import { CAPTION_DIALOG, GHOST_OVERLAY, liveProfileHtml, overlayHtml, stubLayout } from './linkedinFixtures';

const realAttach = Element.prototype.attachShadow;
const rootOf = new Map<Element, ShadowRoot>();
let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  rootOf.clear();
  restoreLayout = stubLayout();
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const shadow = realAttach.call(this, init);
    rootOf.set(this, shadow);
    return shadow;
  };
  history.pushState({}, '', '/in/jane');
});
afterEach(() => {
  restoreLayout();
  Element.prototype.attachShadow = realAttach;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = '<head></head><body></body>';
});

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

// ---------- the server's person birthday rule, copied from birthdayField in apps/server/src/actions/entities.ts ----------
function serverAccepts(value: string): boolean {
  const match = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = match[1] === undefined ? 2000 : Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  return year >= 1 && check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

const overlayUrl = new URL('https://www.linkedin.com/in/satya-nadella/overlay/contact-info/');
const page = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');
const birthdayOf = (value: string | null): string | undefined =>
  parseContactInfo(page(liveProfileHtml({ after: CAPTION_DIALOG + GHOST_OVERLAY + overlayHtml({ birthday: value }) })), overlayUrl).birthday;

describe('birthdayOf against the server rule', () => {
  const MONTHS = ['January', 'Feb', 'Apr.', 'May', 'Sept', 'December'];
  const shapes = (month: string, day: number, year: string | null): string[] =>
    year === null ? [`${month} ${day}`] : [`${month} ${day}, ${year}`, `${year} ${month} ${day}`];

  it('CONFIRMS: every value it emits for a year of 0100 or later, or no year, is accepted by the server (days 0 to 33 at the edges, month spellings)', () => {
    let emitted = 0;
    for (const month of MONTHS) {
      for (const day of [0, 1, 9, 28, 29, 30, 31, 32, 33]) {
        for (const year of [null, '0100', '1900', '2000', '2023', '9999']) {
          for (const text of shapes(month, day, year)) {
            const out = birthdayOf(text);
            if (out === undefined) continue;
            emitted += 1;
            expect(serverAccepts(out), `${text} -> ${out}`).toBe(true);
          }
        }
      }
    }
    expect(emitted).toBeGreaterThan(150);
  });

  // The contract: a line that does not parse into the server shape is dropped, never a failed capture. The server's
  // person field rule needs year >= 1 and a real calendar date, and its Date.UTC check mismatches years 0 to 99, so
  // 0050-05-04 is refused with 400 and the whole capture fails where it used to succeed.
  it('KILLS, fixed: a four digit year below 0100 is never emitted as a value the server refuses (May 4, 0050 -> 0050-05-04)', () => {
    for (const text of ['May 4, 0050', 'May 4 0000', 'February 29, 0000', '0001 January 1', '0099 December 31']) {
      const out = birthdayOf(text);
      expect(out === undefined || serverAccepts(out), `${text} -> ${out}`).toBe(true);
    }
  });

  it('CONFIRMS: the inputs that used to emit sub-0100 years (which the server rule refuses) now emit nothing', () => {
    expect(serverAccepts('0050-05-04')).toBe(false);
    expect(serverAccepts('0000-05-04')).toBe(false);
    expect(serverAccepts('0001-01-01')).toBe(false);
    expect(birthdayOf('May 4, 0050')).toBeUndefined();
    expect(birthdayOf('May 4 0000')).toBeUndefined();
    expect(birthdayOf('0001 January 1')).toBeUndefined();
    expect(birthdayOf('February 29, 0000')).toBeUndefined();
  });

  it('CONFIRMS: February 29 without a year is emitted as 02-29 and the server accepts it; with a year only in leap years', () => {
    expect(birthdayOf('February 29')).toBe('02-29');
    expect(serverAccepts('02-29')).toBe(true);
    expect(birthdayOf('Feb 29 2000')).toBe('2000-02-29');
    expect(birthdayOf('Feb 29 1900')).toBeUndefined();
    expect(birthdayOf('Feb 29 2100')).toBeUndefined();
  });

  it('CONFIRMS: "May 2023" is a month and year, not a day; "May 20 23", "2023 May" and a bare month drop', () => {
    for (const text of ['May 2023', 'May 20 23', '2023 May', 'May', 'May 202', 'May 12345']) expect(birthdayOf(text), text).toBeUndefined();
    expect(birthdayOf('May 12')).toBe('05-12');
  });

  it('CONFIRMS: a period, four letter Sept, nbsp, and runs of whitespace all parse', () => {
    expect(birthdayOf('Apr. 29')).toBe('04-29');
    expect(birthdayOf('Sept 4')).toBe('09-04');
    expect(birthdayOf('Sept. 4, 1990')).toBe('1990-09-04');
    expect(birthdayOf('March\u00a03')).toBe('03-03');
    expect(birthdayOf('  March \u00a0  3,\u00a0 1985 ')).toBe('1985-03-03');
  });

  it('CONFIRMS: day zero, day 32 and month overflow drop; no partial output', () => {
    for (const text of ['March 0', 'March 00', 'March 32', 'April 31', 'February 30', 'Foo 3', 'Mars 3', 'Marchh 3']) expect(birthdayOf(text), text).toBeUndefined();
  });

  it('ACCEPTED: day first order ("4 May", "29 April 1990") and ordinals ("May 4th") are dropped, not misparsed', () => {
    // The contract says a month name followed by a day; a European English overlay therefore reads no birthday. Dropped,
    // never wrong, which is the safe side for a field the server stores as fact.
    for (const text of ['4 May', '29 April 1990', 'May 4th', '4th of May']) expect(birthdayOf(text), text).toBeUndefined();
  });

  it('CONFIRMS: a value line that is another label, or a missing line, reads nothing', () => {
    const html = overlayHtml().replace('<div>Connected</div>', '<div>Birthday</div><div>Phone</div><div>555 010 1234</div><div>Connected</div>');
    const out = parseContactInfo(page(liveProfileHtml({ after: CAPTION_DIALOG + GHOST_OVERLAY + html })), overlayUrl);
    expect(out).not.toHaveProperty('birthday');
  });
});

describe('remembered overlay birthday', () => {
  const doc = page(liveProfileHtml());
  const urlFor = (path: string) => new URL(`https://www.linkedin.com${path}`);

  it('CONFIRMS: a remembered birthday for another profile id is never attached, including a case and percent variant of the same id', () => {
    const memory = { id: 'satya-nadella', info: { birthday: '03-03' } };
    expect(extractLinkedinProfile(doc, urlFor('/in/other/'), { remembered: memory })).not.toHaveProperty('birthday');
    expect(extractLinkedinProfile(doc, urlFor('/in/Satya-Nadella/'), { remembered: memory }).birthday).toBe('03-03');
    expect(extractLinkedinProfile(doc, urlFor('/in/satya%2Dnadella/'), { remembered: memory }).birthday).toBe('03-03');
  });

  it('ACCEPTED: a live overlay read that found any field but no birthday wins over a remembered one that had a birthday', () => {
    // The contract: remembered fields are used only when the live parse reads nothing. A live overlay with a website
    // and no birthday line therefore drops an earlier remembered birthday; the live overlay is the freshest truth.
    const live = page(liveProfileHtml({ after: CAPTION_DIALOG + GHOST_OVERLAY + overlayHtml({ email: null, phone: null }) }));
    const out = extractLinkedinProfile(live, overlayUrl, { remembered: { id: 'satya-nadella', info: { birthday: '03-03' } } });
    expect(out.website).toBe('https://snscratchpad.com');
    expect(out).not.toHaveProperty('birthday');
  });
});

// ---------- the panel ----------
const PIPELINES = { ok: true, pipelines: [{ id: 'pl1', name: 'Sales' }, { id: 'pl2', name: 'Partners' }] };

function open(reply: (m: any) => unknown, source: 'linkedin' | 'x' = 'linkedin', pipelines: unknown = PIPELINES) {
  const sendMessage = vi.fn(async (m: any) => (m.kind === 'pipelines' ? pipelines : reply(m)));
  vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
  let key: string | null = 'jane';
  const handle = openPanel({ variant: 'existing', source, profileKey: 'jane', currentKey: () => key });
  const root = rootOf.get(handle.host)!;
  return {
    handle,
    root,
    sendMessage,
    setKey: (k: string | null) => (key = k),
    calls: (kind: string) => sendMessage.mock.calls.map((c) => c[0]).filter((m) => m.kind === kind),
    select: () => root.querySelector<HTMLSelectElement>('select'),
    add: () => root.querySelector<HTMLButtonElement>('.secondary'),
    fstatus: () => root.querySelector<HTMLElement>('.fstatus'),
    nstatus: () => root.querySelector<HTMLElement>('.status')!,
    check: () => root.querySelector<HTMLInputElement>('.contact input')!,
    save: () => root.querySelector<HTMLButtonElement>('.save')!,
    box: () => root.querySelector('textarea')!,
  };
}

describe('funnel row', () => {
  it('KILLS, fixed: after a success, choosing another pipeline while the request was in flight leaves the button usable (contract: disabled only until another pipeline is chosen)', async () => {
    let release!: (v: unknown) => void;
    const p = open((m) => (m.kind === 'funnel' ? new Promise((r) => (release = r)) : undefined));
    await flush();
    p.add()!.click();
    p.select()!.value = 'pl2';
    p.select()!.dispatchEvent(new Event('change', { bubbles: true }));
    release({ ok: true, personName: 'Jane', pipelineName: 'Sales' });
    await flush();
    expect(p.select()!.value).toBe('pl2');
    expect(p.add()!.disabled).toBe(false);
  });

  it('ACCEPTED: with exactly one pipeline the button stays disabled after success and the user sees "Added to <name>."', async () => {
    // The contract says disabled until another pipeline is chosen; with one pipeline there is nothing to choose, so a
    // second click is impossible. That is the point: the 409 rule would refuse it anyway, and the line confirms the add.
    const p = open((m) => (m.kind === 'funnel' ? { ok: true, personName: 'Jane', pipelineName: 'Sales' } : undefined), 'linkedin', { ok: true, pipelines: [{ id: 'pl1', name: 'Sales' }] });
    await flush();
    p.add()!.click();
    await flush();
    expect(p.fstatus()!.textContent).toBe('Added to Sales.');
    expect(p.add()!.disabled).toBe(true);
  });

  it('CONFIRMS: a pipeline list that arrives after the panel closed mounts nothing and throws nothing', async () => {
    let release!: (v: unknown) => void;
    const sendMessage = vi.fn(async (m: any) => (m.kind === 'pipelines' ? new Promise((r) => (release = r)) : undefined));
    vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
    const handle = openPanel({ variant: 'existing', source: 'linkedin', profileKey: 'jane', currentKey: () => 'jane' });
    const root = rootOf.get(handle.host)!;
    handle.close();
    release(PIPELINES);
    await flush();
    expect(root.querySelector('select')).toBeNull();
    expect(document.getElementById(PANEL_HOST_ID)).toBeNull();
  });

  it('CONFIRMS: the label is a real label for the select (label.control resolves inside the closed root)', async () => {
    const p = open(() => undefined);
    await flush();
    const label = p.root.querySelector<HTMLLabelElement>('label.sr-only')!;
    expect(label.control).toBe(p.select());
    const css = p.root.querySelector('style')!.textContent!;
    expect(css).toMatch(/\.sr-only\s*\{[^}]*position:\s*absolute[^}]*clip:/);
  });

  it('CONFIRMS: each panel open asks for the list once; a reopen asks again once; no funnel message without a click', async () => {
    const first = open(() => undefined);
    await flush();
    expect(first.calls('pipelines')).toHaveLength(1);
    expect(first.calls('funnel')).toHaveLength(0);
    first.handle.close();
    const second = open(() => undefined);
    await flush();
    expect(second.calls('pipelines')).toHaveLength(1);
  });

  it('CONFIRMS: a funnel reply after the address bar moved to another profile changes nothing and re-enables nothing', async () => {
    let release!: (v: unknown) => void;
    const p = open((m) => (m.kind === 'funnel' ? new Promise((r) => (release = r)) : undefined));
    await flush();
    p.add()!.click();
    p.setKey('someone-else');
    release({ ok: true, personName: 'Jane', pipelineName: 'Sales' });
    await flush();
    expect(p.fstatus()!.textContent).toBe('Adding.');
  });
});

describe('contact request checkbox and the shared saving flag', () => {
  const NOTE = 'Contact request sent on LinkedIn.';

  it('CONFIRMS: Save note in flight disables the checkbox, and a stray change event while saving sends no second note', async () => {
    let release!: (v: unknown) => void;
    const p = open((m) => (m.kind === 'note' ? new Promise((r) => (release = r)) : undefined));
    p.box().value = 'hello';
    p.box().dispatchEvent(new Event('input', { bubbles: true }));
    p.save().click();
    expect(p.check().disabled).toBe(true);
    p.check().click();
    p.check().dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(p.calls('note')).toHaveLength(1);
    expect(p.calls('note')[0].payload.note).toBe('hello');
    release({ ok: true, personName: 'Jane' });
    await flush();
    expect(p.check().disabled).toBe(false);
  });

  it('CONFIRMS: repeated clicks and change events on the checkbox while its note is in flight send the fixed note exactly once', async () => {
    let release!: (v: unknown) => void;
    const p = open((m) => (m.kind === 'note' ? new Promise((r) => (release = r)) : undefined));
    p.check().click();
    p.check().click();
    p.check().dispatchEvent(new Event('change', { bubbles: true }));
    p.check().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    p.check().dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    expect(p.calls('note')).toHaveLength(1);
    expect(p.calls('note')[0].payload.note).toBe(NOTE);
    release({ ok: true, personName: 'Jane' });
    await flush();
    expect(p.check().checked).toBe(true);
    expect(p.check().disabled).toBe(true);
    p.check().click();
    await flush();
    expect(p.calls('note')).toHaveLength(1);
  });

  it('CONFIRMS: the contact request is absent on X, and the note path carries origin plus path only', async () => {
    history.pushState({}, '', '/in/jane/details/skills/?trk=1#x');
    const p = open(() => ({ ok: true, personName: 'Jane' }));
    p.check().click();
    await flush();
    expect(p.calls('note')[0].payload.url).toBe(`${location.origin}/in/jane/details/skills/`);
    expect(open(() => undefined, 'x').root.querySelector('.contact')).toBeNull();
  });

  it('ACCEPTED: a "no answer" failure unchecks the box though the server may have saved the note, so a retry can write it twice', async () => {
    // Same ambiguity the Save note button has (the reply, not the write, was lost). The error line says no answer, and a
    // duplicate timeline note is visible and deletable, so it is not worth a request id protocol.
    const p = open((m) => (m.kind === 'note' ? undefined : undefined));
    p.check().click();
    await flush();
    expect(p.check().checked).toBe(false);
    expect(p.nstatus().dataset.tone).toBe('error');
  });
});

// ---------- the audit of panelReview.probe.test.ts: one pipelines read per open, nothing else, through the real chip ----------
describe('open-time traffic through the real chip (what the edited panelReview pin no longer counts)', () => {
  const PAGE = '<body><div id="row"><h1>Jane Doe</h1></div></body>';

  async function boot(exists: boolean) {
    vi.resetModules();
    vi.useFakeTimers();
    document.documentElement.innerHTML = PAGE;
    history.pushState({}, '', '/in/jane');
    const sendMessage = vi.fn(async (m: any) =>
      m.kind === 'lookup' ? { ok: true, exists }
      : m.kind === 'capture' ? { ok: true, outcome: 'created', personName: 'Jane Doe' }
      : m.kind === 'pipelines' ? PIPELINES
      : { ok: true, personName: 'Jane Doe' });
    vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
    await import('../src/content/linkedin');
    await vi.advanceTimersByTimeAsync(0);
    const kinds = () => sendMessage.mock.calls.map((c) => c[0].kind as string);
    const hostEl = document.querySelector<HTMLElement>('#agentcrm-capture-host')!;
    return { sendMessage, kinds, chip: () => rootOf.get(hostEl)!.querySelector('button')! };
  }

  it('CONFIRMS: viewing a profile sends one lookup and no pipelines request; an In CRM click adds exactly one pipelines request and nothing else', async () => {
    const t = await boot(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.kinds().filter((k) => k !== 'lookup')).toEqual([]);
    const before = t.kinds().length;
    t.chip().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.kinds().slice(before)).toEqual(['pipelines']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.kinds().slice(before)).toEqual(['pipelines']);
  });

  it('CONFIRMS: a capture that opens the created panel adds exactly one pipelines request after the capture itself', async () => {
    const t = await boot(false);
    const before = t.kinds().length;
    t.chip().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.kinds().slice(before)).toEqual(['capture', 'pipelines']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.kinds().filter((k) => k === 'pipelines')).toHaveLength(1);
  });
});
