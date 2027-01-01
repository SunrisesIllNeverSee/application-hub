import { NextResponse } from 'next/server'
import { AGENT_GUIDANCE as G } from '@/lib/agent-guidance.generated.mjs'

export const revalidate = 3600

export async function GET() {
  // A2A Protocol Agent Card — https://a2a-protocol.org/latest/specification/
  const card = {
    name: 'AQUA Application Hub',
    version: '1.0.0',
    description:
      `Founder-first application infrastructure — portable application graph of recurring questions, reusable answers, fit signals, and review history. Local-first: agents work through the local AQUA companion (stdio MCP, ${G.total} tools); see https://aquaidp.xyz/agents.`,
    url: 'https://aquaidp.xyz',
    protocolVersion: '0.3.0',
    supportedInterfaces: [
      {
        url: 'https://aquaidp.xyz/api',
        protocolBinding: 'HTTP+JSON',
        protocolVersion: '0.3.0',
      },
      {
        url: 'https://aquaidp.xyz/.well-known/mcp',
        protocolBinding: 'MCP',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: 'program-search',
        name: 'Program Search',
        description: 'Search accelerator, grant, fellowship, and startup programs',
        tags: ['programs', 'search', 'accelerators', 'grants', 'fellowships'],
      },
      {
        id: 'question-bank',
        name: 'Question Bank',
        description: 'Browse recurring application questions and universal questions',
        tags: ['questions', 'applications'],
      },
      {
        id: 'rankings',
        name: 'Program Rankings',
        description: 'Get program rankings and heat scores',
        tags: ['programs', 'rankings'],
      },
      {
        id: 'answer-reuse',
        name: 'Answer Reuse',
        description: 'Save, review, and stress-test application answers for reuse across programs',
        tags: ['answers', 'applications', 'reuse'],
      },
      {
        id: 'fit-score',
        name: 'Fit Score',
        description: 'Compare opportunity fit between a profile and programs',
        tags: ['programs', 'fit'],
      },
    ],
    provider: {
      organization: 'Ello Cello LLC',
      url: 'https://aquaidp.xyz',
    },
    authentication: {
      schemes: ['oauth2'],
      credentials: [],
      description:
        'Agent tools run locally in the AQUA companion and take no token or JWT; private answers stay on the user\'s device and approvals happen in the browser. Web sign-in for humans: /.well-known/oauth-authorization-server.',
    },
  }

  return new NextResponse(JSON.stringify(card, null, 2), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}
