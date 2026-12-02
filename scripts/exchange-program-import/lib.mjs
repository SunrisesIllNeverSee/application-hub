// Steward-run import of accepted Exchange program submissions into AQUA's
// candidate queue. Pure logic: the network call is injected, so tests never
// touch a database.
//
// What it does: turns one accepted submission into one call of
// catalog_submit_candidate (service_role only, migration 058). The candidate
// lands in state "candidate". It is not an approved or published program; a
// curator still reviews it through the normal candidate flow.
import { createHash } from 'node:crypto'
import { validateCandidatePayload, validateSourceInput, OPPORTUNITY_KINDS } from '../../app/lib/catalog-promotion/schema.ts'

export const MAX_RECORDS = 50
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA_RE = /^[0-9a-f]{64}$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal'])

// intake vertical (migration 047 vertical_hint) -> catalog payload domain
const DOMAIN_BY_VERTICAL = { tech: 'founder', university: 'education', grants: 'grants', jobs: 'jobs', unknown: 'general' }

/** 'local' for a loopback / docker-host Supabase URL, otherwise 'production' (anything else is treated as production). */
export function classifyTarget(urlString) {
  let u
  try { u = new URL(String(urlString)) } catch { return { kind: 'invalid', host: null } }
  return { kind: LOCAL_HOSTS.has(u.hostname) ? 'local' : 'production', host: u.hostname }
}

/**
 * Decides whether a write may happen. Dry-run is the default; --apply is needed
 * to write; a non-local target also needs --allow-production AND the target
 * host repeated in AQUA_IMPORT_PRODUCTION_CONFIRM.
 */
