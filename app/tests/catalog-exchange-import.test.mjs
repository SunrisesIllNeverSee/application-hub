// Steward-run import of accepted Exchange program submissions.
// Run: node --experimental-strip-types --test tests/catalog-exchange-import.test.mjs
// No database or network: the rpc call is a stub.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { classifyTarget, evaluateGuards, parseExport, buildCandidate, runImport, MAX_RECORDS } from '../../scripts/exchange-program-import/lib.mjs'

const root = resolve(import.meta.dirname, '..', '..')
const fixture = () => JSON.parse(readFileSync(resolve(root, 'scripts/exchange-program-import/fixtures/accepted.example.json'), 'utf8'))
const rec = () => fixture().records[0]
const USER = '11111111-2222-3333-4444-555555555555'
const PROD = { SUPABASE_URL: 'https://abcd.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'x' }
const LOCAL = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'x' }

test('targets: loopback is local, everything else is production', () => {
  assert.equal(classifyTarget('http://127.0.0.1:54321').kind, 'local')
  assert.equal(classifyTarget('http://localhost:54321').kind, 'local')
  assert.equal(classifyTarget('https://abcd.supabase.co').kind, 'production')
  assert.equal(classifyTarget('not a url').kind, 'invalid')
})

test('default is a dry run, even with credentials present', () => {
  const g = evaluateGuards({ apply: false, allowProduction: false, env: PROD, submittedBy: USER })
  assert.equal(g.mode, 'dry-run')
  assert.equal(g.write, false)
})

test('--apply against a non-local database is refused without the flag and the matching env', () => {
  const noFlag = evaluateGuards({ apply: true, allowProduction: false, env: PROD, submittedBy: USER })
  assert.equal(noFlag.write, false)
  assert.match(noFlag.problems.join('|'), /--allow-production/)
  const noEnv = evaluateGuards({ apply: true, allowProduction: true, env: PROD, submittedBy: USER })
  assert.equal(noEnv.write, false)
  assert.match(noEnv.problems.join('|'), /AQUA_IMPORT_PRODUCTION_CONFIRM/)
  const wrong = evaluateGuards({ apply: true, allowProduction: true, env: { ...PROD, AQUA_IMPORT_PRODUCTION_CONFIRM: 'other.supabase.co' }, submittedBy: USER })
  assert.equal(wrong.write, false)
  const ok = evaluateGuards({ apply: true, allowProduction: true, env: { ...PROD, AQUA_IMPORT_PRODUCTION_CONFIRM: 'abcd.supabase.co' }, submittedBy: USER })
  assert.equal(ok.write, true)
})

test('--apply needs credentials and a submitting user; local needs no production flag', () => {
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: { SUPABASE_URL: LOCAL.SUPABASE_URL }, submittedBy: USER }).write, false)
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL, submittedBy: null }).write, false)
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL, submittedBy: 'not-a-uuid' }).write, false)
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL, submittedBy: USER }).write, true)
})

test('a record builds a candidate that passes the catalog schema, with provenance', () => {
  const b = buildCandidate(rec(), USER)
  assert.equal(b.ok, true, JSON.stringify(b.errors))
  const { p_source, p_payload, p_submitted_by, p_auto_extract } = b.args
  assert.equal(p_submitted_by, USER)
  assert.equal(p_auto_extract, false)
  assert.equal(p_source.capture_method, 'url_fetch')
  assert.equal(p_source.content_sha256, rec().observed.content_sha256)
  assert.equal(p_source.final_url, 'https://northwind-accelerator.org/apply')
  assert.equal(p_payload.program.kind, 'accelerator')
  assert.equal(p_payload.program.domain, 'founder')
  assert.equal(p_payload.program.apply_url, 'https://northwind-accelerator.org/apply')
  assert.deepEqual(p_payload.questions, [])
  const note = p_payload.source_refs.find((r) => r.note).note
  assert.match(note, /receipt rcpt_example_0001/)
  assert.match(note, /submitter actor_example_0001/)
  assert.match(note, /discovered 2026-12-01/)
  assert.match(note, /sha256 0b3c/)
  assert.ok(note.length <= 300)
  assert.deepEqual(Object.keys(p_source).sort(), ['capture_method', 'content_sha256', 'fetched_at', 'final_url', 'reuse', 'reuse_signals', 'url'])
  assert.equal(b.provenance.receipt_id, 'rcpt_example_0001')
})

