import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import type { DomainEvent } from '../src/events.js';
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

async function send(method: 'GET' | 'POST', url: string, payload?: unknown, authorization: string | null = `Bearer ${token}`) {
  const headers: Record<string, string> = { ...host };
  if (authorization !== null) headers.authorization = authorization;
  const response = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: response.statusCode, body: response.json() as Record<string, any> };
}
const capture = (payload: unknown) => send('POST', '/api/capture', payload);
const funnel = (payload: unknown, authorization?: string | null) => send('POST', '/api/capture/funnel', payload, authorization);

const count = (sql: string, ...params: unknown[]): number => Number((env.db.prepare(sql).get(...params) as { n: number }).n);
const row = (sql: string, ...params: unknown[]) => env.db.prepare(sql).get(...params) as Record<string, any>;

let seq = 0;
function addPipeline(name: string, stages: [string, number][], workspaceId = env.workspaceId): string {
  const id = `pip_test${(seq += 1)}`;
  env.db.prepare('INSERT INTO pipeline (id, created_at, workspace_id, name) VALUES (?, ?, ?, ?)').run(id, env.ctx.now(), workspaceId, name);
  for (const [stageId, order] of stages) {
    env.db.prepare('INSERT INTO stage (id, created_at, pipeline_id, name, seq) VALUES (?, ?, ?, ?, ?)').run(stageId, env.ctx.now(), id, `Stage ${stageId}`, order);
  }
  return id;
}

describe('GET /api/capture/pipelines', () => {
  it('requires the token', async () => {
    expect((await send('GET', '/api/capture/pipelines', undefined, null)).status).toBe(401);
    expect((await send('GET', '/api/capture/pipelines', undefined, 'Bearer cap_wrong')).status).toBe(401);
  });

  it('lists only stage bearing pipelines, in the app order, with ids and names only', async () => {
    const stageless = addPipeline('Empty pipeline', []);
    const extra = addPipeline('Second pipeline', [['stg_second_a', 1]]);
    const foreign = addPipeline('Foreign pipeline', [['stg_foreign_a', 1]], insertSecondWorkspace(env.db));
    const { status, body } = await send('GET', '/api/capture/pipelines');
    expect(status).toBe(200);
    const app_ = await app.inject({ method: 'GET', url: '/api/pipelines', headers: host });
    const expected = (app_.json().items as { id: string; name: string; stages: unknown[] }[])
      .filter((p) => p.stages.length > 0)
      .map((p) => ({ id: p.id, name: p.name }));
    expect(body.pipelines).toEqual(expected);
    const ids = body.pipelines.map((p: { id: string }) => p.id);
    expect(ids).toContain(extra);
    expect(ids).not.toContain(stageless);
    expect(ids).not.toContain(foreign);
    for (const p of body.pipelines) expect(Object.keys(p).sort()).toEqual(['id', 'name']);
  });
});

