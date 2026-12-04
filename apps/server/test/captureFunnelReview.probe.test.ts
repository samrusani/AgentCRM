// Adversarial review probes for the capture funnel and capture birthday wave. Names start with KILLS (a real defect,
// written with it.fails asserting the correct behavior), CONFIRMS (the attack failed, kept as a regression) or ACCEPTED
// (arguable, kept with the reason). Nothing here changes application code.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mergePeople } from '../src/actions/index.js';
import { buildApp } from '../src/http/app.js';
import { createTestEnvironment, insertSecondWorkspace } from './helpers.js';

const env = createTestEnvironment();
let app: FastifyInstance;
let token: string;
const host = { host: 'localhost:4720' };

beforeAll(async () => {
  app = buildApp({ db: env.db, bus: env.bus, databasePath: env.databasePath, logLevel: 'silent', now: env.ctx.now });
  await app.ready();
  const response = await app.inject({ method: 'POST', url: '/api/capture/token', headers: host });
  token = response.json().token as string;
});

afterAll(async () => {
  await app.close();
  env.cleanup();
});

interface Reply {
  status: number;
  raw: string;
  body: Record<string, any> | null;
}

async function send(
  method: string,
  url: string,
  payload?: unknown,
  headers: Record<string, string | undefined> = { authorization: `Bearer ${token}` },
): Promise<Reply> {
  const merged: Record<string, string> = { ...host };
  for (const [key, value] of Object.entries(headers)) if (value !== undefined) merged[key] = value;
  const response = await app.inject({ method: method as 'GET', url, headers: merged, ...(payload === undefined ? {} : { payload: payload as object }) });
  let body: Record<string, any> | null = null;
  try {
    body = response.body === '' ? null : (JSON.parse(response.body) as Record<string, any>);
  } catch {
    body = null;
  }
  return { status: response.statusCode, raw: response.body, body };
}
const capture = (payload: unknown) => send('POST', '/api/capture', payload);
const funnel = (payload: unknown) => send('POST', '/api/capture/funnel', payload);

const count = (sql: string, ...params: unknown[]): number => Number((env.db.prepare(sql).get(...params) as { n: number }).n);
const row = (sql: string, ...params: unknown[]) => env.db.prepare(sql).get(...params) as Record<string, any>;
const person = (id: string) => row('SELECT * FROM person WHERE id = ?', id);

let seq = 0;
function addPipeline(name: string, stageCount = 2, workspaceId = env.workspaceId): { id: string; first: string } {
  seq += 1;
  const id = `pip_probe${seq}`;
  env.db.prepare('INSERT INTO pipeline (id, created_at, workspace_id, name) VALUES (?, ?, ?, ?)').run(id, env.ctx.now(), workspaceId, name);
  for (let i = 1; i <= stageCount; i += 1) {
    env.db.prepare('INSERT INTO stage (id, created_at, pipeline_id, name, seq) VALUES (?, ?, ?, ?, ?)').run(`stg_probe${seq}_${i}`, env.ctx.now(), id, `S${i}`, i);
  }
  return { id, first: `stg_probe${seq}_1` };
}

// Everything a refused request must leave alone.
function snapshot() {
  return {
    audit: count('SELECT COUNT(*) AS n FROM audit_event'),
    opportunities: count('SELECT COUNT(*) AS n FROM opportunity'),
    stageEvents: count('SELECT COUNT(*) AS n FROM stage_event'),
    activities: count('SELECT COUNT(*) AS n FROM activity'),
    people: count('SELECT COUNT(*) AS n FROM person'),
    versions: JSON.stringify(env.db.prepare('SELECT id, version, updated_at, lifecycle FROM person ORDER BY id').all()),
  };
}

const URL_ADA = 'https://www.linkedin.com/in/probe-ada';
let adaId: string;
let primary: { id: string; first: string };
beforeAll(async () => {
  primary = addPipeline('Probe pipeline');
  const made = await capture({ source: 'linkedin', url: URL_ADA, name: 'Probe Ada' });
  adaId = made.body!.person.id;
});