test('records without a steward accept, receipt, sha256 or valid kind are refused', () => {
  const mut = (f) => { const r = rec(); f(r); return buildCandidate(r, USER) }
  assert.equal(mut((r) => { r.decision = 'needs_revision' }).ok, false)
  assert.equal(mut((r) => { delete r.decision }).ok, false)
  assert.equal(mut((r) => { delete r.receipt_id }).ok, false)
  assert.equal(mut((r) => { r.observed.content_sha256 = 'abc' }).ok, false)
  assert.equal(mut((r) => { r.submission.classification.kind = 'software_tool' }).ok, false)
  assert.equal(mut((r) => { r.submission.canonical_url = 'https://10.0.0.5/x' }).ok, false)
  assert.equal(mut((r) => { r.submission.description = 'My team and I applied; call me at jane@example.org for the details.' }).ok, false)
})

test('dry run sends nothing; apply calls the rpc once per new receipt and skips ledger receipts', async () => {
  let calls = 0
  const rpc = async (name, args) => { calls++; assert.equal(name, 'catalog_submit_candidate'); return { id: 'cand-1', state: 'candidate', source_id: 'src-1' } }
  const dry = await runImport({ records: [rec()], guards: { write: false }, submittedBy: USER, rpc })
  assert.equal(calls, 0)
  assert.equal(dry.results[0].status, 'dry-run')
  assert.equal(dry.ledger.length, 0)
  const live = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, now: () => new Date('2026-12-02T13:00:00Z') })
  assert.equal(calls, 1)
  assert.equal(live.results[0].status, 'submitted')
  assert.equal(live.results[0].state, 'candidate')
  assert.equal(live.ledger[0].candidate_id, 'cand-1')
  assert.equal(live.ledger[0].imported_at, '2026-12-02T13:00:00.000Z')
  const again = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, seenReceipts: new Set(['rcpt_example_0001']) })
  assert.equal(calls, 1)
  assert.equal(again.results[0].status, 'skipped')
  const sameFileTwice = await runImport({ records: [rec(), rec()], guards: { write: true }, submittedBy: USER, rpc })
  assert.equal(sameFileTwice.results[1].status, 'skipped')
})

test('an rpc failure is reported, not thrown, and writes no ledger row', async () => {
  const rpc = async () => { throw new Error('catalog_submit_candidate failed (403)') }
  const r = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc })
  assert.equal(r.results[0].status, 'failed')
  assert.equal(r.ledger.length, 0)
})

test('export parsing and size limit', () => {
  assert.equal(parseExport([rec()]).length, 1)
  assert.equal(parseExport(fixture()).length, 1)
  assert.throws(() => parseExport({ nope: 1 }))
  assert.throws(() => parseExport(Array.from({ length: MAX_RECORDS + 1 }, rec)))
})

test('the command line defaults to a dry run and refuses production writes', () => {
  const script = resolve(root, 'scripts/import-exchange-programs.mjs')
  const fx = resolve(root, 'scripts/exchange-program-import/fixtures/accepted.example.json')
  const dir = mkdtempSync(resolve(tmpdir(), 'xi-'))
  const cleanEnv = { PATH: process.env.PATH, SUPABASE_URL: 'https://abcd.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'unit-test-not-a-key' }
  const run = (extra, env = cleanEnv) => spawnSync(process.execPath, ['--experimental-strip-types', script, fx, '--ledger', resolve(dir, 'l.jsonl'), ...extra], { env, encoding: 'utf8' })
  const dry = run([])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stderr, /mode: dry-run/)
  assert.equal(JSON.parse(dry.stdout).results[0].status, 'dry-run')
  assert.ok(!dry.stdout.includes('unit-test-not-a-key'))
  const refused = run(['--apply', '--submitted-by', USER])
  assert.equal(refused.status, 3)
  assert.match(refused.stderr, /refusing without --allow-production/)
  const refused2 = run(['--apply', '--allow-production', '--submitted-by', USER])
  assert.equal(refused2.status, 3)
  assert.match(refused2.stderr, /AQUA_IMPORT_PRODUCTION_CONFIRM/)
})
