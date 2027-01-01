import { NextResponse } from 'next/server'
import { AGENT_GUIDANCE as G } from '@/lib/agent-guidance.generated.mjs'

export const revalidate = 3600

// Agentic Resource Discovery catalog: lets indexes find the hosted MCP endpoint.
export async function GET() {
  const catalog = {
    entries: [
      {
        identifier: 'urn:air:aquaidp.xyz:server:aqua',
        displayName: 'AQUA MCP server',
        type: 'application/mcp-server-card+json',
        url: G.hosted_mcp.url,
        description:
          'Read-only public catalog of accelerator, grant, fellowship and startup programs: program search and detail, application questions, themes, rankings and acceptance stats.',
      },
    ],
  }

  return NextResponse.json(catalog, {
    headers: {
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    },
  })
}
