// Crawler matcher and PostHog event shape. No network.
// Run: node --test tests/ai-crawler.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectCrawler, crawlerCapture, sendCrawlerEvent, AI_CRAWLER_EVENT } from '../lib/ai-crawler.mjs'

const ENV = { NEXT_PUBLIC_POSTHOG_KEY: 'phc_test' }
const req = (url, ua, method = 'GET') => ({ method, url, headers: new Headers(ua ? { 'user-agent': ua } : {}) })
const GPT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'

test('detectCrawler: known bots, case-insensitive, most specific first', () => {
  assert.equal(detectCrawler(GPT).name, 'GPTBot')
  assert.equal(detectCrawler('claudebot/1.0').name, 'ClaudeBot')
  assert.equal(detectCrawler('Mozilla/5.0 OAI-SearchBot/1.0').name, 'OAI-SearchBot')
  assert.equal(detectCrawler('ChatGPT-User/1.0').family, 'ai_user_fetch')
  assert.equal(detectCrawler('Mozilla/5.0 Googlebot/2.1').family, 'search')
})

test('detectCrawler: people and unknown bots are not crawlers', () => {
  assert.equal(detectCrawler(null), null)
  assert.equal(detectCrawler(''), null)
  assert.equal(detectCrawler('Mozilla/5.0 (Macintosh) Chrome/120 Safari/537.36'), null)
  assert.equal(detectCrawler('SomeRandomBot/1.0'), null)
})

test('event shape matches the shared contract', () => {
  const c = crawlerCapture(req('https://aquaidp.xyz/about?utm=secret', GPT), ENV)
  assert.equal(c.url, 'https://us.i.posthog.com/i/v0/e/')
  assert.equal(c.init.method, 'POST')
  const b = JSON.parse(c.init.body)
  assert.equal(b.api_key, 'phc_test')
  assert.equal(b.event, 'ai_bot_detected')
  assert.equal(b.event, AI_CRAWLER_EVENT)
  assert.equal(b.distinct_id, 'crawler:gptbot')
  const p = b.properties
  assert.equal(p.host, 'aquaidp.xyz')
  assert.equal(p.$host, 'aquaidp.xyz')
  assert.equal(p.path, '/about')
  assert.equal(p.bot_verification, 'ua_only')
  assert.equal(p.bot_verified, null)
  assert.equal(p.$process_person_profile, false)
  assert.equal(p.bot_family, 'ai_training')
  assert.ok(!c.init.body.includes('secret'), 'query string is never recorded')
  assert.ok(!/ip|cookie|authorization/i.test(Object.keys(p).join(',')))
})

test('nothing sent for people, non-prod hosts, assets, private paths, writes or no key', () => {
  const chrome = 'Mozilla/5.0 Chrome/120'
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/', chrome), ENV), null)
  assert.equal(crawlerCapture(req('https://aqua-preview.vercel.app/', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/logo.png', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/api/mcp', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/applications/foo', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/invite/abc123', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/guides/a/b', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/dash', GPT), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/', GPT, 'POST'), ENV), null)
  assert.equal(crawlerCapture(req('https://aquaidp.xyz/', GPT), {}), null)
})

test('crawler files and public pages are recorded', () => {
  for (const p of ['/', '/robots.txt', '/llms.txt', '/sitemap.xml', '/.well-known/agent.json', '/guides/how-to-build-an-answer-bank', '/concepts/fit-score.md', '/about/scoring', '/.well-known/agent.json'])
    assert.ok(crawlerCapture(req(`https://aquaidp.xyz${p}`, GPT), ENV), p)
})

test('sendCrawlerEvent is fire-and-forget and never throws', async () => {
  const realFetch = globalThis.fetch
  let waited
  try {
    globalThis.fetch = () => Promise.reject(new Error('network down'))
    const cap = crawlerCapture(req('https://aquaidp.xyz/', GPT), ENV)
    assert.doesNotThrow(() => sendCrawlerEvent(cap, (p) => { waited = p }))
    await waited // resolves, not rejects
    assert.doesNotThrow(() => sendCrawlerEvent(null, () => {}))
    assert.doesNotThrow(() => sendCrawlerEvent(cap, undefined))
  } finally {
    globalThis.fetch = realFetch
  }
})
