import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import { AppError, validationError } from '../errors.js';
import { readSettings } from '../qualification/config.js';
import { splitName } from './apifyMapping.js';
import { type ActionContext, emitRecord, mutate, parseInput, type Tx } from './context.js';
import { normalizePhone, normalizeWebsite, phoneMessage } from './contactFields.js';
import { createActivityIn, createFieldClaimIn, createOpportunityIn, createPersonIn, parseOpportunityInput } from './crud.js';
import { birthdayField } from './entities.js';
import {
  canonicalPersonLinkedinUrl,
  linkedinProfileUrlMessage,
  normalizeXProfileUrl,
  type XProfile,
  xProfileUrlMessage,
} from './profileUrls.js';

// Capture token

interface CaptureSettings {
  tokenHash: string;
  createdAt: string;
}

const tokenHashPattern = /^[0-9a-f]{64}$/;

function readCapture(db: Db, workspaceId: string): CaptureSettings | null {
  const saved = readSettings(db, workspaceId).capture;
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return null;
  const { tokenHash, createdAt } = saved as Record<string, unknown>;
  if (typeof tokenHash !== 'string' || !tokenHashPattern.test(tokenHash) || typeof createdAt !== 'string') return null;
  return { tokenHash, createdAt };
}

function writeCaptureIn(tx: Tx, capture: CaptureSettings | null): void {
  const settings = { ...readSettings(tx.db, tx.workspaceId) };
  if (capture === null) delete settings.capture;
  else settings.capture = capture;
  tx.db.prepare('UPDATE workspace SET settings = ? WHERE id = ?').run(JSON.stringify(settings), tx.workspaceId);
}

const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export function getCaptureSettings(ctx: Pick<ActionContext, 'db' | 'workspaceId'>): { configured: boolean; createdAt: string | null } {
  const capture = readCapture(ctx.db, ctx.workspaceId);
  return { configured: capture !== null, createdAt: capture ? capture.createdAt : null };
}

// Creates the token, or replaces it. The plaintext leaves the server once, in this return value.
export function generateCaptureToken(ctx: ActionContext): { token: string; createdAt: string } {
  const token = `cap_${randomBytes(32).toString('base64url')}`;
  return mutate(ctx, (tx) => {
    const createdAt = tx.now();
    const rotated = readCapture(tx.db, tx.workspaceId) !== null;
    writeCaptureIn(tx, { tokenHash: hashToken(token), createdAt });
    tx.audit('capture.token_generate', 'workspace', tx.workspaceId, { rotated });
    emitRecord(tx, 'capture_settings', tx.workspaceId);
    return { token, createdAt };
  });
}

export function removeCaptureToken(ctx: ActionContext): void {
  mutate(ctx, (tx) => {
    if (readCapture(tx.db, tx.workspaceId) === null) return;
    writeCaptureIn(tx, null);
    tx.audit('capture.token_remove', 'workspace', tx.workspaceId, {});
    emitRecord(tx, 'capture_settings', tx.workspaceId);
  });
}

// "Bearer <token>" with a case insensitive scheme. Anything else gives null.
export function bearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^bearer[ \t]+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

const unauthorizedMessage = 'A valid capture token is required. Copy it from Settings into the extension options.';

export function verifyCaptureToken(db: Db, workspaceId: string, presented: string | null | undefined): void {
  const capture = readCapture(db, workspaceId);
  if (!capture) {
    throw new AppError('unauthorized', 'No capture token is set up. Generate one in Settings first.');
  }
  if (!presented) throw new AppError('unauthorized', unauthorizedMessage);
  // Both sides are SHA-256 digests, so the buffers always have the same length.
  const given = Buffer.from(hashToken(presented), 'hex');
  const stored = Buffer.from(capture.tokenHash, 'hex');
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    throw new AppError('unauthorized', unauthorizedMessage);
  }
}

// URL canonicalization

export const linkedinCaptureUrlMessage = linkedinProfileUrlMessage;
export const xCaptureUrlMessage = xProfileUrlMessage;

// Kept here for the callers that import it from capture.
export { normalizeXProfileUrl, type XProfile };

// Capture

// Captured text is third party page content. Control characters, bidirectional overrides, and zero
// width characters are stripped before validation: they would otherwise survive into claims, notes,
// and the FTS index (whose contract assumes stored text never contains NUL). Printable text, however
// hostile looking, is kept verbatim; it is data everywhere it is read.
const invisibleChars = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

