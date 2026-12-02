// Steward-run import of accepted Exchange program submissions into AQUA's
// candidate queue. Pure logic: the network call is injected, so tests never
// touch a database.
//
// What it does: turns one accepted submission into one call of
// catalog_import_candidate (service_role only, migration 065), which wraps
// catalog_submit_candidate (058). The importing account (submitted_by) is the
// AQUA system curator; the person or Exchange actor who found the program is
// recorded separately in contributor_ref. The candidate
// lands in state "candidate". It is not an approved or published program; a
// curator still reviews it through the normal candidate flow.
import { createHash } from 'node:crypto'
import { validateCandidatePayload, validateSourceInput, OPPORTUNITY_KINDS } from '../../app/lib/catalog-promotion/schema.ts'

export const MAX_RECORDS = 50
export const MAX_NOTE = 300
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA_RE = /^[0-9a-f]{64}$/
/** The AQUA system curator (migration 065): an account that cannot sign in, used as the importing account. */
export const SYSTEM_CURATOR_ID = 'a0a0a0a0-0000-4000-8000-000000000001'
export const MAX_CONTRIBUTOR_LABEL = 200
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

// intake vertical (migration 047 vertical_hint) -> catalog payload domain
const DOMAIN_BY_VERTICAL = { tech: 'founder', university: 'education', grants: 'grants', jobs: 'jobs', unknown: 'general' }

/** 'local' for a loopback Supabase URL, otherwise 'production' (anything else is treated as production). */
export function classifyTarget(urlString) {
  let u
  try { u = new URL(String(urlString)) } catch { return { kind: 'invalid', host: null, protocol: null } }
  return { kind: LOOPBACK_HOSTS.has(u.hostname) ? 'local' : 'production', host: u.hostname, protocol: u.protocol }
}

/**
 * Decides whether a write may happen. Dry-run is the default; --apply is needed
 * to write; a non-local target also needs https, --allow-production AND the
 * target host repeated in AQUA_IMPORT_PRODUCTION_CONFIRM.
 */
export function evaluateGuards({ apply, allowProduction, env, submittedBy = SYSTEM_CURATOR_ID }) {
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || ''
  const target = classifyTarget(url)
  if (!apply) return { mode: 'dry-run', write: false, target, problems: [] }
  const problems = []
  if (target.kind === 'invalid') problems.push('SUPABASE_URL is missing or not a URL')
  if (!env.SUPABASE_SERVICE_ROLE_KEY) problems.push('SUPABASE_SERVICE_ROLE_KEY is not set')
  if (!submittedBy || !UUID_RE.test(submittedBy)) problems.push('--submitted-by (or AQUA_IMPORT_SUBMITTED_BY) must be the uuid of the importing AQUA account (default: the system curator)')
  if (target.kind === 'production') {
    if (target.protocol !== 'https:') problems.push(`target ${target.host} must use https (only loopback may use http)`)
    if (!allowProduction) problems.push(`target ${target.host} is not a local database: refusing without --allow-production`)
    else if (env.AQUA_IMPORT_PRODUCTION_CONFIRM !== target.host) problems.push(`production writes also need AQUA_IMPORT_PRODUCTION_CONFIRM set to the target host (${target.host})`)
  }
  return { mode: problems.length ? 'refused' : 'apply', write: problems.length === 0, target, problems }
}

export function parseExport(json) {
  const records = Array.isArray(json) ? json : Array.isArray(json?.records) ? json.records : null
  if (!records) throw new Error('export must be an array of records or { "records": [...] }')
  if (records.length > MAX_RECORDS) throw new Error(`export has ${records.length} records; the limit is ${MAX_RECORDS} per run`)
  return records
}

const originOf = (u) => { try { return new URL(u).origin } catch { return undefined } }
const bareHost = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, '') } catch { return null } }

/**
 * Provenance sentence kept on the candidate (source_refs note). It is
 * deterministic, so the same record always yields the same note and an
 * existing candidate can be found by it. sha256 comes first.
 */
export function provenanceNote(rec, discoveredAt) {
  return `sha256 ${rec.observed.content_sha256}; Contribution Exchange receipt ${rec.receipt_id}; submitter ${rec.submitter_actor_id}; discovered ${String(discoveredAt).slice(0, 10)}`
}

/**
 * Who actually found the candidate, kept apart from the importing account.
 * Exchange ids come from the record; an optional free-text label (--contributor)
 * is added next to them. Returns { ok, value } or { ok: false, error }.
 */
