// Adversarial review probes for the remembered contact info overlay. These are probes only: nothing here changes
// application code. KILLS = a real defect, written with it.fails and asserting the CORRECT contract behavior.
// CONFIRMS = the attack failed. ACCEPTED = hostile input taken per contract, with the reason in a comment.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { overlayPathId } from '../src/extract/contactInfo';
import { extractLinkedinProfile, profileIdKey } from '../src/extract/linkedin';
import { CAPTION_DIALOG, GHOST_OVERLAY, liveProfileHtml, overlayHtml, stubLayout } from './linkedinFixtures';

const NOT_IN_CRM = { ok: true, exists: false };
const CREATED = { ok: true, outcome: 'created', personName: 'Jane' };
const reply = (msg: any) => (msg.kind === 'lookup' ? NOT_IN_CRM : CREATED);
const ID = '/in/satya-nadella/';
const OVERLAY_PATH = '/in/satya-nadella/overlay/contact-info/';
const withOverlay = (options = {}) => liveProfileHtml({ after: CAPTION_DIALOG + GHOST_OVERLAY + overlayHtml(options) });

const roots: ShadowRoot[] = [];
const realAttach = Element.prototype.attachShadow;
let restoreLayout: () => void;
let sendMessage: ReturnType<typeof vi.fn>;

async function boot(path: string, html: string) {
  vi.resetModules();
  vi.useFakeTimers();
  roots.length = 0;
  document.documentElement.innerHTML = html;
  history.pushState({}, '', path);
  sendMessage = vi.fn(async (msg: any) => reply(msg));
  vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
  await import('../src/content/linkedin');
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const navigate = (p: string) => history.pushState({}, '', p);
const hosts = () => Array.from(document.querySelectorAll<HTMLElement>('#agentcrm-capture-host'));
const button = () => (roots.length ? (roots[roots.length - 1]!.querySelector('button') as HTMLButtonElement | null) : null);
const lastCapture = () => sendMessage.mock.calls.map((c) => c[0]).filter((m) => m.kind === 'capture').at(-1)!.payload;
async function capture() {
  button()!.click();
  await settle(0);
  return lastCapture();
}
const closeOverlay = () => document.querySelector('.djeOverlay')?.remove();
const noContact = (payload: Record<string, unknown>) => {
  expect(payload).not.toHaveProperty('email');
  expect(payload).not.toHaveProperty('phone');
  expect(payload).not.toHaveProperty('website');
};

beforeEach(() => {
  restoreLayout = stubLayout();
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    const shadow = realAttach.call(this, init);
    if (this.id !== 'agentcrm-panel-host') roots.push(shadow);
    return shadow;
  };
});
afterEach(() => {
  restoreLayout();
  Element.prototype.attachShadow = realAttach;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('cross-profile attachment: capture clicked before a clearing tick', () => {
  it('CONFIRMS: swap to another profile with no tick in between, capture at once, the other profile gets nothing', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900); // remembered {satya-nadella}
    closeOverlay();
    navigate('/in/john-smith/'); // SPA swap, no poll tick, no trusted popstate
    noContact(await capture());
    expect(lastCapture().url).toBe('http://localhost:3000/in/john-smith/');
  });

  it('CONFIRMS: swap straight to the other profile overlay path with the old overlay still on screen, capture at once', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    navigate('/in/john-smith/overlay/contact-info/'); // old container left behind names satya-nadella
    noContact(await capture());
  });

  it('CONFIRMS: a synthetic popstate from a page script does not clear or attach anything', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/in/john-smith/');
    window.dispatchEvent(new PopStateEvent('popstate'));
    noContact(await capture());
  });

  it('CONFIRMS: two quick hops through a non profile page and onto another profile, no tick, still nothing for the third page', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/feed/');
    navigate('/in/john-smith/');
    noContact(await capture());
  });

  it('ACCEPTED: a same profile round trip through /feed/ shorter than one poll tick keeps the memory', async () => {
    // No tick sampled /feed/, so nothing cleared. The fields are still this profile's own overlay read, seconds old,
    // the same trust class the contract accepts for "no older than this visit to that profile".
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/feed/');
    navigate(ID);
    expect(await capture()).toMatchObject({ email: 'satya@example.com' });
  });

  it('CONFIRMS: overlay to a different profile overlay with the stale container: the empty parse overwrites, nothing of the first profile survives', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    navigate('/in/john-smith/overlay/contact-info/');
    await settle(900); // container still names satya-nadella: parse is empty, remembered becomes {john-smith, {}}
    closeOverlay();
    navigate('/in/john-smith/');
    await settle(900);
    noContact(await capture());
    navigate(ID);
    await settle(900);
    noContact(await capture());
  });

  it('KILLS, fixed: navigating to another profile overlay path where no container is visible must clear the memory (contract: a path naming a different id clears it)', async () => {
    // Was: onTick returned early for any overlay path, so the clear branch never ran while no container showed,
    // and the memory re-attached stale fields when the user came back. Fixed: another profile's overlay path
    // drops the memory before the container check. Contract: "a page whose path names a different profile id clears it".
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/in/john-smith/overlay/contact-info/');
    await settle(900); // no container on screen
    navigate(ID);
    await settle(900);
    noContact(await capture());
  });
});

