// AI and search crawlers don't run JavaScript, so the browser PostHog SDK never
// sees them. middleware.ts calls crawlerCapture() on each request and, for a
// known crawler, sends one `ai_bot_detected` event to PostHog after the
// response (event.waitUntil), so a page is never delayed or broken by
// analytics. Same event and properties as signomy.xyz, signalaf.com and
// mos2es.com, so one PostHog dashboard covers every site.
//
// No IP address, cookie or other personal data is read or sent. Bots are known
// by User-Agent only, so a client can claim to be one (bot_verified: null).

export const AI_CRAWLER_EVENT = 'ai_bot_detected'

const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com'

// ai_training: collects pages to train models. ai_search: builds an AI search
// index. ai_user_fetch: fetches a page live because a person asked an AI.
// search: classic search engine (Bing's index also feeds Copilot).
// Matched in order, case-insensitively, as a substring of the User-Agent.
const CRAWLERS = [
  ['OAI-SearchBot', 'OpenAI', 'ai_search'],
  ['ChatGPT-User', 'OpenAI', 'ai_user_fetch'],
  ['GPTBot', 'OpenAI', 'ai_training'],
  ['Claude-SearchBot', 'Anthropic', 'ai_search'],
  ['Claude-User', 'Anthropic', 'ai_user_fetch'],
  ['Claude-Web', 'Anthropic', 'ai_user_fetch'],
  ['ClaudeBot', 'Anthropic', 'ai_training'],
  ['anthropic-ai', 'Anthropic', 'ai_training'],
  ['Perplexity-User', 'Perplexity', 'ai_user_fetch'],
  ['PerplexityBot', 'Perplexity', 'ai_search'],
  ['DuckAssistBot', 'DuckDuckGo', 'ai_search'],
  ['YouBot', 'You.com', 'ai_search'],
  ['meta-externalfetcher', 'Meta', 'ai_user_fetch'],
  ['meta-externalagent', 'Meta', 'ai_training'],
  ['cohere-ai', 'Cohere', 'ai_training'],
  ['Bytespider', 'ByteDance', 'ai_training'],
  ['CCBot', 'Common Crawl', 'ai_training'],
  ['Amazonbot', 'Amazon', 'ai_training'],
  ['Diffbot', 'Diffbot', 'ai_training'],
  ['Googlebot', 'Google', 'search'],
  ['Bingbot', 'Microsoft', 'search'],
  ['Applebot', 'Apple', 'search'],
  ['DuckDuckBot', 'DuckDuckGo', 'search'],
  ['YandexBot', 'Yandex', 'search'],
  ['Baiduspider', 'Baidu', 'search'],
].map(([name, operator, family]) => ({ name, operator, family, needle: name.toLowerCase() }))

// Only the live site is recorded, so Vercel previews and local runs don't mix
// into the dashboard.
const PRODUCTION_HOSTS = new Set(['aquaidp.xyz', 'www.aquaidp.xyz'])

// ALLOWLIST of public, indexable paths (from app/sitemap.ts plus the crawler
// files). Anything not listed emits nothing, so an unknown path (an invite or
// token-style URL, a signed-in route, a new private area) is never recorded.
// An optional .md suffix covers the Markdown variants middleware serves.
const PUBLIC_EXACT = new Set([
  '/', '/about', '/about/scoring', '/faq', '/developers', '/contact', '/support',
  '/privacy', '/terms', '/agents', '/application-infrastructure', '/guides', '/vs', '/mcp',
  '/robots.txt', '/llms.txt', '/llms-full.txt', '/openapi.json',
])
const PUBLIC_PATTERN = [
  /^\/(?:concepts|guides|vs)\/[a-z0-9-]+$/,
  /^\/sitemap[a-z0-9._-]*\.xml$/,
  /^\/\.well-known\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/,
]

export function isPublicPath(path) {
  const p = path.length > 1 && path.endsWith('.md') ? path.slice(0, -3) : path
  return PUBLIC_EXACT.has(p) || PUBLIC_PATTERN.some((re) => re.test(p))
}

// The crawler named in a User-Agent, or null for people and unknown bots.
export function detectCrawler(userAgent) {
  if (!userAgent) return null
  const ua = String(userAgent).toLowerCase()
  for (const { name, operator, family, needle } of CRAWLERS) {
    if (ua.includes(needle)) return { name, operator, family }
  }
  return null
}

// The PostHog capture request for a crawler hit, or null when nothing should be
// sent: no project key, people, unknown bots, methods other than GET/HEAD,
// non-production hosts and any path not on the public allowlist. The query string is never
// recorded.
export function crawlerCapture(request, env = {}) {
  const apiKey = env.NEXT_PUBLIC_POSTHOG_KEY
  if (!apiKey) return null
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const crawler = detectCrawler(request.headers.get('user-agent'))
  if (!crawler) return null
  const url = new URL(request.url)
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!PRODUCTION_HOSTS.has(host)) return null
  const path = url.pathname
  if (!isPublicPath(path)) return null
  const body = {
    api_key: apiKey,
    event: AI_CRAWLER_EVENT,
    // One PostHog id per bot, with no person profile: bots aren't people.
    distinct_id: `crawler:${crawler.name.toLowerCase()}`,
    timestamp: new Date().toISOString(),
    properties: {
      bot_name: crawler.name,
      bot_operator: crawler.operator,
      bot_family: crawler.family,
      // User-Agent only: a claimed bot is not a verified one.
      bot_verified: null,
      bot_verification: 'ua_only',
      host,
      path,
      method: request.method,
      $host: host,
      $pathname: path,
      $current_url: `https://${host}${path}`,
      $process_person_profile: false,
      $lib: 'aqua-vercel-middleware',
    },
  }
  const phHost = (env.NEXT_PUBLIC_POSTHOG_HOST || DEFAULT_POSTHOG_HOST).replace(/\/+$/, '')
  return {
    bot: crawler.name,
    url: `${phHost}/i/v0/e/`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  }
}

// Fire-and-forget send. Never throws, never awaited by the caller: the promise
// is handed to waitUntil so the response is not delayed.
export function sendCrawlerEvent(capture, waitUntil) {
  if (!capture || typeof waitUntil !== 'function') return
  const sent = fetch(capture.url, { ...capture.init, signal: AbortSignal.timeout(5000) })
    .then((res) => res.body?.cancel())
    .catch(() => {})
  waitUntil(sent)
}