describe('token boundary', () => {
  it('CONFIRMS: no method, path, or header variant reaches the pipeline list or the funnel without the token', async () => {
    const names = ['Probe pipeline'];
    const attempts: Array<[string, string, Record<string, string | undefined>]> = [
      ['GET', '/api/capture/pipelines', {}],
      ['GET', '/api/capture/pipelines', { authorization: 'Bearer ' }],
      ['GET', '/api/capture/pipelines', { authorization: 'bearer cap_x' }],
      ['GET', '/api/capture/pipelines', { authorization: `Basic ${token}` }],
      ['HEAD', '/api/capture/pipelines', {}],
      ['POST', '/api/capture/pipelines', {}],
      ['GET', '/api/capture/pipelines/', {}],
      ['GET', '/API/CAPTURE/PIPELINES', {}],
      ['GET', '//api/capture/pipelines', {}],
      ['POST', '/api/capture/funnel', {}],
      ['POST', '/api/capture/funnel/', {}],
      ['GET', '/api/capture/funnel', {}],
    ];
    const before = snapshot();
    for (const [method, url, headers] of attempts) {
      const r = await send(method, url, method === 'POST' ? { source: 'linkedin', url: URL_ADA, pipelineId: primary.id } : undefined, headers);
      expect([401, 404, 405], `${method} ${url} ${JSON.stringify(headers)} -> ${r.status}`).toContain(r.status);
      for (const name of names) expect(r.raw).not.toContain(name);
    }
    expect(snapshot()).toEqual(before);
  });

  it('CONFIRMS: a web page origin or a foreign Host cannot drive the funnel even with the token', async () => {
    const before = snapshot();
    const body = { source: 'linkedin', url: URL_ADA, pipelineId: primary.id };
    expect((await send('POST', '/api/capture/funnel', body, { authorization: `Bearer ${token}`, origin: 'https://evil.example' })).status).toBe(403);
    const foreignHost = await app.inject({ method: 'POST', url: '/api/capture/funnel', headers: { host: 'evil.example', authorization: `Bearer ${token}` }, payload: body });
    expect(foreignHost.statusCode).toBe(403);
    expect(snapshot()).toEqual(before);
  });

  it('CONFIRMS: the pipeline list is ids and names only and never carries another workspace or a stageless pipeline', async () => {
    addPipeline('Foreign probe pipeline', 1, insertSecondWorkspace(env.db));
    addPipeline('Stageless probe pipeline', 0);
    const r = await send('GET', '/api/capture/pipelines');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body!)).toEqual(['pipelines']);
    expect(r.raw).not.toContain('Foreign probe');
    expect(r.raw).not.toContain('Stageless probe');
    for (const p of r.body!.pipelines) expect(Object.keys(p).sort()).toEqual(['id', 'name']);
  });

  it('CONFIRMS: the pipeline list is read only: no audit row, no version bump, no event', async () => {
    const events: unknown[] = [];
    const off = env.bus.subscribe((e) => events.push(e));
    const before = snapshot();
    await send('GET', '/api/capture/pipelines');
    off();
    expect(snapshot()).toEqual(before);
    expect(events).toEqual([]);
  });
});

