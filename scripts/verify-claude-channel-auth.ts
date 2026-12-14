/**
 * Channel login/account boundaries over the real session and a fake SDK:
 * no CLI, network, or real credential. A channel must not offer account
 * OAuth or ask the SDK for an unrelated account's subscription metadata.
 * The resolved plan, not the editable active profile, owns these surfaces.
 *
 * Run: node --import tsx/esm scripts/verify-claude-channel-auth.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OAuthCredentialSource } from '../src/agent/backend.js'
import { resolveClaudeAuth } from '../src/backends/claude/auth.js'
import { memoryClaudeChannels } from '../src/backends/claude/channels.js'
import { openClaudeSession } from '../src/backends/claude/session.js'
import { claudeDeps, fakeClaudeSdk, tick } from './lib/claude-fake-sdk.js'

const home = mkdtempSync(join(tmpdir(), 'dshtui-channel-auth-'))
const TOKEN = 'channel-test-token-never-rendered'
const account = { organization: 'Unrelated account', subscriptionType: 'max', tokenSource: 'claude.ai', apiProvider: 'firstParty' }
const settings = { settings: () => Promise.resolve({}), globalConfig: () => undefined }
let credentialReads = 0
const credentials: OAuthCredentialSource = {
  stored: () => Promise.resolve(true),
  fresh: () => {
    credentialReads += 1
    return Promise.resolve({ access: 'account-test-token-never-rendered', expires: 4_000_000_000_000 })
  },
}

try {
  for (const channel of [
    { baseUrl: 'https://relay.example/anthropic', token: TOKEN },
    { baseUrl: 'https://api.anthropic.com', token: TOKEN },
    { env: { ANTHROPIC_API_KEY: TOKEN } },
  ]) {
    const plan = await resolveClaudeAuth({ CLAUDE_CONFIG_DIR: home }, credentials, { ...settings, channel })
    const channels = memoryClaudeChannels({ active: 'selected', channels: [
      { id: 'selected', name: 'Selected', baseUrl: 'https://relay.example/anthropic', tokenRef: 'CHANNEL_SELECTED_TOKEN' },
      { id: 'other', name: 'Other' },
    ] })
    let accountReads = 0
    let renewals = 0
    const fake = fakeClaudeSdk(undefined, {
      accountInfo: () => { accountReads += 1; return account },
    })
    const debug: string[] = []
    const session = await openClaudeSession(claudeDeps(fake.sdk, {
      channels,
      auth: { plan, renew: () => { renewals += 1; return Promise.resolve(plan) } },
      host: { locale: () => 'en', debug: message => { debug.push(message) } },
    }))
    try {
      await tick()
      assert.equal(session.capabilities.auth!.oauthProvider, undefined, 'channel /login must not offer account OAuth')
      assert.equal(accountReads, 0, 'opening a channel session must not read account metadata')
      const status = await session.capabilities.auth!.status()
      assert.ok(status.lines.some(line => line.includes('/channel')), 'channel /login explains where its credentials are managed')
      assert.deepEqual(await session.capabilities.account!.info(), { tokenSource: 'channel' })
      assert.equal(accountReads, 0, 'reading channel account status must not query the account')
      const diagnostics = session.capabilities.diagnostics!.lines()
      const rendered = JSON.stringify([status, diagnostics, debug])
      assert.ok(!rendered.includes(account.organization) && !rendered.includes(account.subscriptionType), 'the channel does not report a local subscription')
      assert.ok(!rendered.includes(TOKEN) && !rendered.includes('account-test-token-never-rendered'), 'status never renders credentials')
      assert.ok(!rendered.includes('No Claude credential found'), 'a valid channel is not described as signed out')
      channels.setActive('other')
      assert.deepEqual(await session.capabilities.auth!.status(), status, 'editing the active profile does not change the live credential source')
      assert.equal(session.capabilities.auth!.oauthProvider, undefined)
      assert.equal(renewals, 0, 'reading status does not reconnect the session')
      await session.capabilities.auth!.reconnect()
      assert.equal(renewals, 1)
      assert.equal(fake.queries.length, 2)
      assert.equal(accountReads, 0, 'a channel reconnect does not fetch account metadata')
      assert.deepEqual(await session.capabilities.account!.info(), { tokenSource: 'channel' })
    } finally {
      await session.dispose()
    }
  }
  assert.equal(credentialReads, 0, 'channel plans do not read a stored account credential')
  console.log('PASS channel login/status/account stay on the resolved channel plan')

  const plan = await resolveClaudeAuth({ CLAUDE_CONFIG_DIR: home }, credentials, settings)
  const channels = memoryClaudeChannels({ channels: [{ id: 'later', name: 'Later', tokenRef: 'CHANNEL_LATER_TOKEN' }] })
  let accountReads = 0
  let renewals = 0
  const fake = fakeClaudeSdk(undefined, {
    accountInfo: () => { accountReads += 1; return account },
  })
  const session = await openClaudeSession(claudeDeps(fake.sdk, {
    channels,
    auth: { plan, renew: () => { renewals += 1; return Promise.resolve(plan) } },
    host: { locale: () => 'en', debug: () => undefined },
  }))
  try {
    await tick()
    assert.equal(session.capabilities.auth!.oauthProvider, 'anthropic', 'account sessions retain host OAuth')
    assert.equal(accountReads, 1)
    assert.equal((await session.capabilities.account!.info()).subscription, 'max')
    assert.equal(accountReads, 2)
    const status = await session.capabilities.auth!.status()
    assert.ok(status.lines.some(line => line.includes(account.organization)))
    channels.setActive('later')
    assert.equal(session.capabilities.auth!.oauthProvider, 'anthropic', 'an active-profile edit does not reclassify an account session')
    assert.deepEqual(await session.capabilities.auth!.status(), status)
    await session.capabilities.auth!.reconnect()
    assert.equal(renewals, 1, 'account sessions retain credential reconnect')
    assert.equal(fake.queries.length, 2)
    assert.equal(accountReads, 3)
  } finally {
    await session.dispose()
  }
  console.log('PASS account login/status/account and reconnect are preserved')
} finally {
  rmSync(home, { recursive: true, force: true })
}