export function buildContributor(rec, label = null) {
  const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const CONTROL = /[\u0000-\u001f\u007f]/
  const lab = clean(label)
  if (lab && (lab.length > MAX_CONTRIBUTOR_LABEL || CONTROL.test(lab))) {
    return { ok: false, error: `--contributor must be plain text of at most ${MAX_CONTRIBUTOR_LABEL} characters` }
  }
  const value = { kind: lab ? 'free_text' : 'exchange', signal: 'aqua-program-discovery' }
  if (lab) value.label = lab
  for (const [k, v] of [['receipt_id', rec.receipt_id], ['actor_id', rec.submitter_actor_id], ['attempt_id', rec.attempt_id], ['handle', rec.submitter_handle]]) {
    const c = clean(v)
    if (c) {
      if (c.length > MAX_CONTRIBUTOR_LABEL || CONTROL.test(c)) return { ok: false, error: `${k} must be plain text of at most ${MAX_CONTRIBUTOR_LABEL} characters` }
      value[k] = c
    }
  }
  return { ok: true, value }
}

/** Validates one export record and builds the catalog_import_candidate arguments. */
export function buildCandidate(rec, submittedBy, contributorLabel = null) {
  const errors = []
  const need = (cond, msg) => { if (!cond) errors.push(msg) }
  if (!rec || typeof rec !== 'object') return { ok: false, errors: ['record must be an object'] }
  const idOk = (v) => typeof v === 'string' && v.length >= 3 && v.length <= 80 && /^[\w:.-]+$/.test(v)
  need(rec.decision === 'accept', 'record is not marked decision: "accept" by a steward')
  need(idOk(rec.receipt_id), 'receipt_id missing or malformed')
  need(idOk(rec.submitter_actor_id), 'submitter_actor_id missing or malformed')
  const s = rec.submission
  need(s && typeof s === 'object', 'submission missing')
  const obs = rec.observed
  need(obs && typeof obs === 'object', 'observed missing (the steward check output)')
  if (errors.length) return { ok: false, errors }
  need(SHA_RE.test(obs.content_sha256 ?? ''), 'observed.content_sha256 must be a 64-character hex digest from the steward check')
  need(!Number.isNaN(Date.parse(obs.fetched_at ?? '')), 'observed.fetched_at must be a date-time from the steward check')
  need(typeof obs.final_url === 'string' && /^https:\/\//.test(obs.final_url), 'observed.final_url must be an https URL')
  need(typeof s.name === 'string' && s.name.trim(), 'submission.name is required')
  need(typeof s.canonical_url === 'string' && s.canonical_url, 'submission.canonical_url is required')
  need(typeof s.description === 'string' && s.description.trim(), 'submission.description is required')
  need(s.classification && OPPORTUNITY_KINDS.includes(s.classification.kind), 'classification.kind is not an AQUA opportunity kind')
  const discovered = s.discovered_at || rec.decided_at
  need(typeof discovered === 'string' && !Number.isNaN(Date.parse(discovered)), 'submission.discovered_at (or decided_at as a fallback) must be a date')
  if (errors.length) return { ok: false, errors }

  const contributor = buildContributor(rec, contributorLabel)
  if (!contributor.ok) return { ok: false, errors: [contributor.error] }

  const note = provenanceNote(rec, discovered)
  if (note.length > MAX_NOTE) return { ok: false, errors: [`provenance note is ${note.length} characters; the limit is ${MAX_NOTE} (receipt or actor id too long)`] }

  const source_refs = [{ url: s.canonical_url, kind: 'program_page' }]
  if (s.supporting_source_url) source_refs.push({ url: s.supporting_source_url, kind: 'other', note })
  else source_refs[0].note = note

  const payload = {
    program: {
      name: s.name,
      organization: s.organization || s.name,
      kind: s.classification.kind,
      apply_url: s.canonical_url,
      description: s.description,
      domain: DOMAIN_BY_VERTICAL[s.classification.vertical] ?? 'general',
      ...(originOf(s.canonical_url) ? { url: originOf(s.canonical_url) } : {}),
    },
    questions: [],
    source_refs,
  }
  const v = validateCandidatePayload(payload)
  if (!v.ok) return { ok: false, errors: v.errors.map((e) => `payload.${e.path}: ${e.code}`) }
  const src = validateSourceInput({ url: s.canonical_url, capture_method: 'url_fetch' }, { curator: false })
  if (!src.ok) return { ok: false, errors: src.errors.map((e) => `source.${e.path}: ${e.code}`) }
  // final_url gets the same public-URL and secret screening, and must stay on the canonical host
  const fin = validateSourceInput({ url: obs.final_url, capture_method: 'url_fetch' }, { curator: false })
  if (!fin.ok) return { ok: false, errors: fin.errors.map((e) => `observed.final_url: ${e.code}`) }
  if (bareHost(fin.value.url) !== bareHost(src.value.url)) return { ok: false, errors: ['observed.final_url is on a different host than canonical_url'] }

  return {
    ok: true,
    note,
    args: {
      p_submitted_by: submittedBy,
      p_source: {
        url: src.value.url,
        final_url: fin.value.url,
        capture_method: 'url_fetch',
        content_sha256: obs.content_sha256,
        fetched_at: new Date(obs.fetched_at).toISOString(),
        reuse: 'unknown',
        reuse_signals: ['exchange_submission', 'steward_fetched'],
      },
      p_payload: v.value,
      p_contributor: contributor.value,
    },
    provenance: {
      receipt_id: rec.receipt_id,
      submitter_actor_id: rec.submitter_actor_id,
      contributor: contributor.value,
      discovered_at: discovered,
      source_url: s.canonical_url,
      content_sha256: obs.content_sha256,
      decided_at: rec.decided_at ?? null,
    },
    payload_sha256: createHash('sha256').update(JSON.stringify(v.value)).digest('hex'),
  }
}

/** Error an rpc/find implementation throws when the outcome is unclear (timeout, 5xx, unreadable body). */
export class AmbiguousError extends Error {}

/** Normalizes a PostgREST rpc result: a bare object or a one-row array. Throws when there is no id. */
export function normalizeRpcResult(out) {
  const row = Array.isArray(out) ? out[0] : out
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) throw new AmbiguousError('rpc response had no candidate id')
  return row
}

