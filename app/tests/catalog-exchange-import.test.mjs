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
import { classifyTarget, evaluateGuards, parseExport, buildCandidate, buildContributor, runImport, normalizeRpcResult, AmbiguousError, MAX_RECORDS, SYSTEM_CURATOR_ID } from '../../scripts/exchange-program-import/lib.mjs'

const root = resolve(import.meta.dirname, '..', '..')
const fixture = () => JSON.parse(readFileSync(resolve(root, 'scripts/exchange-program-import/fixtures/accepted.example.json'), 'utf8'))
const rec = () => fixture().records[0]
const USER = '11111111-2222-3333-4444-555555555555'
const PROD = { SUPABASE_URL: 'https://abcd.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'x' }
const LOCAL = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'x' }

test('targets: loopback is local, everything else is production', () => {
  assert.equal(classifyTarget('http://127.0.0.1:54321').kind, 'local')
  assert.equal(classifyTarget('http://localhost:54321').kind, 'local')
  assert.equal(classifyTarget('http://host.docker.internal:54321').kind, 'production')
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
  const { p_source, p_payload, p_submitted_by, p_contributor } = b.args
  assert.equal(p_submitted_by, USER)
  assert.equal(p_contributor.kind, 'exchange')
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
  assert.ok(note.startsWith('sha256 0b3c'))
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
  const rpc = async (name) => { calls++; assert.equal(name, 'catalog_import_candidate'); return { id: 'cand-1', state: 'candidate', source_id: 'src-1' } }
  const dry = await runImport({ records: [rec()], guards: { write: false }, submittedBy: USER, rpc })
  assert.equal(calls, 0)
  assert.equal(dry.results[0].status, 'dry-run')
  const rows = []
  const live = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, onLedger: (r) => rows.push(r), now: () => new Date('2026-12-02T13:00:00Z') })
  assert.equal(calls, 1)
  assert.equal(live.results[0].status, 'submitted')
  assert.equal(live.results[0].state, 'candidate')
  assert.equal(rows[0].candidate_id, 'cand-1')
  assert.equal(rows[0].status, 'submitted')
  assert.equal(rows[0].recorded_at, '2026-12-02T13:00:00.000Z')
  const again = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, seenReceipts: new Set(['rcpt_example_0001']) })
  assert.equal(calls, 1)
  assert.equal(again.results[0].status, 'skipped')
  const sameFileTwice = await runImport({ records: [rec(), rec()], guards: { write: true }, submittedBy: USER, rpc })
  assert.equal(sameFileTwice.results[1].status, 'skipped')
})

test('dry run previews duplicates in the file the same way apply does', async () => {
  const rpc = async () => { throw new Error('must not be called') }
  const r = await runImport({ records: [rec(), rec()], guards: { write: false }, submittedBy: USER, rpc })
  assert.deepEqual(r.results.map((x) => x.status), ['dry-run', 'skipped'])
})

test('each ledger row is written as soon as its rpc returns, before the next record', async () => {
  const events = []
  const r2 = { ...rec(), receipt_id: 'rcpt_example_0002' }
  const rpc = async (_n, args) => { events.push(`rpc:${args.p_payload.source_refs[1].note.match(/receipt (\S+);/)[1]}`); return { id: `c-${events.length}`, state: 'candidate' } }
  await runImport({ records: [rec(), r2], guards: { write: true }, submittedBy: USER, rpc, onLedger: (row) => events.push(`ledger:${row.receipt_id}`) })
  assert.deepEqual(events, ['rpc:rcpt_example_0001', 'ledger:rcpt_example_0001', 'rpc:rcpt_example_0002', 'ledger:rcpt_example_0002'])
})

test('a crash on the second record keeps the first record in the ledger', async () => {
  const rows = []
  const r2 = { ...rec(), receipt_id: 'rcpt_example_0002' }
  let n = 0
  const rpc = async () => { if (++n === 2) throw new AmbiguousError('timed out'); return { id: 'c1', state: 'candidate' } }
  const r = await runImport({ records: [rec(), r2], guards: { write: true }, submittedBy: USER, rpc, onLedger: (x) => rows.push(x) })
  assert.deepEqual(rows.map((x) => [x.receipt_id, x.status]), [['rcpt_example_0001', 'submitted'], ['rcpt_example_0002', 'unknown']])
  assert.equal(r.results[1].status, 'unknown — verify before retry')
})