function scrubbed(keepLineBreaks: boolean) {
  return (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const flattened = keepLineBreaks ? value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ') : value.replace(/[\r\n\t]+/g, ' ');
    return flattened.replace(invisibleChars, '');
  };
}

// The same scrub for a single line value that arrives from outside capture, such as an enrichment suggestion.
export function scrubCapturedLine(value: string): string {
  return (scrubbed(false)(value) as string).trim();
}

const scrubbedText = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(scrubbed(false), schema);

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value === undefined || value === '' ? undefined : value));

const optionalEmail = z
  .string()
  .trim()
  .max(254)
  .optional()
  .refine((value) => value === undefined || value === '' || z.string().email().safeParse(value).success, {
    message: 'Enter a valid email address',
  })
  .transform((value) => (value === undefined || value === '' ? undefined : value.toLowerCase()));

const lookupSchema = z
  .object({
    source: z.enum(['linkedin', 'x']),
    url: scrubbedText(z.string().trim().min(1).max(500)),
  })
  .strict();

const captureSchema = z
  .object({
    source: z.enum(['linkedin', 'x']),
    url: scrubbedText(z.string().trim().min(1).max(500)),
    // A name that is only invisible characters scrubs down to nothing and fails min(1).
    name: scrubbedText(z.string().trim().min(1, 'The name is empty once invisible characters are removed.').max(200)),
    headline: scrubbedText(optionalText(200)),
    company: scrubbedText(optionalText(200)),
    location: scrubbedText(optionalText(200)),
    handle: scrubbedText(optionalText(30)),
    bio: z.preprocess(scrubbed(true), optionalText(2000)),
    website: scrubbedText(
      optionalText(500).transform((value) => {
        if (value === undefined) return undefined;
        // A scraped value that is not a usable URL is dropped, never a reason to fail the whole capture:
        // the capture degrades, the way the extension itself drops a scraped non-email before sending.
        const website = normalizeWebsite(value);
        return website === undefined || website === null ? undefined : website;
      }),
    ),
    email: scrubbedText(optionalEmail),
    phone: scrubbedText(
      optionalText(40).refine((value) => value === undefined || normalizePhone(value) !== undefined, {
        message: phoneMessage.replace(/\.$/, ''),
      }),
    ),
    // The person field's own rule; an empty string means not sent.
    birthday: scrubbedText(birthdayField.optional().transform((value) => value ?? undefined)),
  })
  .strict();

export interface CaptureResult {
  outcome: 'created' | 'existing';
  person: { id: string; name: string };
  // Existing outcome only: the field keys the recapture filled in ([] when nothing was missing).
  added?: string[];
}

// The canonical profile URL of the captured profile. It is the value the person's column and claim hold, and
// the value the dedupe matches the column against.
function canonicalize(source: 'linkedin' | 'x', url: string): string {
  if (source === 'linkedin') {
    const canonicalUrl = canonicalPersonLinkedinUrl(url);
    if (!canonicalUrl) throw validationError(linkedinCaptureUrlMessage);
    return canonicalUrl;
  }
  const profile = normalizeXProfileUrl(url);
  if (!profile) throw validationError(xCaptureUrlMessage);
  return profile.url;
}

const personName = (first: string, last: string): string => `${first} ${last}`.trim();

function summarize(tx: Pick<Tx, 'db' | 'workspaceId'>, id: string): CaptureResult['person'] {
  const row = tx.db
    .prepare('SELECT first_name AS first, last_name AS last FROM person WHERE id = ? AND workspace_id = ?')
    .get(id, tx.workspaceId) as { first: string; last: string | null };
  return { id, name: personName(row.first, row.last ?? '') };
}

// The profile URL columns are indexed, so a URL hit is an equality lookup on the canonical string. The x_url column
// compares without regard to case, because X handles are case insensitive.
function findExistingPerson(
  tx: Pick<Tx, 'db' | 'workspaceId'>,
  source: 'linkedin' | 'x',
  canonicalUrl: string,
  email: string | undefined,
): { id: string; via: 'url' | 'email' } | null {
  const column = source === 'linkedin' ? 'linkedin_url' : 'x_url';
  const byUrl = tx.db
    .prepare(`SELECT id FROM person WHERE workspace_id = ? AND ${column} = ? ORDER BY created_at, id LIMIT 1`)
    .get(tx.workspaceId, canonicalUrl) as { id: string } | undefined;
  if (byUrl) return { id: byUrl.id, via: 'url' };
  if (email) {
    const row = tx.db
      .prepare('SELECT id FROM person WHERE workspace_id = ? AND lower(email) = ?')
      .get(tx.workspaceId, email.toLowerCase()) as { id: string } | undefined;
    if (row) return { id: row.id, via: 'email' };
  }
  return null;
}

