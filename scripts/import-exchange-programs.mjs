#!/usr/bin/env node
/**
 * Steward-run import: accepted Exchange program submissions -> AQUA candidate queue.
 *
 *   node --experimental-strip-types scripts/import-exchange-programs.mjs <accepted.json>
 *        [--apply] [--allow-production] [--submitted-by <aqua-user-uuid>] [--contributor <text>] [--ledger <file.jsonl>] [--retry-unknown]
 *
 * Default is a DRY RUN: nothing is sent anywhere, the planned candidates are printed.
 * --apply calls catalog_import_candidate once per record (state "candidate" only).
 * The ledger (default: <export file>.ledger.jsonl) is appended after every record; its path is printed.
 * A non-local database must use https and also needs --allow-production and AQUA_IMPORT_PRODUCTION_CONFIRM
 * set to the target host. Env: SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY are read from the environment only; the key is never printed.
 *
 * Two identities are recorded separately on every candidate:
 *   importing account  catalog_candidates.submitted_by. Defaults to the AQUA system curator
 *                      (migration 065; an account that cannot sign in). Override only with
 *                      --submitted-by (or AQUA_IMPORT_SUBMITTED_BY); it must be a catalog curator.
 *   contributor        catalog_candidates.contributor_ref: who actually found the program.
 *                      Taken from each record (receipt_id, submitter_actor_id, optional
 *                      attempt_id and submitter_handle). --contributor "<text>" adds a free-text
 *                      label (up to 200 characters) and marks the kind as free_text.
 * Curators review candidates afterwards.
 *
 * Export record shape (one per accepted submission):
 *   { receipt_id, submitter_actor_id, decision: "accept", decided_at,
 *     submission: { ...program submission body... },
 *     observed: { content_sha256, fetched_at, final_url } }   // from the steward check
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseExport, evaluateGuards, runImport, AmbiguousError, SYSTEM_CURATOR_ID } from './exchange-program-import/lib.mjs'

const TIMEOUT_MS = 20_000
const args = process.argv.slice(2)
const flag = (n) => { const i = args.indexOf(n); return i === -1 ? null : args[i + 1] ?? null }
const has = (n) => args.includes(n)
const file = args.find((a, i) => !a.startsWith('--') && !['--submitted-by', '--ledger', '--contributor'].includes(args[i - 1] ?? ''))
if (!file) { console.error('usage: import-exchange-programs.mjs <accepted.json> [--apply] [--allow-production] [--submitted-by <uuid>] [--contributor <text>] [--ledger <file>] [--retry-unknown]'); process.exit(2) }

const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const submittedBy = nonEmpty(flag('--submitted-by')) ?? nonEmpty(process.env.AQUA_IMPORT_SUBMITTED_BY) ?? SYSTEM_CURATOR_ID
if (has('--contributor') && (!nonEmpty(flag('--contributor')) || flag('--contributor').startsWith('--'))) { console.error('--contributor needs a text value'); process.exit(2) }
const contributorLabel = flag('--contributor')
const ledgerPath = resolve(flag('--ledger') ?? `${file}.ledger.jsonl`)
const guards = evaluateGuards({ apply: has('--apply'), allowProduction: has('--allow-production'), env: process.env, submittedBy })

console.error(`mode: ${guards.mode}; target: ${guards.target.kind}${guards.target.host ? ` (${guards.target.host})` : ''}`)
console.error(`importing account: ${submittedBy}${submittedBy === SYSTEM_CURATOR_ID ? ' (system curator)' : ''}`)
console.error(`ledger: ${ledgerPath}`)
if (guards.mode === 'refused') { for (const p of guards.problems) console.error(`refused: ${p}`); process.exit(3) }

let records
try { records = parseExport(JSON.parse(readFileSync(file, 'utf8'))) } catch (e) { console.error(`cannot read export: ${e.message}`); process.exit(2) }

const seenReceipts = new Set()
const unknownReceipts = new Set()
if (existsSync(ledgerPath)) {
  for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(line)
      if (!r.receipt_id) continue
      if (r.status === 'unknown') unknownReceipts.add(r.receipt_id)
      else seenReceipts.add(r.receipt_id)
    } catch { /* blank line */ }
  }
  for (const id of seenReceipts) unknownReceipts.delete(id)
}

const base = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '')
const headers = () => ({ 'content-type': 'application/json', apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` })
// Timeouts, 5xx and unreadable bodies are "ambiguous": the write may or may not have happened.
const call = async (url, init, what) => {
  let res
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }) }
  catch (e) { throw new AmbiguousError(`${what}: ${e?.name === 'TimeoutError' ? 'timed out' : 'network error'}`) }
  if (res.status >= 500) throw new AmbiguousError(`${what} failed (${res.status})`)
  if (!res.ok) throw new Error(`${what} failed (${res.status})`)
  try { return await res.json() } catch { throw new AmbiguousError(`${what}: unreadable response`) }
}
const rpc = (name, body) => call(`${base}/rest/v1/rpc/${name}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) }, name)
// An earlier run may have written the candidate and then lost the reply: look it up by its deterministic provenance note.
const find = async (note) => {
  const filter = encodeURIComponent(JSON.stringify({ source_refs: [{ note }] }))
  const rows = await call(`${base}/rest/v1/catalog_candidates?select=id,state,source_id,contributor_ref&payload=cs.${filter}&limit=1`, { headers: headers() }, 'candidate lookup')
  return Array.isArray(rows) && rows[0] ? rows[0] : null
}

const onLedger = (row) => appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`)
const { results } = await runImport({ records, guards, submittedBy, contributorLabel, seenReceipts, unknownReceipts, retryUnknown: has('--retry-unknown'), rpc, find, onLedger })
console.log(JSON.stringify({ mode: guards.mode, target: guards.target.kind, ledger: ledgerPath, results }, null, 2))
if (results.some((r) => r.status === 'invalid' || r.status === 'failed' || r.status.startsWith('unknown'))) process.exitCode = 1