test('an existing candidate for the receipt is found, not duplicated', async () => {
  let rpcCalls = 0
  const rows = []
  const find = async (note) => { assert.ok(note.startsWith('sha256 ')); return { id: 'cand-old', state: 'candidate', source_id: 's9' } }
  const r = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc: async () => { rpcCalls++ }, find, onLedger: (x) => rows.push(x) })
  assert.equal(rpcCalls, 0)
  assert.equal(r.results[0].status, 'existing')
  assert.equal(rows[0].status, 'existing')
  assert.equal(rows[0].candidate_id, 'cand-old')
})

test('unknown outcomes are skipped on re-run unless --retry-unknown, and a retry still looks for an existing candidate', async () => {
  const unknownReceipts = new Set(['rcpt_example_0001'])
  const rpc = async () => { throw new Error('must not be called') }
  const skipped = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, unknownReceipts })
  assert.equal(skipped.results[0].status, 'skipped')
  assert.match(skipped.results[0].reason, /retry-unknown/)
  const retried = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc, unknownReceipts, retryUnknown: true, find: async () => ({ id: 'cand-late', state: 'candidate' }) })
  assert.equal(retried.results[0].status, 'existing')
})

test('definite failures (4xx style) are failed, ambiguous ones are unknown; the rpc result is normalized', async () => {
  const rows = []
  const failed = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc: async () => { throw new Error('rpc failed (403)') }, onLedger: (x) => rows.push(x) })
  assert.equal(failed.results[0].status, 'failed')
  assert.equal(rows.length, 0)
  assert.deepEqual(normalizeRpcResult([{ id: 'a', state: 'candidate' }]), { id: 'a', state: 'candidate' })
  assert.throws(() => normalizeRpcResult([]), AmbiguousError)
  assert.throws(() => normalizeRpcResult({ state: 'candidate' }), AmbiguousError)
  const noId = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc: async () => ({}), onLedger: (x) => rows.push(x) })
  assert.equal(noId.results[0].status, 'unknown — verify before retry')
  const arr = await runImport({ records: [rec()], guards: { write: true }, submittedBy: USER, rpc: async () => [{ id: 'z', state: 'candidate' }] })
  assert.equal(arr.results[0].candidate_id, 'z')
})

test('optional and missing fields: no supporting URL, decided_at fallback, clear messages', () => {
  const noSupport = rec(); delete noSupport.submission.supporting_source_url
  const b = buildCandidate(noSupport, USER)
  assert.equal(b.ok, true, JSON.stringify(b.errors))
  assert.equal(b.args.p_payload.source_refs.length, 1)
  assert.match(b.args.p_payload.source_refs[0].note, /receipt rcpt_example_0001/)
  const noDate = rec(); delete noDate.submission.discovered_at
  const d = buildCandidate(noDate, USER)
  assert.equal(d.ok, true)
  assert.match(d.args.p_payload.source_refs[1].note, /discovered 2026-12-02/)
  const neither = rec(); delete neither.submission.discovered_at; delete neither.decided_at
  assert.match(buildCandidate(neither, USER).errors.join('|'), /discovered_at/)
  const noObs = rec(); delete noObs.observed
  assert.match(buildCandidate(noObs, USER).errors.join('|'), /observed missing/)
  const noName = rec(); delete noName.submission.name
  assert.match(buildCandidate(noName, USER).errors.join('|'), /submission.name is required/)
  const noDesc = rec(); delete noDesc.submission.description
  assert.match(buildCandidate(noDesc, USER).errors.join('|'), /description is required/)
  const long = rec(); long.receipt_id = 'r'.repeat(80); long.submitter_actor_id = 'a'.repeat(80)
  const lb = buildCandidate(long, USER)
  assert.equal(lb.ok, true, JSON.stringify(lb.errors))
  assert.ok(lb.note.length <= 300)
})