const emptyColumn = (value: string | null | undefined): boolean => value === null || value === undefined || value.trim() === '';

// The fill-in rule for an existing person: a field from the capture is written only when the person has no claim
// for it AND, for the column backed fields, the column is empty too. Nothing the person already has is changed, and
// name is never touched. Returns the keys actually written, [] when nothing was missing (and then nothing at all
// was written). The claim writes carry the claim.create audit rows and the record_updated frame; the column
// updates share one version bump.
function fillExisting(
  tx: Tx,
  personId: string,
  source: 'linkedin' | 'x',
  canonical: string,
  data: z.output<typeof captureSchema>,
): string[] {
  const row = tx.db
    .prepare('SELECT title, location, email, phone, website, birthday, linkedin_url AS linkedinUrl, x_url AS xUrl FROM person WHERE id = ? AND workspace_id = ?')
    .get(personId, tx.workspaceId) as { title: string | null; location: string | null; email: string | null; phone: string | null; website: string | null; birthday: string | null; linkedinUrl: string | null; xUrl: string | null };
  const hasClaim = (field: string): boolean =>
    tx.db
      .prepare(`SELECT 1 FROM field_claim WHERE workspace_id = ? AND entity_type = 'person' AND entity_id = ? AND field = ? LIMIT 1`)
      .get(tx.workspaceId, personId, field) !== undefined;

  let email = data.email;
  if (email) {
    const other = tx.db
      .prepare('SELECT 1 FROM person WHERE workspace_id = ? AND id <> ? AND lower(email) = ? LIMIT 1')
      .get(tx.workspaceId, personId, email.toLowerCase());
    if (other) email = undefined;
  }
  const urlColumn = source === 'linkedin' ? 'linkedin_url' : 'x_url';
  const urlField = source === 'linkedin' ? 'linkedinUrl' : 'xUrl';

  // key, claim field, value, column (null for claim only fields), column currently empty
  const candidates: { key: string; field: string; value: string | undefined; column: string | null; columnEmpty: boolean }[] = [
    { key: 'title', field: 'title', value: data.headline, column: 'title', columnEmpty: emptyColumn(row.title) },
    { key: 'location', field: 'location', value: data.location, column: 'location', columnEmpty: emptyColumn(row.location) },
    { key: 'email', field: 'email', value: email, column: 'email', columnEmpty: emptyColumn(row.email) },
    { key: 'website', field: 'website', value: data.website, column: 'website', columnEmpty: emptyColumn(row.website) },
    { key: 'company', field: 'company', value: data.company, column: null, columnEmpty: true },
    { key: 'phone', field: 'phone', value: data.phone, column: 'phone', columnEmpty: emptyColumn(row.phone) },
    { key: 'birthday', field: 'birthday', value: data.birthday, column: 'birthday', columnEmpty: emptyColumn(row.birthday) },
    {
      key: 'profileUrl',
      field: urlField,
      value: canonical,
      column: urlColumn,
      columnEmpty: emptyColumn(source === 'linkedin' ? row.linkedinUrl : row.xUrl),
    },
  ];
  const fills = candidates.filter((c) => c.value && c.columnEmpty && !hasClaim(c.field));
  if (fills.length === 0) return [];

  const columns = fills.filter((c) => c.column !== null);
  if (columns.length > 0) {
    const sets = columns.map((c) => `${c.column} = ?`).join(', ');
    tx.db
      .prepare(`UPDATE person SET ${sets}, version = version + 1, updated_at = ? WHERE id = ? AND workspace_id = ?`)
      .run(...columns.map((c) => c.value as string), tx.now(), personId, tx.workspaceId);
  } else {
    tx.db
      .prepare('UPDATE person SET version = version + 1, updated_at = ? WHERE id = ? AND workspace_id = ?')
      .run(tx.now(), personId, tx.workspaceId);
  }
  const observedAt = tx.now();
  // Each claim write emits a record_updated frame; the fill is one change to the person, so one frame leaves.
  let framed = false;
  const once: Tx = {
    ...tx,
    emit: (event) => {
      if (event.type === 'record_updated') {
        if (framed) return;
        framed = true;
      }
      tx.emit(event);
    },
  };
  for (const c of fills) {
    createFieldClaimIn(once, {
      entityType: 'person',
      entityId: personId,
      field: c.field,
      value: c.value as string,
      sourceUrl: canonical,
      sourceType: 'extension',
      observedAt,
      status: 'imported',
      extractionMethod: `extension:${source}`,
    });
  }
  const keys = fills.map((c) => c.key);
  tx.audit('capture.update', 'person', personId, { fields: keys });
  return keys;
}

