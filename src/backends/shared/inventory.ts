/** Headless inventory and instruction-file operations, bound to a session. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AgentInventory } from '../../agent/capabilities.js'
import type { AgentSession } from '../../agent/session.js'

export async function inventory(session: AgentSession): Promise<AgentInventory> {
  if (session.capabilities.inventory === undefined) throw new Error('unsupported')
  return session.capabilities.inventory()
}

async function listedInstruction(session: AgentSession, path: string): Promise<void> {
  const view = await inventory(session)
  if (!view.instructionFiles.some(file => file.path === path)) {
    throw new Error('Instruction file is not listed in this session inventory')
  }
}

export async function instructionFile(session: AgentSession, path: string): Promise<{ path: string; text: string }> {
  await listedInstruction(session, path)
  return { path, text: await readFile(path, 'utf8') }
}

export async function instructionFileSave(session: AgentSession, path: string, text: string): Promise<{ path: string }> {
  await listedInstruction(session, path)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
  return { path }
}