test('final_url is screened and must stay on the canonical host', () => {
  const mut = (u) => { const r = rec(); r.observed.final_url = u; return buildCandidate(r, USER) }
  assert.equal(mut('https://northwind-accelerator.org/apply/2027').ok, true)
  assert.equal(mut('https://www.northwind-accelerator.org/apply').ok, true)
  assert.match(mut('https://other-site.org/apply').errors.join('|'), /different host/)
  assert.equal(mut('https://northwind-accelerator.org/apply?token=abc123def').ok, false)
  assert.equal(mut('https://10.0.0.5/apply').ok, false)
  assert.equal(mut('http://northwind-accelerator.org/apply').ok, false)
})

test('non-loopback targets must use https; docker host is not local', () => {
  const env = { SUPABASE_SERVICE_ROLE_KEY: 'x', AQUA_IMPORT_PRODUCTION_CONFIRM: 'db.example-host.org' }
  const http = evaluateGuards({ apply: true, allowProduction: true, env: { ...env, SUPABASE_URL: 'http://db.example-host.org' }, submittedBy: USER })
  assert.equal(http.write, false)
  assert.match(http.problems.join('|'), /must use https/)
  const https = evaluateGuards({ apply: true, allowProduction: true, env: { ...env, SUPABASE_URL: 'https://db.example-host.org' }, submittedBy: USER })
  assert.equal(https.write, true)
  const docker = evaluateGuards({ apply: true, allowProduction: false, env: { SUPABASE_URL: 'http://host.docker.internal:54321', SUPABASE_SERVICE_ROLE_KEY: 'x' }, submittedBy: USER })
  assert.equal(docker.write, false)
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
  assert.match(dry.stderr, /ledger: .*l\.jsonl/)
  const dflt = spawnSync(process.execPath, ['--experimental-strip-types', script, fx], { env: cleanEnv, encoding: 'utf8' })
  assert.match(dflt.stderr, /ledger: .*accepted\.example\.json\.ledger\.jsonl/)
  assert.ok(!dry.stdout.includes('unit-test-not-a-key'))
  const refused = run(['--apply', '--submitted-by', USER])
  assert.equal(refused.status, 3)
  assert.match(refused.stderr, /refusing without --allow-production/)
  const refused2 = run(['--apply', '--allow-production', '--submitted-by', USER])
  assert.equal(refused2.status, 3)
  assert.match(refused2.stderr, /AQUA_IMPORT_PRODUCTION_CONFIRM/)
})

test('the importing account defaults to the system curator, apart from the contributor', async () => {
  assert.equal(SYSTEM_CURATOR_ID, 'a0a0a0a0-0000-4000-8000-000000000001')
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL }).write, true)
  const seen = []
  const rpc = async (_n, args) => { seen.push(args); return { id: 'c1', state: 'candidate' } }
  await runImport({ records: [rec()], guards: { write: true }, rpc })
  assert.equal(seen[0].p_submitted_by, SYSTEM_CURATOR_ID)
  assert.deepEqual(seen[0].p_contributor, { kind: 'exchange', signal: 'aqua-program-discovery', receipt_id: 'rcpt_example_0001', actor_id: 'actor_example_0001' })
  assert.notEqual(seen[0].p_submitted_by, seen[0].p_contributor.actor_id)
})

test('contributor: exchange ids from the record, optional free-text label, validated', () => {
  const r = { ...rec(), attempt_id: 'att_1', submitter_handle: 'scout-7' }
  const c = buildContributor(r)
  assert.deepEqual(c.value, { kind: 'exchange', signal: 'aqua-program-discovery', receipt_id: 'rcpt_example_0001', actor_id: 'actor_example_0001', attempt_id: 'att_1', handle: 'scout-7' })
  const f = buildContributor(rec(), '  Found via a conference list  ')
  assert.equal(f.value.kind, 'free_text')
  assert.equal(f.value.label, 'Found via a conference list')
  assert.equal(f.value.receipt_id, 'rcpt_example_0001')
  assert.equal(buildContributor(rec(), 'x'.repeat(201)).ok, false)
  assert.equal(buildContributor(rec(), 'bad\nlabel').ok, false)
  const b = buildCandidate(rec(), USER, 'x'.repeat(201))
  assert.equal(b.ok, false)
  assert.match(b.errors.join('|'), /--contributor/)
  assert.equal(buildCandidate(rec(), USER, 'Found via a list').args.p_contributor.label, 'Found via a list')
})