describe('fabricated overlay content from a page script', () => {
  const fabricated = (inner: string) =>
    `<div class="fake"><h2>Contact info</h2>${inner}</div>`;

  it('CONFIRMS: a visible fake container naming another profile parses empty and overwrites a good memory (last open overlay wins, even empty)', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    document.body.insertAdjacentHTML(
      'beforeend',
      fabricated('<div>linkedin.com/in/victim</div><div>Email</div><a href="mailto:evil@example.com">evil@example.com</a>'),
    );
    await settle(900); // fake is later in document order, so it is the container
    document.querySelector('.fake')!.remove();
    closeOverlay();
    navigate(ID);
    await settle(900);
    // The contract says the last open overlay wins even when it read nothing; the foreign email never lands.
    noContact(await capture());
  });

  it('ACCEPTED: a fake container that names no profile at all is read as this profile overlay', async () => {
    // Contract honest limit: a script in the page can fabricate overlay content, same trust class as any scraped field.
    await boot(OVERLAY_PATH, liveProfileHtml());
    document.body.insertAdjacentHTML('beforeend', fabricated('<div>Email</div><a href="mailto:evil@example.com">evil@example.com</a>'));
    await settle(900);
    document.querySelector('.fake')!.remove();
    navigate(ID);
    await settle(900);
    expect(await capture()).toMatchObject({ email: 'evil@example.com' });
  });

  it('ACCEPTED: a fake container naming this profile with its own email is remembered and sent as the email', async () => {
    // Same limit: a fabricated email is a dedupe key. The contract documents it and says the write shows in evidence.
    await boot(OVERLAY_PATH, liveProfileHtml());
    document.body.insertAdjacentHTML(
      'beforeend',
      fabricated('<div>linkedin.com/in/satya-nadella</div><div>Email</div><div>victim@example.com</div>'),
    );
    await settle(900);
    document.querySelector('.fake')!.remove();
    navigate(ID);
    await settle(900);
    expect(await capture()).toMatchObject({ email: 'victim@example.com' });
  });

  it('CONFIRMS: a fake container while the address is not the overlay path is never remembered', async () => {
    await boot(ID, liveProfileHtml());
    document.body.insertAdjacentHTML('beforeend', fabricated('<div>Email</div><a href="mailto:evil@example.com">evil@example.com</a>'));
    await settle(900);
    document.querySelector('.fake')!.remove();
    await settle(900);
    noContact(await capture());
  });
});