// One profile from the browser extension. The match runs in the same transaction as the create, so two
// quick clicks cannot both create the person. No organization is created: a company string is a claim only.
export function capturePerson(ctx: ActionContext, input: unknown): CaptureResult {
  const data = parseInput(captureSchema, input);
  const canonical = canonicalize(data.source, data.url);
  return mutate(ctx, (tx): CaptureResult => {
    const existing = findExistingPerson(tx, data.source, canonical, data.email);
    if (existing) {
      const added = fillExisting(tx, existing.id, data.source, canonical, data);
      return { outcome: 'existing', person: summarize(tx, existing.id), added };
    }

    const split = splitName(data.name);
    const person = createPersonIn(tx, {
      firstName: split.firstName,
      lastName: split.lastName,
      email: data.email ?? null,
      title: data.headline ?? null,
      organizationId: null,
      location: data.location ?? null,
      phone: data.phone ?? null,
      website: data.website ?? null,
      birthday: data.birthday ?? null,
      ...(data.source === 'linkedin' ? { linkedinUrl: canonical } : { xUrl: canonical }),
      tags: ['captured', data.source],
      nextActionAt: null,
    });
    const observedAt = tx.now();
    const method = `extension:${data.source}`;
    const claims: [string, string | undefined][] = [
      ['name', data.name],
      ['title', data.headline],
      ['company', data.company],
      ['location', data.location],
      ['email', data.email],
      ['website', data.website],
      ['phone', data.phone],
      ['birthday', data.birthday],
      [data.source === 'linkedin' ? 'linkedinUrl' : 'xUrl', canonical],
    ];
    for (const [field, value] of claims) {
      if (!value) continue;
      createFieldClaimIn(tx, {
        entityType: 'person',
        entityId: person.id,
        field,
        value,
        sourceUrl: canonical,
        sourceType: 'extension',
        observedAt,
        status: 'imported',
        extractionMethod: method,
      });
    }
    const label = data.source === 'linkedin' ? 'LinkedIn' : 'X';
    const lead = `Captured from ${label} ${canonical}.`;
    createActivityIn(tx, {
      entityType: 'person',
      entityId: person.id,
      kind: 'note',
      body: data.bio ? `${lead}\n\n${data.bio}` : lead,
    });
    tx.audit('capture.person', 'person', person.id, { source: data.source, url: canonical });
    emitRecord(tx, 'person', person.id);
    return { outcome: 'created', person: { id: person.id, name: personName(person.firstName, person.lastName) } };
  });
}

// A boolean and nothing else: the button needs no more, so the matched person's fields stay in the app.
export interface LookupResult {
  exists: boolean;
}

// Whether a profile is already in the CRM. Read only: no transaction, no audit event, no event. Email is
// unknown at lookup time, so only a saved profile URL claim can match.
export function lookupCapture(ctx: Pick<ActionContext, 'db' | 'workspaceId'>, input: unknown): LookupResult {
  const data = parseInput(lookupSchema, input);
  const canonical = canonicalize(data.source, data.url);
  return { exists: findExistingPerson(ctx, data.source, canonical, undefined) !== null };
}

// A note typed in the extension's capture panel. Same URL rules as capture; the note is scrubbed like every captured
// field but keeps its line breaks. A note that is empty once invisible characters are gone fails min(1).
const noteSchema = z
  .object({
    source: z.enum(['linkedin', 'x']),
    url: scrubbedText(z.string().trim().min(1).max(500)),
    note: z.preprocess(
      scrubbed(true),
      z.string().trim().min(1, 'The note is empty once invisible characters are removed.').max(2000, 'A note can be at most 2,000 characters.'),
    ),
  })
  .strict();