test('cli: dry run by default, shows the system curator and the contributor, writes nothing', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'imp-'))
  const file = resolve(dir, 'accepted.json')
  writeFileSync(file, JSON.stringify(fixture()))
  const env = { PATH: process.env.PATH, SUPABASE_URL: 'https://abcd.supabase.co' }
  const r = spawnSync(process.execPath, ['--experimental-strip-types', resolve(root, 'scripts/import-exchange-programs.mjs'), file, '--contributor', 'Found via a list'], { env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /mode: dry-run/)
  assert.match(r.stderr, /importing account: a0a0a0a0-0000-4000-8000-000000000001 \(system curator\)/)
  const out = JSON.parse(r.stdout)
  assert.equal(out.results[0].status, 'dry-run')
  assert.equal(out.results[0].would_submit.provenance.contributor.label, 'Found via a list')
})

test('a null importing account is refused; undefined falls back to the system curator', () => {
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL, submittedBy: null }).write, false)
  assert.equal(evaluateGuards({ apply: true, allowProduction: false, env: LOCAL, submittedBy: undefined }).write, true)
})

test('a stored contributor is kept and reported when a re-import carries a different one', async () => {
  const rows = []
  const stored = { kind: 'exchange', receipt_id: 'rcpt_example_0001', actor_id: 'actor_other', signal: 'aqua-program-discovery' }
  const find = async () => ({ id: 'cand-old', state: 'candidate', source_id: 's1', contributor_ref: stored })
  const r = await runImport({ records: [rec()], guards: { write: true }, rpc: async () => { throw new Error('must not be called') }, find, contributorLabel: 'A different label', onLedger: (x) => rows.push(x) })
  assert.equal(r.results[0].status, 'existing')
  assert.equal(r.results[0].contributor_unchanged, true)
  assert.deepEqual(r.results[0].stored_contributor, stored)
  assert.equal(rows[0].contributor_unchanged, true)
  const same = await runImport({ records: [rec()], guards: { write: true }, rpc: async () => {}, find: async () => ({ id: 'c', state: 'candidate', contributor_ref: buildContributor(rec()).value }) })
  assert.equal(same.results[0].contributor_unchanged, undefined)
  const legacy = await runImport({ records: [rec()], guards: { write: true }, rpc: async () => {}, find: async () => ({ id: 'c', state: 'candidate', contributor_ref: null }) })
  assert.equal(legacy.results[0].status, 'existing')
})

test('every contributor field is screened for control characters and length', () => {
  for (const f of ['receipt_id', 'submitter_actor_id', 'attempt_id', 'submitter_handle']) {
    const r = { ...rec(), attempt_id: 'att_1', submitter_handle: 'scout' }
    r[f] = 'ab\ncd'
    assert.equal(buildContributor(r).ok, false, f)
  }
  assert.equal(buildContributor({ ...rec(), attempt_id: 'a'.repeat(201) }).ok, false)
})

test('cli: empty submitted-by is unset; --contributor without a value fails loudly', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'imp-'))
  const file = resolve(dir, 'accepted.json')
  writeFileSync(file, JSON.stringify(fixture()))
  const run = (extra, env = {}) => spawnSync(process.execPath, ['--experimental-strip-types', resolve(root, 'scripts/import-exchange-programs.mjs'), file, ...extra], { env: { PATH: process.env.PATH, SUPABASE_URL: 'https://abcd.supabase.co', ...env }, encoding: 'utf8' })
  const a = run(['--submitted-by', ''], { AQUA_IMPORT_SUBMITTED_BY: '' })
  assert.equal(a.status, 0, a.stderr)
  assert.match(a.stderr, /\(system curator\)/)
  const b = run(['--contributor'])
  assert.equal(b.status, 2)
  assert.match(b.stderr, /--contributor needs a text value/)
  const c = run(['--contributor', '--apply'])
  assert.equal(c.status, 2)
})