describe('POST /api/capture/funnel', () => {
  const url = 'https://www.linkedin.com/in/funnel-ada';
  let personId: string;
  let pipelineId: string;
  let orgId: string;

  beforeAll(async () => {
    // Ids are chosen so the id tie break differs from insertion order: both stages share seq 1.
    pipelineId = addPipeline('Funnel pipeline', [['stg_zz_late', 2], ['stg_b_tie', 1], ['stg_a_tie', 1]]);
    const created = await capture({ source: 'linkedin', url, name: 'Funnel Ada' });
    personId = created.body.person.id;
    orgId = `org_funnel${seq}`;
    env.db.prepare('INSERT INTO organization (id, created_at, workspace_id, version, name, kind, tags, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(orgId, env.ctx.now(), env.workspaceId, 'Funnel Org', 'company', '[]', env.ctx.now());
    env.db.prepare('UPDATE person SET organization_id = ? WHERE id = ?').run(orgId, personId);
  });

  it('requires the token', async () => {
    expect((await funnel({ source: 'linkedin', url, pipelineId }, null)).status).toBe(401);
  });

  it('answers 404 when no person matches the profile', async () => {
    const { status, body } = await funnel({ source: 'linkedin', url: 'https://www.linkedin.com/in/nobody-here', pipelineId });
    expect(status).toBe(404);
    expect(body.error.code).toBe('not_found');
    expect(body.error.message).toBe('No one in the CRM matches this profile. Capture it first.');
  });

  it('answers 404 for an unknown, stageless, or foreign workspace pipeline', async () => {
    const stageless = addPipeline('No stages here', []);
    const foreign = addPipeline('Other workspace funnel', [['stg_foreign_b', 1]], insertSecondWorkspace(env.db));
    for (const id of ['pip_missing', stageless, foreign]) {
      const { status, body } = await funnel({ source: 'linkedin', url, pipelineId: id });
      expect(status).toBe(404);
      expect(body.error.code).toBe('not_found');
      expect(body.error.message).toBe('This pipeline no longer exists. Close the panel and open it again.');
    }
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', personId)).toBe(0);
  });

  it('rejects unknown keys and a missing pipeline id', async () => {
    expect((await funnel({ source: 'linkedin', url })).status).toBe(400);
    expect((await funnel({ source: 'linkedin', url, pipelineId, extra: 1 })).status).toBe(400);
  });

  it('places the person in the first stage by seq then id and writes the standard side effects', async () => {
    const events: DomainEvent[] = [];
    const unsubscribe = env.bus.subscribe((event) => events.push(event));
    const { status, body } = await funnel({ source: 'linkedin', url: `${url}/?utm=1`, pipelineId });
    unsubscribe();
    expect(status).toBe(201);
    expect(body).toEqual({ ok: true, person: { name: 'Funnel Ada' }, pipeline: { name: 'Funnel pipeline' } });
    const opp = row('SELECT * FROM opportunity WHERE person_id = ?', personId);
    expect(opp.stage_id).toBe('stg_a_tie');
    expect(opp.pipeline_id).toBe(pipelineId);
    expect(opp.organization_id).toBe(orgId);
    expect(opp.name).toBe('Funnel Ada');
    expect(opp.currency).toBe('USD');
    expect(opp.amount_target).toBeNull();
    expect(opp.status).toBe('open');
    expect(count("SELECT COUNT(*) AS n FROM audit_event WHERE action = 'opportunity.create' AND entity_id = ?", opp.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM stage_event WHERE opportunity_id = ?', opp.id)).toBe(1);
    expect(events).toContainEqual({ type: 'record_updated', entityType: 'opportunity', entityId: opp.id });
    expect(row('SELECT lifecycle FROM person WHERE id = ?', personId).lifecycle).toBe('lead');
    const audit = row("SELECT detail FROM audit_event WHERE action = 'capture.funnel' AND entity_id = ?", personId);
    expect(JSON.parse(audit.detail)).toEqual({ pipelineId });
    expect(audit.detail).not.toContain('Funnel');
  });

  it('answers 409 already_in_funnel on replay and creates nothing', async () => {
    const before = count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', personId);
    const audits = count("SELECT COUNT(*) AS n FROM audit_event WHERE action = 'capture.funnel' AND entity_id = ?", personId);
    const { status, body } = await funnel({ source: 'linkedin', url, pipelineId });
    expect(status).toBe(409);
    expect(body.error.code).toBe('already_in_funnel');
    expect(body.error.message).toBe('Already in this funnel.');
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', personId)).toBe(before);
    expect(count("SELECT COUNT(*) AS n FROM audit_event WHERE action = 'capture.funnel' AND entity_id = ?", personId)).toBe(audits);
  });

  it('does not block on passed, lost, or nurture deals, but an open deal in another pipeline is fine too', async () => {
    const other = addPipeline('Status pipeline', [['stg_status_a', 1]]);
    await capture({ source: 'x', url: 'https://x.com/FunnelStatus', name: 'Status Person' });
    const id = row("SELECT id FROM person WHERE x_url = 'https://x.com/FunnelStatus'").id as string;
    for (const status of ['passed', 'lost', 'nurture']) {
      env.db
        .prepare(
          'INSERT INTO opportunity (id, created_at, workspace_id, version, name, pipeline_id, stage_id, person_id, currency, status, stage_changed_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(`opp_${status}_x`, env.ctx.now(), env.workspaceId, 'old', other, 'stg_status_a', id, 'USD', status, env.ctx.now(), env.ctx.now());
    }
    const { status, body } = await funnel({ source: 'x', url: 'https://x.com/funnelstatus', pipelineId: other });
    expect(status).toBe(201);
    expect(body.person.name).toBe('Status Person');
    expect(count('SELECT COUNT(*) AS n FROM opportunity WHERE person_id = ?', id)).toBe(4);
    // An open deal elsewhere never blocks this pipeline either.
    const again = await funnel({ source: 'x', url: 'https://x.com/funnelstatus', pipelineId });
    expect(again.status).toBe(201);
  });

  it('cuts a long display name to 200 characters', async () => {
    const made = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/long-name', name: 'Long Name' });
    env.db.prepare('UPDATE person SET first_name = ?, last_name = ? WHERE id = ?').run('C'.repeat(100), 'D'.repeat(100), made.body.person.id);
    const target = addPipeline('Long name pipeline', [['stg_long_a', 1]]);
    const { status, body } = await funnel({ source: 'linkedin', url: 'https://www.linkedin.com/in/long-name', pipelineId: target });
    expect(status).toBe(201);
    expect(body.person.name).toHaveLength(201);
    expect(row('SELECT name FROM opportunity WHERE person_id = ?', made.body.person.id).name).toBe(`${'C'.repeat(100)} ${'D'.repeat(99)}`);
  });
});
