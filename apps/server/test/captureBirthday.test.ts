import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import { createTestEnvironment } from './helpers.js';

const env = createTestEnvironment();
let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  app = buildApp({ db: env.db, bus: env.bus, databasePath: env.databasePath, logLevel: 'silent', now: env.ctx.now });
  await app.ready();
  const t = await app.inject({ method: 'POST', url: '/api/capture/token', headers: { host: 'localhost:4720' } });
  token = t.json().token as string;
});

afterAll(async () => {
  await app.close();
  env.cleanup();
});

async function capture(payload: unknown) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/capture',
    headers: { host: 'localhost:4720', authorization: `Bearer ${token}` },
    payload: payload as object,
  });
  return { status: r.statusCode, body: r.json() as Record<string, any> };
}
const person = (id: string) => env.db.prepare('SELECT * FROM person WHERE id = ?').get(id) as Record<string, any>;
const birthdayClaims = (id: string) =>
  env.db.prepare("SELECT value, source_type AS sourceType, extraction_method AS method FROM field_claim WHERE entity_id = ? AND field = 'birthday'").all(id) as Record<string, any>[];

describe('capture birthday', () => {
  it.each([
    ['MM-DD', '03-14'],
    ['YYYY-MM-DD', '1990-03-14'],
  ])('stores a %s birthday to the column and a claim on create', async (_label, birthday) => {
    const { status, body } = await capture({ source: 'linkedin', url: `https://www.linkedin.com/in/bd-${birthday}`, name: 'Birthday New', birthday });
    expect(status).toBe(201);
    expect(person(body.person.id).birthday).toBe(birthday);
    expect(birthdayClaims(body.person.id)).toEqual([{ value: birthday, sourceType: 'extension', method: 'extension:linkedin' }]);
  });

  it.each(['3/14', '1990-13-01', '2023-02-29', 'March 14'])('refuses the spelling %s with the birthday message', async (birthday) => {
    const { status, body } = await capture({ source: 'linkedin', url: 'https://www.linkedin.com/in/bd-bad', name: 'Bad Birthday', birthday });
    expect(status).toBe(400);
    expect(body.error.message).toContain('Birthday must be YYYY-MM-DD or MM-DD');
    expect(env.db.prepare("SELECT 1 FROM person WHERE linkedin_url = 'https://www.linkedin.com/in/bd-bad'").get()).toBeUndefined();
  });

  it('fills an empty birthday on recapture and reports it in added', async () => {
    const first = await capture({ source: 'x', url: 'https://x.com/BdFill', name: 'Bd Fill' });
    expect(person(first.body.person.id).birthday).toBeNull();
    const { status, body } = await capture({ source: 'x', url: 'https://x.com/bdfill', name: 'Bd Fill', birthday: '07-04' });
    expect(status).toBe(200);
    expect(body.added).toEqual(['birthday']);
    expect(person(first.body.person.id).birthday).toBe('07-04');
    expect(birthdayClaims(first.body.person.id)).toHaveLength(1);
    const again = await capture({ source: 'x', url: 'https://x.com/BdFill', name: 'Bd Fill', birthday: '08-09' });
    expect(again.body.added).toEqual([]);
    expect(person(first.body.person.id).birthday).toBe('07-04');
  });

  it('leaves an existing birthday untouched and out of added', async () => {
    const first = await capture({ source: 'x', url: 'https://x.com/BdKeep', name: 'Bd Keep' });
    env.db.prepare("UPDATE person SET birthday = '1980-01-02' WHERE id = ?").run(first.body.person.id);
    const { body } = await capture({ source: 'x', url: 'https://x.com/BdKeep', name: 'Bd Keep', birthday: '05-06' });
    expect(body.added).toEqual([]);
    expect(person(first.body.person.id).birthday).toBe('1980-01-02');
    expect(birthdayClaims(first.body.person.id)).toHaveLength(0);
  });

  it('does not fill when a claim exists even though the column is empty', async () => {
    const first = await capture({ source: 'x', url: 'https://x.com/BdClaim', name: 'Bd Claim', birthday: '02-03' });
    env.db.prepare('UPDATE person SET birthday = NULL WHERE id = ?').run(first.body.person.id);
    const { body } = await capture({ source: 'x', url: 'https://x.com/BdClaim', name: 'Bd Claim', birthday: '05-06' });
    expect(body.added).toEqual([]);
    expect(person(first.body.person.id).birthday).toBeNull();
  });
});