/**
 * Runs the import.
 *  - rpc(name, args): the write; only called when guards.write is true.
 *  - find(note): returns an existing candidate {id,state,source_id} carrying this provenance note, or null.
 *  - onLedger(row): called immediately after each outcome worth remembering (submitted, existing, unknown).
 *  - seenReceipts: receipts already submitted (ledger). unknownReceipts: receipts with an unclear earlier outcome;
 *    skipped unless retryUnknown (a retry still checks find() first).
 */
export async function runImport({ records, guards, submittedBy = SYSTEM_CURATOR_ID, contributorLabel = null, seenReceipts = new Set(), unknownReceipts = new Set(), retryUnknown = false, rpc, find = null, onLedger = () => {}, now = () => new Date() }) {
  const results = []
  const seen = new Set(seenReceipts)
  for (const [i, rec] of records.entries()) {
    const label = rec?.receipt_id ?? `#${i}`
    const id = rec?.receipt_id
    if (id && seen.has(id)) { results.push({ receipt_id: label, status: 'skipped', reason: 'receipt already imported (ledger or earlier in this file)' }); continue }
    if (id && unknownReceipts.has(id) && !retryUnknown) { results.push({ receipt_id: label, status: 'skipped', reason: 'earlier outcome unknown: verify in AQUA, then re-run with --retry-unknown' }); continue }
    const built = buildCandidate(rec, submittedBy, contributorLabel)
    if (!built.ok) { results.push({ receipt_id: label, status: 'invalid', errors: built.errors }); continue }
    if (!guards.write) {
      seen.add(id)
      results.push({ receipt_id: label, status: 'dry-run', would_submit: { source: built.args.p_source, payload: built.args.p_payload, provenance: built.provenance } })
      continue
    }
    const row = (extra) => ({ ...built.provenance, payload_sha256: built.payload_sha256, submitted_by: submittedBy, recorded_at: now().toISOString(), ...extra })
    try {
      const existing = find ? await find(built.note) : null
      if (existing) {
        seen.add(id)
        // A stored contributor is never rewritten: report it when it differs from this run's.
        const stored = existing.contributor_ref ?? null
        const unchanged = stored !== null && JSON.stringify(stored) !== JSON.stringify(built.provenance.contributor)
        onLedger(row({ status: 'existing', candidate_id: existing.id, source_id: existing.source_id ?? null, ...(unchanged ? { contributor_unchanged: true, stored_contributor: stored } : {}) }))
        results.push({ receipt_id: label, status: 'existing', candidate_id: existing.id, state: existing.state, ...(unchanged ? { contributor_unchanged: true, stored_contributor: stored } : {}) })
        continue
      }
      const out = normalizeRpcResult(await rpc('catalog_import_candidate', built.args))
      seen.add(id)
      onLedger(row({ status: 'submitted', candidate_id: out.id, source_id: out.source_id ?? null }))
      results.push({ receipt_id: label, status: 'submitted', candidate_id: out.id, state: out.state, source_id: out.source_id })
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 300) : 'rpc failed'
      if (e instanceof AmbiguousError) {
        onLedger(row({ status: 'unknown', note: 'unknown — verify before retry', error: msg }))
        results.push({ receipt_id: label, status: 'unknown — verify before retry', error: msg })
      } else results.push({ receipt_id: label, status: 'failed', error: msg })
    }
  }
  return { results }
}