describe('overlay path spellings: remember key and capture compare agree', () => {
  // profile path -> the overlay path of the same profile
  const pairs: Array<[string, string, string | null]> = [
    ['/in/jane/', '/in/jane/overlay/contact-info', 'jane'],
    ['/in/jane/', '/in/jane/overlay/contact-info/', 'jane'],
    ['/in/JANE/', '/in/Jane/overlay/CONTACT-info/', 'jane'],
    ['/in/j%C3%B6rg/', '/in/J%C3%96RG/overlay/contact-info/', 'jörg'],
    ['/in/j%25C3%25B6rg/', '/in/J%25c3%25b6rg/overlay/contact-info/', 'j%c3%b6rg'],
    ['/in/50%/', '/in/50%/overlay/contact-info/', '50%'],
    ['/in/a%2Fb/', '/in/a%2Fb/overlay/contact-info/', null],
  ];
  it.each(pairs)('CONFIRMS: %s vs %s', (profile, overlay, expected) => {
    expect(overlayPathId(overlay)).toBe(expected);
    if (expected !== null) expect(profileIdKey(profile)).toBe(expected);
  });

  it('CONFIRMS: an id carrying %2F is not an overlay path, and reads as the part before the slash on both sides', () => {
    // decodeURIComponent turns it into /in/a/b/overlay/..., which does not match the overlay pattern.
    expect(overlayPathId('/in/a%2Fb/overlay/contact-info/')).toBeNull();
    expect(profileIdKey('/in/a%2Fb/overlay/contact-info/')).toBe('a');
  });

  it('CONFIRMS: single and double encoded spellings are different ids on both sides, never confused', () => {
    expect(overlayPathId('/in/j%C3%B6rg/overlay/contact-info/')).not.toBe(overlayPathId('/in/j%25C3%25B6rg/overlay/contact-info/'));
    expect(profileIdKey('/in/j%C3%B6rg/')).not.toBe(profileIdKey('/in/j%25C3%25B6rg/'));
  });

  it('ACCEPTED: uppercase /IN/ is an overlay path to the overlay reader but not a profile path, so no chip mounts and nothing can be captured', async () => {
    // overlayPathId is case insensitive and isProfilePath is not. The disagreement is unreachable: with no profile
    // key there is no chip to click, and the next tick on any other path drops the memory.
    expect(overlayPathId('/IN/jane/overlay/contact-info/')).toBe('jane');
    expect(profileIdKey('/IN/jane/')).toBeNull();
    await boot('/IN/satya-nadella/overlay/contact-info/', withOverlay());
    await settle(900);
    expect(hosts()).toHaveLength(0);
  });

  it('CONFIRMS: no trailing slash overlay path is remembered and used on the profile', async () => {
    await boot('/in/satya-nadella/overlay/contact-info', withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/in/Satya-Nadella');
    await settle(900);
    expect(await capture()).toMatchObject({ email: 'satya@example.com' });
  });

  it('CONFIRMS: a deeper path under the overlay is not an overlay path and does not clear the same profile memory', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/in/satya-nadella/overlay/contact-info/extra/');
    await settle(900);
    expect(await capture()).toMatchObject({ email: 'satya@example.com' });
  });
});

describe('memory lifetime and instances', () => {
  it('CONFIRMS: leave /in/ entirely, then land on a different profile: nothing attaches', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/feed/');
    await settle(900);
    navigate('/in/john-smith/');
    await settle(900);
    noContact(await capture());
  });

  it('CONFIRMS: leaving /in/ clears the memory even for a return to the same profile (a tick saw the other page)', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate('/feed/');
    await settle(900);
    navigate(ID);
    await settle(900);
    noContact(await capture());
  });

  it('CONFIRMS: a fresh instance mounted over a live one starts with an empty memory, so the old read cannot leak', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate(ID);
    await settle(900);
    const oldHost = hosts()[0]!;
    // A second copy of the content script, as after an extension reload: its own module, its own memory.
    vi.resetModules();
    await import('../src/content/linkedin');
    await settle(900);
    expect(hosts()).toHaveLength(1);
    expect(hosts()[0]).not.toBe(oldHost);
    noContact(await capture());
  });

  it('CONFIRMS: an orphaned instance tears down and a fresh instance does not inherit its memory', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900);
    closeOverlay();
    navigate(ID);
    vi.stubGlobal('chrome', { runtime: { sendMessage, id: undefined } });
    await settle(900);
    expect(hosts()).toHaveLength(0);
    vi.stubGlobal('chrome', { runtime: { sendMessage, id: 'ext' } });
    vi.resetModules();
    await import('../src/content/linkedin');
    await settle(900);
    noContact(await capture());
  });
});

