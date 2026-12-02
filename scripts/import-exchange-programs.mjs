#!/usr/bin/env node
/**
 * Steward-run import: accepted Exchange program submissions -> AQUA candidate queue.
 *
 *   node --experimental-strip-types scripts/import-exchange-programs.mjs <accepted.json>
 *        [--apply] [--allow-production] [--submitted-by <aqua-user-uuid>] [--ledger <file.jsonl>]
 *
 * Default is a DRY RUN: nothing is sent anywhere, the planned candidates are printed.
 * --apply calls catalog_submit_candidate once per record (state "candidate" only).
 * A non-local database also needs --allow-production and AQUA_IMPORT_PRODUCTION_CONFIRM
 * set to the target host. Env: SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY are read from the environment only; the key is never printed.
 *
 * The caller must be a steward with an AQUA user to attribute candidates to
 * (--submitted-by or AQUA_IMPORT_SUBMITTED_BY). Curators review candidates afterwards
 * (catalog_curators has no rows until the owner seeds one).
 *
 * Export record shape (one per accepted submission):
 *   { receipt_id, submitter_actor_id, decision: "accept", decided_at,
 *     submission: { ...program submission body... },
 *     observed: { content_sha256, fetched_at, final_url } }   // from the steward check
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs'
import { parseExport, evaluateGuards, runImport } from './exchange-program-import/lib.mjs'

const args = process.argv.slice(2)
const flag = (n) => { const i = args.indexOf(n); return i === -1 ? null : args[i + 1] ?? null }
const has = (n) => args.includes(n)
const file = args.find((a, i) => !a.startsWith('--') && !['--submitted-by', '--ledger'].includes(args[i - 1] ?? ''))
if (!file) { console.error('usage: import-exchange-programs.mjs <accepted.json> [--apply] [--allow-production] [--submitted-by <uuid>] [--ledger <file>]'); process.exit(2) }

const submittedBy = flag('--submitted-by') ?? process.env.AQUA_IMPORT_SUBMITTED_BY ?? null
const ledgerPath = flag('--ledger') ?? 'exchange-import-ledger.jsonl'
const guards = evaluateGuards({ apply: has('--apply'), allowProduction: has('--allow-production'), env: process.env, submittedBy })

console.error(`mode: ${guards.mode}; target: ${guards.target.kind}${guards.target.host ? ` (${guards.target.host})` : ''}`)
if (guards.mode === 'refused') { for (const p of guards.problems) console.error(`refused: ${p}`); process.exit(3) }

let records
try { records = parseExport(JSON.parse(readFileSync(file, 'utf8'))) } catch (e) { console.error(`cannot read export: ${e.message}`); process.exit(2) }

const seenReceipts = new Set()
if (existsSync(ledgerPath)) for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) { try { const r = JSON.parse(line); if (r.receipt_id) seenReceipts.add(r.receipt_id) } catch { /* ignore blank lines */ } }

const base = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '')
const rpc = async (name, body) => {
  const res = await fetch(`${base}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${name} failed (${res.status})`)
  return res.json()
}

const { results, ledger } = await runImport({ records, guards, submittedBy, seenReceipts, rpc })
if (guards.write) for (const row of ledger) appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`)
console.log(JSON.stringify({ mode: guards.mode, target: guards.target.kind, results }, null, 2))
if (results.some((r) => r.status === 'invalid' || r.status === 'failed')) process.exitCode = 1