describe('refusals write nothing and echo nothing', () => {
  it('CONFIRMS: every refusal leaves audit rows, deals, activities, versions and lifecycle untouched', async () => {
    const foreign = addPipeline('Foreign secret pipeline name', 1, insertSecondWorkspace(env.db));
    const stageless = addPipeline('Stageless', 0);
    const refusals: Array<[string, unknown, number]> = [
      ['no person', { source: 'linkedin', url: 'https://www.linkedin.com/in/probe-nobody', pipelineId: primary.id }, 404],
      ['unknown pipeline', { source: 'linkedin', url: URL_ADA, pipelineId: 'pip_nope' }, 404],
      ['foreign pipeline', { source: 'linkedin', url: URL_ADA, pipelineId: foreign.id }, 404],
      ['stageless pipeline', { source: 'linkedin', url: URL_ADA, pipelineId: stageless.id }, 404],
      ['bad linkedin url', { source: 'linkedin', url: 'https://www.linkedin.com/company/acme', pipelineId: primary.id }, 400],
      ['reserved x path', { source: 'x', url: 'https://x.com/home', pipelineId: primary.id }, 400],
      ['extra key', { source: 'linkedin', url: URL_ADA, pipelineId: primary.id, personId: adaId }, 400],
      ['numeric pipeline id', { source: 'linkedin', url: URL_ADA, pipelineId: 7 }, 400],
      ['null pipeline id', { source: 'linkedin', url: URL_ADA, pipelineId: null }, 400],
      ['blank pipeline id', { source: 'linkedin', url: URL_ADA, pipelineId: '   ' }, 400],
      ['101 char pipeline id', { source: 'linkedin', url: URL_ADA, pipelineId: 'p'.repeat(101) }, 400],
      ['bad source', { source: 'facebook', url: URL_ADA, pipelineId: primary.id }, 400],
    ];
    for (const [label, payload, status] of refusals) {
      const before = snapshot();
      const r = await funnel(payload);
      expect(r.status, label).toBe(status);
      expect(snapshot(), label).toEqual(before);
      expect(r.raw, label).not.toContain('Foreign secret');
      expect(r.raw, label).not.toContain('Probe Ada');
      expect(r.raw, label).not.toContain(adaId);
    }
  });

  it('CONFIRMS: SQL meta characters and the 100 character boundary in pipelineId are just an unknown id, and are not echoed', async () => {
    for (const id of ["' OR 1=1 --", "x'; DROP TABLE opportunity; --", '%', 'p'.repeat(100), `${primary.id}\u0000`]) {
      const before = snapshot();
      const r = await funnel({ source: 'linkedin', url: URL_ADA, pipelineId: id });
      expect(r.status, id).toBe(404);
      expect(r.body!.error.message).toBe('This pipeline no longer exists. Close the panel and open it again.');
      expect(r.raw).not.toContain('DROP TABLE');
      expect(snapshot()).toEqual(before);
    }
    expect(count('SELECT COUNT(*) AS n FROM opportunity')).toBeGreaterThanOrEqual(0);
  });

  it('ACCEPTED: the funnel schema allows 100 character pipeline ids but the deal create schema stops at 64; generated ids are short, so the gap is unreachable', async () => {
    // A hand inserted 100 character pipeline id answers 400 "at most 64" from the opportunity schema instead of 201.
    // Real ids are prefix plus a short random tail, so only a database written outside the action service could hit it.
    // A 64 character id is the longest that works end to end.
    const long = 'q'.repeat(64);
    env.db.prepare('INSERT INTO pipeline (id, created_at, workspace_id, name) VALUES (?, ?, ?, ?)').run(long, env.ctx.now(), env.workspaceId, 'Boundary');
    env.db.prepare('INSERT INTO stage (id, created_at, pipeline_id, name, seq) VALUES (?, ?, ?, ?, ?)').run('stg_boundary', env.ctx.now(), long, 'S1', 1);
    const made = await capture({ source: 'x', url: 'https://x.com/probe_boundary', name: 'Boundary Person' });
    const r = await funnel({ source: 'x', url: 'https://x.com/probe_boundary', pipelineId: ` ${long} ` });
    expect(r.status).toBe(201);
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', made.body!.person.id)).toBe(1);
  });
});