describe('live read versus remembered', () => {
  it('CONFIRMS: a live read of phone only wins as a whole, with no email or website mixed in from the memory', async () => {
    await boot(OVERLAY_PATH, withOverlay());
    await settle(900); // remembered: email, phone, website
    document.querySelector('.djeOverlay')!.outerHTML = overlayHtml({ email: null, website: null, phone: '555 111 2222' });
    const payload = await capture(); // no tick between: the live parse reads phone only
    expect(payload).toMatchObject({ phone: '555 111 2222' });
    expect(payload).not.toHaveProperty('email');
    expect(payload).not.toHaveProperty('website');
  });

  it('CONFIRMS: pure extraction, live phone only over a remembered email and website, no per-field mixing', () => {
    const doc = new DOMParser().parseFromString(liveProfileHtml({ after: overlayHtml({ email: null, website: null }) }), 'text/html');
    const restore = stubLayout();
    try {
      const out = extractLinkedinProfile(doc, new URL(`https://www.linkedin.com${OVERLAY_PATH}`), {
        remembered: { id: 'satya-nadella', info: { email: 'old@example.com', website: 'https://old.example', phone: '1' } },
      });
      expect(out.phone).toBe('555 010 1234');
      expect(out.email).toBeUndefined();
      expect(out.website).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('CONFIRMS: details:false never reads or consumes the remembered entry, and does not mutate it', () => {
    const doc = new DOMParser().parseFromString(liveProfileHtml(), 'text/html');
    const remembered = Object.freeze({ id: 'satya-nadella', info: Object.freeze({ email: 'a@example.com', phone: '555 0' }) });
    const url = new URL(`https://www.linkedin.com${ID}`);
    const light = extractLinkedinProfile(doc, url, { details: false, remembered });
    expect(light).not.toHaveProperty('email');
    expect(light).not.toHaveProperty('phone');
    const full = extractLinkedinProfile(doc, url, { remembered });
    expect(full).toMatchObject({ email: 'a@example.com', phone: '555 0' });
    expect(remembered).toEqual({ id: 'satya-nadella', info: { email: 'a@example.com', phone: '555 0' } });
  });

  it('CONFIRMS: the remembered id is compared case folded and decoded against a hostile mixed spelling of another profile', () => {
    const doc = new DOMParser().parseFromString(liveProfileHtml(), 'text/html');
    const remembered = { id: 'jane', info: { email: 'a@example.com' } };
    expect(extractLinkedinProfile(doc, new URL('https://www.linkedin.com/in/JANE/'), { remembered }).email).toBe('a@example.com');
    expect(extractLinkedinProfile(doc, new URL('https://www.linkedin.com/in/jane%2Fx/'), { remembered }).email).toBe('a@example.com');
    expect(extractLinkedinProfile(doc, new URL('https://www.linkedin.com/in/jane-x/'), { remembered }).email).toBeUndefined();
    expect(extractLinkedinProfile(doc, new URL('https://www.linkedin.com/in/janet/'), { remembered }).email).toBeUndefined();
    expect(extractLinkedinProfile(doc, new URL('https://www.linkedin.com/feed/'), { remembered }).email).toBeUndefined();
  });
});
