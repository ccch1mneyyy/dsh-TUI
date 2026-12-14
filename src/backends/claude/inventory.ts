/** The current query's init catalog plus its live MCP status. */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { AgentInventory } from '../../agent/capabilities.js'
import { rec, type Rec } from './narrow.js'

type InventoryQuery = Pick<Query, 'mcpServerStatus'> & Partial<Pick<Query, 'supportedCommands' | 'supportedAgents'>>
type Scope = AgentInventory['mcpServers'][number]['scope']
const scopeOf = (value: unknown): Scope => value === 'project' || value === 'user' || value === 'local' ? value : null
const names = (value: unknown): readonly string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && item !== '')
  : []

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

export function createClaudeInventory(deps: {
  readonly cwd: string
  configDir(): string
  query(): InventoryQuery
}) {
  let observed: { query: InventoryQuery; init: Rec } | undefined
  return {
    observe(message: unknown): void {
      const init = rec(message)
      if (init?.type === 'system' && init.subtype === 'init') observed = { query: deps.query(), init }
    },
    async read(): Promise<AgentInventory> {
      const query = deps.query()
      const init = observed?.query === query ? observed.init : undefined
      const projectFile = join(deps.cwd, 'CLAUDE.md')
      const nestedFile = join(deps.cwd, '.claude', 'CLAUDE.md')
      const userFile = join(deps.configDir(), 'CLAUDE.md')
      const [servers, commands, agents, projectExists, nestedExists, userExists] = await Promise.all([
        query.mcpServerStatus(), query.supportedCommands?.() ?? [], query.supportedAgents?.() ?? [],
        fileExists(projectFile), fileExists(nestedFile), fileExists(userFile),
      ])
      const initServers = Array.isArray(init?.mcp_servers) ? init.mcp_servers.map(rec) : []
      return {
        mcpServers: servers.map(server => ({
          name: server.name,
          status: server.status,
          ...(server.tools === undefined ? {} : { toolCount: server.tools.length }),
          scope: scopeOf(server.scope ?? server.source ?? initServers.find(row => row?.name === server.name)?.source),
        })),
        // Init fixes the roster; richer catalogs only supply same-name descriptions.
        // Commands include non-skills, and neither catalog supplies skill scopes.
        skills: names(init?.skills).map(name => ({ name, description: commands.find(command => command.name === name)?.description ?? '', scope: null })),
        subagents: names(init?.agents).map(name => ({ name, description: agents.find(agent => agent.name === name)?.description ?? '' })),
        instructionFiles: [
          { path: projectFile, scope: 'project', exists: projectExists },
          ...(nestedExists ? [{ path: nestedFile, scope: 'project' as const, exists: true }] : []),
          { path: userFile, scope: 'user', exists: userExists },
        ],
      }
    },
  }
}
