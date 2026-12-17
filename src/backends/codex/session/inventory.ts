/** Native, session-scoped catalogs for the host's agent settings page. */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AgentInventory } from '../../../agent/capabilities.js'
import { arr, rec, str, type Rec } from '../narrow.js'
import { CLIENT } from '../protocol/index.js'
import { rpcCode, RPC_ERROR } from '../rpc/client.js'
import type { CodexHub } from '../rpc/hub.js'

function statusOf(server: Rec): AgentInventory['mcpServers'][number]['status'] {
  switch (str(server.runtimeStatus)) {
    case 'connected': return 'connected'
    case 'authenticationRequired': return 'needs-auth'
    case 'disabled': return 'disabled'
    case 'failed': case 'cancelled': return 'failed'
    case 'notStarted': case 'starting': return 'pending'
    default:
      if (server.authStatus === 'notLoggedIn') return 'needs-auth'
      return str(server.toolsError) ? 'failed' : 'pending'
  }
}

export function createCodexInventory(deps: {
  readonly hub: CodexHub
  readonly cwd: string
  readonly codexHome: string
  threadId(): string
}): () => Promise<AgentInventory> {
  const files = [
    { path: resolve(deps.cwd, 'AGENTS.md'), scope: 'project' as const },
    { path: resolve(deps.codexHome, 'AGENTS.md'), scope: 'user' as const },
  ]
  const servers = async (threadId: string): Promise<AgentInventory['mcpServers']> => {
    const rows: AgentInventory['mcpServers'][number][] = []
    let cursor: string | undefined
    do {
      const answer = rec(await deps.hub.call(CLIENT.mcpServerStatusList, { threadId, detail: 'toolsAndAuthOnly', limit: 100, ...(cursor === undefined ? {} : { cursor }) }))
      for (const raw of arr(answer?.data)) {
        const server = rec(raw)
        const name = str(server?.name)
        if (server === undefined || name === undefined) continue
        const tools = rec(server.tools)
        // toolsError means discovery returned no catalog, even with tools: {}.
        rows.push({ name, status: statusOf(server), scope: null, ...(tools === undefined || server.toolsError != null ? {} : { toolCount: Object.keys(tools).length }) })
      }
      cursor = str(answer?.nextCursor)
    } while (cursor !== undefined && cursor !== '')
    return rows
  }
  const skills = async (): Promise<AgentInventory['skills']> => {
    let answer: unknown
    try { answer = await deps.hub.call(CLIENT.skillsList, { cwds: [deps.cwd] }) }
    catch (error) {
      if (rpcCode(error) === RPC_ERROR.methodNotFound) return []
      throw error
    }
    // This is a settings inventory, not a slash-command menu: retain native
    // names, disabled entries and scopes without applying command filters.
    return arr(rec(answer)?.data).flatMap(raw => arr(rec(raw)?.skills)).flatMap(raw => {
      const skill = rec(raw)
      const name = str(skill?.name)
      return name === undefined ? [] : [{ name, description: str(skill?.description) ?? '', scope: str(skill?.scope) ?? null }]
    })
  }
  return async () => {
    const [mcpServers, catalog] = await Promise.all([servers(deps.threadId()), skills()])
    return { mcpServers, skills: catalog, subagents: [], instructionFiles: files.map(file => ({ ...file, exists: existsSync(file.path) })) }
  }
}