describe('placement', () => {
  it('CONFIRMS: concurrent identical funnel requests produce exactly one deal', async () => {
    const target = addPipeline('Race pipeline');
    const made = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-race', name: 'Race Runner' });
    const replies = await Promise.all(Array.from({ length: 6 }, () => funnel({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-race', pipelineId: target.id })));
    expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 409 && r.body!.error.code === 'already_in_funnel')).toHaveLength(5);
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', made.body!.person.id)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM audit_event WHERE action = 'capture.funnel' AND entity_id = ?", made.body!.person.id)).toBe(1);
  });

  it('CONFIRMS: a capture and a funnel fired in the same instant never double create or lose the deal', async () => {
    const target = addPipeline('Same instant pipeline');
    const url = 'https://www.linkedin.com/in/probe-instant';
    const [a, b] = await Promise.all([capture({ source: 'linkedin', url, name: 'Instant Person' }), funnel({ source: 'linkedin', url, pipelineId: target.id })]);
    expect(a.status).toBe(201);
    expect([201, 404]).toContain(b.status);
    expect(count("SELECT COUNT(*) AS n FROM person WHERE linkedin_url = ?", url)).toBe(1);
    const retry = await funnel({ source: 'linkedin', url, pipelineId: target.id });
    expect([201, 409]).toContain(retry.status);
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = (SELECT id FROM person WHERE linkedin_url = ?)', url)).toBe(1);
  });

  it('CONFIRMS: the person lifecycle, version and updated_at are untouched by a funnel placement', async () => {
    const target = addPipeline('Lifecycle pipeline');
    const before = person(adaId);
    const r = await funnel({ source: 'linkedin', url: URL_ADA, pipelineId: target.id });
    expect(r.status).toBe(201);
    const after = person(adaId);
    expect([after.lifecycle, after.version, after.updated_at]).toEqual([before.lifecycle, before.version, before.updated_at]);
    expect(Object.keys(r.body!).sort()).toEqual(['ok', 'person', 'pipeline']);
  });

  it('CONFIRMS: capture, merge the profile owner away, then funnel by the old URL answers 404 or the survivor, never a dangling deal', async () => {
    const target = addPipeline('Merge pipeline');
    const urlLoser = 'https://www.linkedin.com/in/probe-loser';
    const winner = (await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-winner', name: 'Merge Winner' })).body!.person.id as string;
    const loser = (await capture({ source: 'linkedin', url: urlLoser, name: 'Merge Loser' })).body!.person.id as string;
    mergePeople(env.ctx, winner, { otherId: loser, expectedVersion: person(winner).version, otherExpectedVersion: person(loser).version });
    expect(env.db.prepare('SELECT 1 FROM person WHERE id = ?').get(loser)).toBeUndefined();
    const r = await funnel({ source: 'linkedin', url: urlLoser, pipelineId: target.id });
    expect([201, 404]).toContain(r.status);
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', loser)).toBe(0);
    if (r.status === 201) expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', winner)).toBe(1);
  });

  it('ACCEPTED: a deal name cut at 200 UTF-16 units can split a surrogate pair (the web control cuts the same way)', async () => {
    // Direct column writes bypass the 100 character name limits, so the cut lands inside an emoji: a lone surrogate.
    // Same slice as the web app's AddToFunnel, and SQLite stores it replaced, so it is cosmetic, not a refusal.
    const target = addPipeline('Emoji pipeline');
    const made = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-emoji', name: 'Emoji Person' });
    env.db.prepare('UPDATE person SET first_name = ?, last_name = ? WHERE id = ?').run('C'.repeat(150), `${'D'.repeat(49)}\u{1F600}`, made.body!.person.id);
    const r = await funnel({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-emoji', pipelineId: target.id });
    expect(r.status).toBe(201);
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', made.body!.person.id)).toBe(1);
  });
});

describe('birthday fill-in', () => {
  const claims = (id: string) => count("SELECT COUNT(*) AS n FROM field_claim WHERE entity_id = ? AND field = 'birthday'", id);

  it('CONFIRMS: a birthday claim with an empty column blocks the fill, and a typed column without a claim blocks it too', async () => {
    const a = (await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-claim', name: 'Claim Only' })).body!.person.id as string;
    env.db.prepare("INSERT INTO field_claim (id, created_at, workspace_id, entity_type, entity_id, field, value, source_type, observed_at, status) VALUES (?, ?, ?, 'person', ?, 'birthday', '01-01', 'manual', ?, 'human_confirmed')").run('clm_probe_bd', env.ctx.now(), env.workspaceId, a, env.ctx.now());
    const r1 = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-claim', name: 'Claim Only', birthday: '02-02' });
    expect(r1.body!.added).toEqual([]);
    expect(person(a).birthday).toBeNull();
    expect(claims(a)).toBe(1);

    const b = (await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-column', name: 'Column Only' })).body!.person.id as string;
    env.db.prepare('UPDATE person SET birthday = ? WHERE id = ?').run('03-03', b);
    const r2 = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-column', name: 'Column Only', birthday: '04-04' });
    expect(r2.body!.added).toEqual([]);
    expect(person(b).birthday).toBe('03-03');
    expect(claims(b)).toBe(0);
  });

  it('CONFIRMS: a whitespace only birthday column counts as empty and is filled, and added names exactly the fields written', async () => {
    const c = (await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-blank', name: 'Blank Column' })).body!.person.id as string;
    env.db.prepare("UPDATE person SET birthday = '  ' WHERE id = ?").run(c);
    const r = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-blank', name: 'Blank Column', birthday: '05-05', headline: 'Chef' });
    expect(r.body!.added).toEqual(['title', 'birthday']);
    expect(person(c).birthday).toBe('05-05');
    expect(person(c).title).toBe('Chef');
    expect(claims(c)).toBe(1);
  });

  it('ACCEPTED: an invalid birthday on a recapture refuses the whole request even though the person exists (contract: refuse like a digitless phone)', async () => {
    // The extension only sends the server shape, so this guards a spelling the extension never produces. It matches the
    // documented phone behavior and writes nothing, so the user sees an error instead of a silent partial fill.
    const d = (await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-recapture', name: 'Recapture' })).body!.person.id as string;
    const before = snapshot();
    const r = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/probe-bd-recapture', name: 'Recapture', headline: 'New title', birthday: 'March 3' });
    expect(r.status).toBe(400);
    expect(snapshot()).toEqual(before);
    expect(person(d).title).toBeNull();
  });

  it('CONFIRMS: null, empty and whitespace birthday mean not sent, on create and recapture', async () => {
    for (const [i, birthday] of ([null, '', '   '] as const).entries()) {
      const r = await capture({ source: 'linkedin', url: `https://www.linkedin.com/in/probe-bd-empty-${i}`, name: 'Empty Birthday', birthday });
      expect(r.status).toBe(201);
      expect(person(r.body!.person.id).birthday).toBeNull();
      expect(claims(r.body!.person.id)).toBe(0);
    }
  });

  it('CONFIRMS: the server accepts 02-29 without a year and a leap year date, and refuses the impossible ones', async () => {
    const ok = ['02-29', '2000-02-29', '1900-01-01', '2024-12-31'];
    const bad = ['2023-02-29', '1900-02-29', '04-31', '00-10', '13-01', '2000-00-10'];
    for (const [i, birthday] of ok.entries()) expect((await capture({ source: 'x', url: `https://x.com/probe_ok_${i}`, name: 'Ok', birthday })).status, birthday).toBe(201);
    for (const [i, birthday] of bad.entries()) expect((await capture({ source: 'x', url: `https://x.com/probe_bad_${i}`, name: 'Bad', birthday })).status, birthday).toBe(400);
  });

  it('CONFIRMS: years 0000 to 0099 are refused by the server (Date.UTC maps them to 1900 to 1999), the input the extension must never send', async () => {
    for (const [i, birthday] of ['0000-01-01', '0001-05-04', '0050-05-04', '0099-12-31', '0000-02-29'].entries()) {
      const r = await capture({ source: 'x', url: `https://x.com/probe_year_${i}`, name: 'Year', birthday });
      expect(r.status, birthday).toBe(400);
    }
    expect((await capture({ source: 'x', url: 'https://x.com/probe_year_ok', name: 'Year', birthday: '0100-05-04' })).status).toBe(201);
  });
});