export interface CaptureNoteResult {
  ok: true;
  person: { name: string };
}

// Appends one note to the person the profile resolves to (profile columns only, no email). The reply carries the
// name and nothing else, so the token still reads no record fields. The audit row holds the length, never the text.
export function captureNote(ctx: ActionContext, input: unknown): CaptureNoteResult {
  const data = parseInput(noteSchema, input);
  const canonical = canonicalize(data.source, data.url);
  return mutate(ctx, (tx): CaptureNoteResult => {
    const existing = findExistingPerson(tx, data.source, canonical, undefined);
    if (!existing) throw new AppError('not_found', 'No one in the CRM matches this profile. Capture it first.');
    createActivityIn(tx, { entityType: 'person', entityId: existing.id, kind: 'note', body: data.note });
    tx.audit('capture.note', 'person', existing.id, { length: data.note.length });
    return { ok: true, person: { name: summarize(tx, existing.id).name } };
  });
}

// Place a person in a pipeline from the capture panel.
const funnelSchema = z
  .object({
    source: z.enum(['linkedin', 'x']),
    url: scrubbedText(z.string().trim().min(1).max(500)),
    pipelineId: z.string().trim().min(1).max(100),
  })
  .strict();

export interface CaptureFunnelResult {
  ok: true;
  person: { name: string };
  pipeline: { name: string };
}

const pipelineGoneMessage = 'This pipeline no longer exists. Close the panel and open it again.';

// Creates one deal for the person the profile resolves to, in the pipeline's first stage, through the standard
// opportunity create machinery inside this one transaction. An open deal in the same pipeline refuses the request.
export function captureFunnel(ctx: ActionContext, input: unknown): CaptureFunnelResult {
  const data = parseInput(funnelSchema, input);
  const canonical = canonicalize(data.source, data.url);
  return mutate(ctx, (tx): CaptureFunnelResult => {
    const existing = findExistingPerson(tx, data.source, canonical, undefined);
    if (!existing) throw new AppError('not_found', 'No one in the CRM matches this profile. Capture it first.');
    const pipeline = tx.db
      .prepare('SELECT id, name FROM pipeline WHERE workspace_id = ? AND id = ?')
      .get(tx.workspaceId, data.pipelineId) as { id: string; name: string } | undefined;
    const first = pipeline
      ? (tx.db.prepare('SELECT id FROM stage WHERE pipeline_id = ? ORDER BY seq, id LIMIT 1').get(pipeline.id) as { id: string } | undefined)
      : undefined;
    if (!pipeline || !first) throw new AppError('not_found', pipelineGoneMessage);
    const open = tx.db
      .prepare("SELECT 1 FROM opportunity WHERE workspace_id = ? AND pipeline_id = ? AND person_id = ? AND status = 'open' LIMIT 1")
      .get(tx.workspaceId, pipeline.id, existing.id);
    if (open) throw new AppError('already_in_funnel', 'Already in this funnel.');
    const row = tx.db
      .prepare('SELECT first_name AS first, last_name AS last, organization_id AS organizationId FROM person WHERE id = ? AND workspace_id = ?')
      .get(existing.id, tx.workspaceId) as { first: string; last: string | null; organizationId: string | null };
    const name = personName(row.first, row.last ?? '');
    createOpportunityIn(
      tx,
      parseOpportunityInput({
        name: name.slice(0, 200),
        pipelineId: pipeline.id,
        stageId: first.id,
        personId: existing.id,
        organizationId: row.organizationId,
      }),
    );
    tx.audit('capture.funnel', 'person', existing.id, { pipelineId: pipeline.id });
    return { ok: true, person: { name }, pipeline: { name: pipeline.name } };
  });
}

// Every pipeline with at least one stage, in the order the app lists them. Ids and names only. Read only.
export function listCapturePipelines(ctx: Pick<ActionContext, 'db' | 'workspaceId'>): { pipelines: { id: string; name: string }[] } {
  const rows = ctx.db
    .prepare(
      'SELECT p.id, p.name FROM pipeline p WHERE p.workspace_id = ? AND EXISTS (SELECT 1 FROM stage s WHERE s.pipeline_id = p.id) ORDER BY p.created_at, p.id',
    )
    .all(ctx.workspaceId) as { id: string; name: string }[];
  return { pipelines: rows.map((row) => ({ id: row.id, name: row.name })) };
}