export function evaluateGuards({ apply, allowProduction, env, submittedBy }) {
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || ''
  const target = classifyTarget(url)
  if (!apply) return { mode: 'dry-run', write: false, target, problems: [] }
  const problems = []
  if (target.kind === 'invalid') problems.push('SUPABASE_URL is missing or not a URL')
  if (!env.SUPABASE_SERVICE_ROLE_KEY) problems.push('SUPABASE_SERVICE_ROLE_KEY is not set')
  if (!submittedBy || !UUID_RE.test(submittedBy)) problems.push('--submitted-by (or AQUA_IMPORT_SUBMITTED_BY) must be the uuid of an existing AQUA user to attribute the candidates to')
  if (target.kind === 'production') {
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

/**
 * Provenance sentence kept on the candidate (source_refs note, 300 chars max).
 * The full record also goes to the local ledger.
 */
export function provenanceNote(rec) {
  const s = rec.submission
  const day = String(s.discovered_at).slice(0, 10)
  return `Contribution Exchange receipt ${rec.receipt_id}; submitter ${rec.submitter_actor_id}; discovered ${day}; content sha256 ${rec.observed.content_sha256}`.slice(0, 300)
}

/** Validates one export record and builds the catalog_submit_candidate arguments. */
export function buildCandidate(rec, submittedBy) {
  const errors = []
  const need = (cond, msg) => { if (!cond) errors.push(msg) }
  need(rec && typeof rec === 'object', 'record must be an object')
  if (errors.length) return { ok: false, errors }
  need(rec.decision === 'accept', 'record is not marked decision: "accept" by a steward')
  need(typeof rec.receipt_id === 'string' && rec.receipt_id.length >= 3 && rec.receipt_id.length <= 80 && /^[\w:.-]+$/.test(rec.receipt_id), 'receipt_id missing or malformed')
  need(typeof rec.submitter_actor_id === 'string' && rec.submitter_actor_id.length >= 3 && rec.submitter_actor_id.length <= 80 && /^[\w:.-]+$/.test(rec.submitter_actor_id), 'submitter_actor_id missing or malformed')
  const s = rec.submission
  need(s && typeof s === 'object', 'submission missing')
  const obs = rec.observed
  need(obs && SHA_RE.test(obs.content_sha256 ?? ''), 'observed.content_sha256 must be a 64-character hex digest from the steward check')
  need(obs && !Number.isNaN(Date.parse(obs.fetched_at ?? '')), 'observed.fetched_at must be a date-time from the steward check')
  need(obs && /^https:\/\//.test(obs.final_url ?? ''), 'observed.final_url must be an https URL')
  need(s && s.classification && OPPORTUNITY_KINDS.includes(s.classification.kind), 'classification.kind is not an AQUA opportunity kind')
  if (errors.length) return { ok: false, errors }

  const payload = {
    program: {
      name: s.name,
      organization: s.organization ?? s.name,
      kind: s.classification.kind,
      apply_url: s.canonical_url,
      description: s.description,
      domain: DOMAIN_BY_VERTICAL[s.classification.vertical] ?? 'general',
      ...(originOf(s.canonical_url) ? { url: originOf(s.canonical_url) } : {}),
    },
    questions: [],
    source_refs: [
      { url: s.canonical_url, kind: 'program_page' },
      { url: s.supporting_source_url, kind: 'other', note: provenanceNote(rec) },
    ],
  }
  const v = validateCandidatePayload(payload)
  if (!v.ok) return { ok: false, errors: v.errors.map((e) => `payload.${e.path}: ${e.code}`) }
  const src = validateSourceInput({ url: s.canonical_url, capture_method: 'url_fetch' }, { curator: false })
  if (!src.ok) return { ok: false, errors: src.errors.map((e) => `source.${e.path}: ${e.code}`) }

  return {
    ok: true,
    args: {
      p_submitted_by: submittedBy,
      p_source: {
        url: src.value.url,
        final_url: obs.final_url,
        capture_method: 'url_fetch',
        content_sha256: obs.content_sha256,
        fetched_at: new Date(obs.fetched_at).toISOString(),
        reuse: 'unknown',
        reuse_signals: ['exchange_submission', 'steward_fetched'],
      },
      p_payload: v.value,
      p_auto_extract: false,
    },
    provenance: {
      receipt_id: rec.receipt_id,
      submitter_actor_id: rec.submitter_actor_id,
      discovered_at: s.discovered_at,
      source_url: s.canonical_url,
      content_sha256: obs.content_sha256,
      decided_at: rec.decided_at ?? null,
    },
    payload_sha256: createHash('sha256').update(JSON.stringify(v.value)).digest('hex'),
  }
}

/**
 * Runs the import. `rpc(name, args)` is injected; it is only ever called when
 * guards.write is true. `seenReceipts` is the set of receipt ids already in the
 * ledger, so a re-run never submits the same receipt twice.
 */
export async function runImport({ records, guards, submittedBy, seenReceipts = new Set(), rpc, now = () => new Date() }) {
  const results = []
  const ledger = []
  const seen = new Set(seenReceipts)
  for (const [i, rec] of records.entries()) {
    const label = rec?.receipt_id ?? `#${i}`
    if (rec?.receipt_id && seen.has(rec.receipt_id)) { results.push({ receipt_id: label, status: 'skipped', reason: 'receipt already imported (in ledger)' }); continue }
    const built = buildCandidate(rec, submittedBy ?? '00000000-0000-0000-0000-000000000000')
    if (!built.ok) { results.push({ receipt_id: label, status: 'invalid', errors: built.errors }); continue }
    if (!guards.write) { results.push({ receipt_id: label, status: 'dry-run', would_submit: { source: built.args.p_source, payload: built.args.p_payload, provenance: built.provenance } }); continue }
    try {
      const out = await rpc('catalog_submit_candidate', built.args)
      seen.add(rec.receipt_id)
      results.push({ receipt_id: label, status: 'submitted', candidate_id: out.id, state: out.state, source_id: out.source_id })
      ledger.push({ ...built.provenance, candidate_id: out.id, source_id: out.source_id, payload_sha256: built.payload_sha256, submitted_by: submittedBy, imported_at: now().toISOString() })
    } catch (e) {
      results.push({ receipt_id: label, status: 'failed', error: e instanceof Error ? e.message.slice(0, 300) : 'rpc failed' })
    }
  }
  return { results, ledger }
}
