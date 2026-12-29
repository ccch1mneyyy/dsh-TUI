/**
 * Interactive image preview regression: staged-token and transcript
 * thumbnails share one modal overlay (open by click, close by Esc and
 * click-outside), Finder-file/drop paste paths stage conservatively.
 *
 * Run: node --import tsx/esm scripts/verify-image-preview.tsx
 */
import { fileURLToPath } from 'node:url'
process.env.DSH_TUI_LANG = 'en'
process.env.FORCE_COLOR = '0'
// The channel-level cases below drive a REAL `/new` session switch, which
// persists resume/last-used markers — keep them out of the user's ~/.dsh-tui.
// fileURLToPath (not URL.pathname) keeps the drive letter intact on Windows.
const imagePreviewHome = fileURLToPath(new URL('../node_modules/.cache/dsh-tui-image-preview-home', import.meta.url))
process.env.HOME = imagePreviewHome
process.env.USERPROFILE = imagePreviewHome
// Force the deterministic text fallback everywhere: Kitty transport has its
// own regression (verify-terminal-images); THIS script pins interaction.
process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES = '1'

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
mkdirSync(process.env.HOME!, { recursive: true })
import React from 'react'
import xterm from '@xterm/headless'
import fs from 'node:fs'
import { mock } from 'node:test'
import { syncBuiltinESMExports } from 'node:module'
import type { ChatRow } from '../src/dsh-adapter/channel.js'
import type { PromptController } from '../src/components/PromptInput.js'
import type { InjectController } from '../src/dsh-adapter/inject-channel.js'
import type { TuiStatusViewProps } from '../src/dsh-adapter/status.js'
import type { TranscriptImage } from '../src/dsh-adapter/transcript-images.js'

const { loadSharp } = await import('../src/dsh-adapter/sharp.js')
const { stringWidth } = await import('../src/ink/stringWidth.js')
const { settled, sleep, viewportLines } = await import('./lib/term-test.mjs')

const { Terminal: XTerm } = xterm
const [
  { render, AlternateScreen, Box, Text, ThemeProvider },
  { Chat },
  { QuestionStore },
  { TuiDialogStore },
  { ImagePreviewOverlay },
  { clearTranscriptImageCacheForTests, TranscriptImages, transcriptImageLabel },
  { parsePastedImagePath, stageClipboardFilePaths },
  { PromptInput },
  { TuiStatusStore },
  { LOCAL_COMMANDS },
  { createChannel },
  { transcriptImagesOf },
  { PageMargin },
  { presentedImageFacade },
  { applySidePanelOpen, getSidePanelOpen },
] = await Promise.all([
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/dsh-adapter/dialogs.js'),
  import('../src/components/ImagePreviewOverlay.js'),
  import('../src/components/messages/TranscriptImages.js'),
  import('../src/utils/pastedImagePath.js'),
  import('../src/components/PromptInput.js'),
  import('../src/dsh-adapter/status.js'),
  import('../src/commands.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/dsh-adapter/transcript-images.js'),
  import('../src/components/PageMargin.js'),
  import('../src/components/messages/presentedImage.js'),
  import('../src/tuiDisplayPrefs.js'),
])

const sharp = await loadSharp()
if (sharp === undefined) {
  console.log('SKIP interactive image regression: optional sharp decoder is unavailable')
  process.exit(0)
}

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`ok   ${name}`)
  else {
    failures++
    console.error(`FAIL ${name}${detail === '' ? '' : `\n      ${detail}`}`)
  }
}

{
  const chatSource = readFileSync(new URL('../src/screens/Chat.tsx', import.meta.url), 'utf8')
  const previewModalGuard = chatSource.indexOf("if (overlay.kind === 'image-preview') {")
  const mouseSelectionEsc = chatSource.indexOf('clearMouseSelection()')
  check('chat: preview modal consumes Esc before transcript mouse selection',
    previewModalGuard !== -1 && mouseSelectionEsc > previewModalGuard,
    `preview=${previewModalGuard}, selection=${mouseSelectionEsc}`)
  check('chat: any preview card (modal or caret peek) owns the global graphics budget while open',
    chatSource.includes('activePreview === null && statusViews.map(view => (')
      && chatSource.includes('suppressImageGraphics={activePreview !== null}'))
  check('chat: adapter command outcomes own draft-consumption semantics',
    chatSource.includes('outcome.consumeDraft'))
  check('chat: modal preview owns o shortcut while caret peek leaves typing to prompt',
    chatSource.includes("imagePreviewOpenRef.current?.()") &&
      chatSource.includes('openOriginalRef={activePreview.peek ? undefined : imagePreviewOpenRef}'))
  const previewGuard = chatSource.indexOf('const previewOwnsKeys')
  const sidePanelCall = chatSource.indexOf('&& sidePanel.handleKey(input, key, event)', previewGuard)
  check('chat: modal preview bypasses side-panel key capture before its own handler',
    previewGuard !== -1 && sidePanelCall > previewGuard,
    `preview=${previewGuard}, panel=${sidePanelCall}`)
}

// --- parsePastedImagePath: conservative drop-path recognition --------------
{
  const home = (await import('node:os')).homedir()
  const cases: Array<[string, string | null]> = [
    ['/tmp/a.png', '/tmp/a.png'],
    ['/tmp/a.PNG \n', '/tmp/a.PNG'],
    ['/tmp/with\\ space.jpeg', '/tmp/with space.jpeg'],
    ["'/tmp/a b.webp'", '/tmp/a b.webp'],
    ['"/tmp/a b.gif"', '/tmp/a b.gif'],
    ['"/tmp/a\\\\b.png"', '/tmp/a\\b.png'],
    ['"/tmp/a\\ b.png"', null],
    ['"/tmp/a\\q.png"', null],
    ['~/pic.png', `${home}/pic.png`],
    ['D:\\shots\\a.png', 'D:\\shots\\a.png'],
    ['D:/shots/a.PNG', 'D:/shots/a.PNG'],
    ['D:\\shots\\a b.png', null],
    ['D:\\shots\\notes.txt', null],
    ['/tmp/a.png /tmp/b.png', null],
    ['see /tmp/a.png', null],
    ['/tmp/notes.txt', null],
    ['relative.png', null],
    ['"/tmp/unterminated.png', null],
    ['/tmp/dangling.png\\', null],
    ['/tmp/multi\nline.png', null],
  ]
  check('parse: conservative single-image-path recognition',
    cases.every(([input, want]) => parsePastedImagePath(input) === want),
    JSON.stringify(cases.map(([input]) => [input, parsePastedImagePath(input)])))
}

// --- stageClipboardFilePaths: image files stage, others stay paths ---------
{
  let sequence = 0
  const outcome = await stageClipboardFilePaths(
    ['/tmp/a.png', '/tmp/notes.txt', '/tmp/broken.png', '/tmp/b.jpg'],
    async path => {
      if (path.includes('broken')) throw new Error('stage refused')
      sequence += 1
      return `[Image #${sequence}]`
    },
    path => `@${path}`,
  )
  check('files: images become tokens in offer order, others keep the path insert',
    JSON.stringify(outcome.parts.map(part => part.value))
      === JSON.stringify(['[Image #1]', '@/tmp/notes.txt', '@/tmp/broken.png', '[Image #2]']),
    JSON.stringify(outcome))
  check('files: staged tokens and the last failure are reported',
    JSON.stringify(outcome.staged) === JSON.stringify(['[Image #1]', '[Image #2]']) && outcome.failure === 'stage refused')

  sequence = 0
  const capped = await stageClipboardFilePaths(
    ['/tmp/a.png', '/tmp/b.png', '/tmp/c.png'],
    async () => `[Image #${++sequence}]`,
    path => `@${path}`,
    2,
  )
  check('files: Finder batches never stage past the remaining draft limit',
    sequence === 2
      && JSON.stringify(capped.parts.map(part => part.value))
        === JSON.stringify(['[Image #1]', '[Image #2]', '@/tmp/c.png'])
      && capped.failureCode === 'image-limit',
    JSON.stringify(capped))
}


const png = new Uint8Array(await sharp({
  create: { width: 16, height: 8, channels: 4, background: { r: 40, g: 90, b: 200, alpha: 1 } },
}).png().toBuffer())

// --- channel: staging numbering, limits, session-switch fence, stale token --
{
  type Deferred = { resolve: (value: unknown) => void; reject: (error: Error) => void }
  const pendingSaves: Deferred[] = []
  const savedInputs: unknown[] = []
  let commandDefinition = {
    name: 'probe',
    description: 'Probe image admission',
    input: { hint: '', images: true },
  }
  let commandExecutions = 0
  let commandImages: readonly { data: string; name?: string }[] = []
  const deliveredMessages: unknown[] = []
  let imageReads = 0
  let unreadableName: string | undefined
  let readBarrier: Promise<void> | undefined
  let grantsAllow = true
  const savedRef = (index: number) => ({
    attachmentId: `sha256:${String(index).repeat(64).slice(0, 64)}`,
    mediaType: 'image/png',
    bytes: 4,
    width: 1,
    height: 1,
    name: `save-${index}.png`,
  })
  const attachments = {
    imageLimits: {
      maxImageBytes: 1024 * 1024,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 4 * 1024 * 1024,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    saveImage: (input: unknown) => {
      savedInputs.push(input)
      return new Promise((resolve, reject) => { pendingSaves.push({ resolve, reject }) })
    },
    readImage: async (ref: { bytes: number; name?: string }) => {
      imageReads += 1
      if (readBarrier !== undefined) await readBarrier
      if (ref.name === unreadableName) throw new Error('fixture unreadable')
      return { data: new Uint8Array(ref.bytes).fill(7) }
    },
  }
  const commandService = {
    list: () => [commandDefinition],
    find: (_agent: unknown, name: string) => name === 'probe' ? commandDefinition : undefined,
    async execute(
      _agent: unknown,
      _line: string,
      images: readonly { data: string; name?: string }[],
      _signal: AbortSignal,
    ) {
      commandExecutions += 1
      commandImages = images
      return { commandId: 'fixture', result: { kind: 'success', text: 'accepted' } }
    },
  }
  const makeAgent = (id: string) => ({
    id,
    status: 'idle',
    session: { id, seq: 0, events: [] },
    ctx: { on: () => () => {} },
    followup(message: unknown) { deliveredMessages.push(message) },
    steer() {},
    cancel() {},
  })
  const ctx = {
    on: () => () => {},
    get: (name: string) =>
      name === 'attachments'
        ? attachments
        : name === 'commands'
          ? commandService
          : name === 'tuiPluginHost'
            ? { grants: { allows: () => grantsAllow } }
        : name === 'agents'
          ? { create: async () => ({ agent: makeAgent('fresh-session'), dispose: async () => {} }) }
          : undefined,
    logger: { warn() {}, info() {}, error() {} },
  }
  const channel = createChannel(ctx as never, makeAgent('old-session') as never, {
    model: 'fixture-model',
    cwd: '/tmp',
    provider: 'fixture-provider',
    activity: false,
  })
  const stageOne = (name: string, path?: string) =>
    channel.stageComposerImage(
      {
        data: new Uint8Array([1, 2, 3, 4]),
        mediaType: 'image/png',
        name,
        ...(path === undefined ? {} : { path }),
      },
      channel.stagedImageGeneration(),
    )

  check('channel: stagedImageLimits exposes the profile byte limit',
    channel.stagedImageLimits()?.maxImageBytes === 1024 * 1024)

  // Durable staging returns opaque, non-reusable capabilities; presentation
  // numbering belongs to PromptInput and a rejected save returns no handle.
  const first = stageOne('a.png', '/tmp/pasted/a.png')
  await settled(() => pendingSaves.length === 1)
  pendingSaves[0]!.resolve(savedRef(1))
  const firstHandle = await first
  // The source path is TUI-side display metadata: the preview card shows
  // it, the transcript projection of the same attachment shows it, and the
  // attachment store never sees it.
  check('channel: a staged image keeps its source path for the preview card',
    channel.stagedImage(firstHandle.stageId)?.path === '/tmp/pasted/a.png')
  check('channel: the transcript projection of that attachment carries the same path',
    transcriptImagesOf(
      [{ type: 'image', attachment: savedRef(1) }] as never,
      () => attachments,
    )[0]?.path === '/tmp/pasted/a.png')
  check('channel: the attachment store never receives the path',
    savedInputs.length === 1 && !('path' in (savedInputs[0] as object)),
    JSON.stringify(Object.keys(savedInputs[0] as object)))
  const second = stageOne('broken.png')
  await settled(() => pendingSaves.length === 2)
  pendingSaves[1]!.reject(new Error('admission refused'))
  await assert.rejects(second, /admission refused/u)
  const third = stageOne('c.png')
  await settled(() => pendingSaves.length === 3)
  pendingSaves[2]!.resolve(savedRef(3))
  const thirdHandle = await third
  check('channel: successful saves receive distinct live capabilities',
    firstHandle.stageId !== thirdHandle.stageId &&
    channel.stagedImage(firstHandle.stageId) !== undefined &&
    channel.stagedImage(thirdHandle.stageId) !== undefined)
  check('channel: an image staged without a path has none',
    channel.stagedImage(thirdHandle.stageId)?.path === undefined)

  // The session-switch fence: a save resolving AFTER /new must not register
  // its token (or bump the fresh session's sequence).
  const inFlight = stageOne('stale.png')
  inFlight.catch(() => {})
  await settled(() => pendingSaves.length === 4)
  assert.equal(await channel.newSession(), true, 'fixture /new must switch')
  pendingSaves[3]!.resolve(savedRef(4))
  await assert.rejects(inFlight, /session changed/u)
  check('channel: a save landing after /new registers nothing',
    channel.stagedImage(firstHandle.stageId) === undefined &&
    channel.stagedImage(thirdHandle.stageId) === undefined)
  const fresh = stageOne('fresh.png')
  await settled(() => pendingSaves.length === 5)
  pendingSaves[4]!.resolve(savedRef(5))
  const freshHandle = await fresh
  check('channel: the fresh session capability is live and never reuses an old id',
    freshHandle.stageId !== firstHandle.stageId &&
    channel.stagedImage(freshHandle.stageId) !== undefined)

  const freshSecond = stageOne('fresh-b.png')
  await settled(() => pendingSaves.length === 6)
  pendingSaves[5]!.resolve(savedRef(6))
  const freshSecondHandle = await freshSecond
  const commandRefs = [
    { token: '[Image #1]', stageId: freshHandle.stageId },
    { token: '[Image #2]', stageId: freshSecondHandle.stageId },
  ]
  const runProbe = () => channel.runExternalCommandOutcome(
    'probe',
    ' [Image #1] [Image #2]',
    commandRefs,
  )

  // Metadata admission is atomic and precedes reads/base64. A batch that is
  // too large must neither touch storage nor partially invoke the handler.
  attachments.imageLimits.maxImagesPerMessage = 1
  const beforeLimitReads = imageReads
  const limited = await runProbe()
  check('channel: command image count limits reject before storage reads',
    limited?.kind === 'error' && limited.consumeDraft === false
      && imageReads === beforeLimitReads && commandExecutions === 0,
    JSON.stringify({ limited, imageReads, commandExecutions }))

  attachments.imageLimits.maxImagesPerMessage = 4
  attachments.imageLimits.maxMessageImageBytes = 7
  const beforeBytesReads = imageReads
  const bytesLimited = await runProbe()
  check('channel: command aggregate byte limits reject before storage reads',
    bytesLimited?.kind === 'error' && bytesLimited.consumeDraft === false
      && imageReads === beforeBytesReads && commandExecutions === 0,
    JSON.stringify({ bytesLimited, imageReads, commandExecutions }))

  attachments.imageLimits.maxMessageImageBytes = 16
  unreadableName = 'save-6.png'
  const unreadable = await runProbe()
  check('channel: one unreadable command image aborts the whole invocation',
    unreadable?.kind === 'error' && unreadable.consumeDraft === false
      && commandExecutions === 0,
    JSON.stringify({ unreadable, imageReads, commandExecutions }))

  unreadableName = undefined
  const accepted = await runProbe()
  check('channel: a complete command image batch executes once in text order',
    accepted?.kind === 'success' && accepted.consumeDraft === true
      && commandExecutions === 1
      && commandImages.length === 2
      && commandImages[0]?.name === 'save-5.png'
      && commandImages[1]?.name === 'save-6.png',
    JSON.stringify({ accepted, commandExecutions, commandImages }))

  // A command line whose [Image #N] has no live staging is plain text plus a
  // warning, as on the submit path; the command still executes without images.
  const beforeStaleExecutions = commandExecutions
  const beforeStaleNotices = channel.notifications.length
  const stale = await channel.runExternalCommandOutcome('probe', ' [Image #9]', commandRefs)
  const staleNotices = channel.notifications.slice(beforeStaleNotices)
  check('channel: a command with an unstaged token warns and still executes without images',
    stale?.kind === 'success' && commandExecutions === beforeStaleExecutions + 1
      && (commandImages?.length ?? 0) === 0
      && staleNotices.some(item => item.text.includes('[Image #9]')),
    JSON.stringify({ stale, commandExecutions, commandImages, staleNotices }))

  const legacyText = await channel.runExternalCommand('probe', '')
  check('channel: public scene command API retains its legacy text result',
    legacyText === 'accepted', JSON.stringify(legacyText))

  // Definition identity is rechecked after asynchronous attachment reads:
  // unloading/replacing a same-name registration may not inherit an already
  // prepared and authorized batch.
  let releaseRead = (): void => {}
  readBarrier = new Promise<void>(resolve => { releaseRead = resolve })
  const beforeSwapReads = imageReads
  const beforeSwapExecutions = commandExecutions
  const swapped = runProbe()
  await settled(() => imageReads > beforeSwapReads)
  commandDefinition = { ...commandDefinition }
  releaseRead()
  const swappedOutcome = await swapped
  readBarrier = undefined
  check('channel: a command definition swap during image reads stale-drops',
    swappedOutcome?.kind === 'error' && swappedOutcome.consumeDraft === false
      && commandExecutions === beforeSwapExecutions,
    JSON.stringify({ swappedOutcome, commandExecutions }))

  let releaseGrantRead = (): void => {}
  readBarrier = new Promise<void>(resolve => { releaseGrantRead = resolve })
  const beforeGrantReads = imageReads
  const beforeGrantExecutions = commandExecutions
  const revoked = runProbe()
  await settled(() => imageReads > beforeGrantReads)
  grantsAllow = false
  releaseGrantRead()
  const revokedOutcome = await revoked
  readBarrier = undefined
  grantsAllow = true
  check('channel: a grant revoked during image reads blocks execution',
    revokedOutcome?.kind === 'error' && revokedOutcome.consumeDraft === false
      && commandExecutions === beforeGrantExecutions,
    JSON.stringify({ revokedOutcome, commandExecutions }))

  const legacyStaging = channel.stageImage({
    data: new Uint8Array([1, 2, 3, 4]),
    mediaType: 'image/png',
    name: 'legacy-scene.png',
  })
  await settled(() => pendingSaves.length === 7)
  pendingSaves[6]!.resolve(savedRef(7))
  const legacyToken = await legacyStaging
  const beforeLegacyDelivery = deliveredMessages.length
  channel.submit(`legacy scene ${legacyToken}`)
  await settled(() => deliveredMessages.length === beforeLegacyDelivery + 1)
  const legacyMessage = deliveredMessages.at(-1) as
    | { content?: readonly { type?: string; text?: string }[] }
    | undefined
  check('channel: public stageImage token still submits a real image block',
    legacyToken === '[Image #1]'
      && legacyMessage?.content?.some(block => block.type === 'image') === true
      && legacyMessage.content.some(block => block.type === 'text' && block.text?.includes(legacyToken) === true),
    JSON.stringify({ legacyToken, legacyMessage }))

  // A stale placeholder in submitted text warns loudly (and still sends).
  channel.submit('please look at [Image #7]')
  check('channel: submitting an unstaged token raises a visible warning',
    await settled(() => channel.notifications.some(item =>
      item.text.includes('[Image #7]') && item.text.includes('no longer staged'))),
    JSON.stringify(channel.notifications))

  const notificationCount = channel.notifications.length
  channel.submit('!echo ignored', [{ token: '[Image #1]', stageId: freshHandle.stageId }])
  check('channel: non-UI shell callers reject image capabilities loudly',
    channel.notifications.length === notificationCount + 1
      && channel.notifications.at(-1)?.text.includes('Shell commands') === true,
    JSON.stringify(channel.notifications.at(-1)))
}

// --- shared fixtures --------------------------------------------------------

const readCounts = new Map<string, number>()
function fakeImage(id: string, name: string, fail = false): TranscriptImage {
  return {
    id,
    width: 16,
    height: 8,
    name,
    mediaType: 'image/png',
    async read() {
      readCounts.set(id, (readCounts.get(id) ?? 0) + 1)
      if (fail) throw new Error('fixture read failed')
      return png
    },
  }
}

{
  const image = fakeImage('sha256:label', '\u001b[31msafe\u001b[0m\n🌈\u001b]0;hidden\u0007')
  check('image label: ANSI sequences are removed and whitespace is folded',
    transcriptImageLabel(image) === 'safe 🌈')
  const longLabel = transcriptImageLabel({ ...image, name: `${'a'.repeat(79)}🌈.png` })
  check('image label: truncation respects terminal cells and preserves Unicode',
    stringWidth(longLabel) <= 80 && longLabel.isWellFormed() && longLabel.endsWith('…'), longLabel)
}

const COLS = 80
const ROWS = 30
// CSI-u: Ctrl+Shift+E (E=69, modifier 6 = ctrl+shift).
const CTRL_SHIFT_E = '\x1b[69;6u'
const CTRL_G = '\x07'

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  onFrame?: () => void
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.terminal.write(String(chunk), () => {
      this.onFrame?.()
      callback()
    })
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

type Screen = {
  readonly text: () => string
  readonly find: (needle: string) => { row: number; col: number } | null
}
function screenOf(terminal: InstanceType<typeof XTerm>, rows: number): Screen {
  const lines = (): string[] => viewportLines(terminal, rows)
  return {
    text: () => lines().join('\n'),
    find: needle => {
      const all = lines()
      for (let row = 0; row < all.length; row++) {
        const col = all[row]!.indexOf(needle)
        if (col !== -1) return { row, col }
      }
      return null
    },
  }
}

// --- overlay component: metadata fallback without attachment reads --------
{
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: 30, rows: 10, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  stdout.columns = 30
  stdout.rows = 10
  const app = await render(
    // The overlay is an absolute layer; give it the sized ancestor Chat's
    // root Box provides in production.
    <Box width={30} height={10}>
      <ImagePreviewOverlay image={fakeImage('sha256:narrow', 'narrow.png')} onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, 10)
  check('overlay: narrow terminal renders the metadata card',
    await settled(() =>
      screen.text().includes('narrow.png') &&
      screen.text().includes('— PNG · 16×8')),
    screen.text())
  check('overlay: narrow terminal reserves no graphics box',
    !screen.text().includes('[Loading'))
  check('overlay: the metadata-only card never reads pixels',
    (readCounts.get('sha256:narrow') ?? 0) === 0)
  app.rerender(
    <Box width={1} height={10}>
      <ImagePreviewOverlay image={fakeImage('sha256:one-column', 'tiny.png')} onClose={() => {}} />
    </Box>,
  )
  check('overlay: a one-column region retains a single border corner without overflow',
    await settled(() => screen.text().split('\n').some(line => line.trimEnd() === '╭')),
    screen.text())
  check('overlay: a one-column region never reads pixels',
    (readCounts.get('sha256:one-column') ?? 0) === 0)
  await app.unmount()
  terminal.dispose()
}
{
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={fakeImage('sha256:ready', 'ready.png')} onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  check('overlay: graphics-disabled wide fallback shows metadata immediately',
    await settled(() =>
      screen.text().includes('[Image · ready.png]') &&
      !screen.text().includes('[Loading ready.png]')),
    screen.text())
  check('overlay: graphics-disabled wide preview never reads pixels',
    (readCounts.get('sha256:ready') ?? 0) === 0)
  await app.unmount()
  terminal.dispose()
}
{
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={fakeImage('sha256:bad', 'bad.png', true)} onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  check('overlay: an unreadable attachment still has a metadata fallback',
    await settled(() => screen.text().includes('[Image · bad.png]')),
    screen.text())
  check('overlay: the metadata fallback never attempts the failing read',
    (readCounts.get('sha256:bad') ?? 0) === 0)
  check('overlay: header metadata does not depend on attachment reads',
    screen.text().includes('— PNG · 16×8'))
  await app.unmount()
  terminal.dispose()
}
{
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const big = { ...fakeImage('sha256:big', 'big.png'), width: 4000, height: 3000, bytes: 19456 }
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={big} title="Image #7" onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await settled(() => screen.text().includes(' — PNG · '))
  check('overlay: the border title reads token — format · size · bytes · name',
    screen.text().includes('Image #7 — PNG · 4000×3000 · 19.0 KB · big.png'), screen.text())
  const lines = screen.text().split('\n')
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex(line => line.includes('╰'))
  const left = top === -1 ? -1 : lines[top]!.indexOf('╭')
  const right = top === -1 ? -1 : lines[top]!.lastIndexOf('╮')
  check('overlay: a large image uses a larger 95% viewport budget without filling the whole region',
    top !== -1 && bottom !== -1 && left !== -1 && right !== -1
      && (right - left + 1) <= Math.floor(COLS * 0.95)
      && (bottom - top + 1) <= Math.floor(ROWS * 0.95)
      && (right - left + 1) > Math.floor(COLS * 0.7)
      && (bottom - top + 1) > Math.floor(ROWS * 0.8),
    JSON.stringify({ top, bottom, left, right, COLS, ROWS }))
  await app.unmount()
  terminal.dispose()
}
{
  // A small image with a long file name and a source path: the card widens
  // to the title (the image never squeezes the name) and the path takes the
  // bottom row with its head and tail kept.
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const longName = 'screenshot-2026-09-03-at-12.34.56.png'
  const longPath = `/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/dsh-tui-paste-Ab12Cd/${longName}`
  const small = { ...fakeImage('sha256:small', longName), bytes: 2048, path: longPath }
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={small} title="Image #3" onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await settled(() => screen.text().includes('Open original: '))
  const lines = screen.text().split('\n')
  const top = lines.find(line => line.includes('╭'))
  check('overlay: a small image never squeezes the title — the card widens to fit it',
    top !== undefined && top.includes(`Image #3 — PNG · 16×8 · 2.0 KB · ${longName} ─`), top ?? '')
  const pathIndex = lines.findIndex(line => line.includes('Open original: '))
  const pathLine = lines[pathIndex] ?? ''
  const bottom = lines.findIndex(line => line.includes('╰'))
  const imageIndex = lines.findIndex(line => line.includes(`[Image · `))
  check('overlay: the source path sits on the card\'s bottom row, below the image',
    pathIndex !== -1 && imageIndex !== -1 && imageIndex < pathIndex && pathIndex === bottom - 1,
    JSON.stringify({ pathIndex, imageIndex, bottom }))
  check('overlay: a long path keeps its head and tail and elides the middle',
    pathLine.includes('Open original: /var/folders/zz/') && pathLine.includes('…')
      && pathLine.includes('12.34.56.png') && !pathLine.includes('dsh-tui-paste'),
    pathLine)
  await app.unmount()
  terminal.dispose()
}
{
  // A `present` deliverable carries a RAW file path: a newline in the name or
  // path must be folded to one space before it reaches the border, or the
  // title breaks across two rows and the original row clips at the newline.
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const evilName = 'line1\nline2-EVIL.png'
  const evilPath = '/tmp/line1\nline2-EVIL.png'
  const evil = { ...fakeImage('sha256:newline', evilName), bytes: 174, path: evilPath, pathIsOriginal: true }
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={evil} onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await settled(() => screen.text().includes('Open original: '))
  const lines = screen.text().split('\n')
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex(line => line.includes('╰'))
  const pathIndex = lines.findIndex(line => line.includes('Open original: '))
  const pathLine = pathIndex === -1 ? '' : lines[pathIndex]!
  check('overlay: a newline in the name keeps the border title on one row',
    top !== -1 && lines[top]!.includes('line1 line2-EVIL.png')
      && lines[top]!.trimEnd().endsWith('╮'),
    lines[top] ?? '')
  check('overlay: a newline in the path keeps the original row complete',
    pathLine.includes('/tmp/line1 line2-EVIL.png') && pathIndex + 1 === bottom, pathLine)
  check('overlay: display sanitization leaves the raw path untouched',
    evil.path === evilPath && pathLine.includes('line2-EVIL.png'), evil.path)
  await app.unmount()
  terminal.dispose()
}
{
  // A title wider than the whole region: the file name is shortened in its
  // middle (extension kept) and the card stays inside the region.
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const hugeName = `${'x'.repeat(110)}.png`
  const huge = { ...fakeImage('sha256:huge', hugeName), bytes: 2048 }
  const app = await render(
    <Box width={COLS} height={ROWS}>
      <ImagePreviewOverlay image={huge} title="Image #4" onClose={() => {}} />
    </Box>,
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await settled(() => screen.text().includes(' — PNG · '))
  const top = screen.text().split('\n').find(line => line.includes('╭')) ?? ''
  check('overlay: an over-wide title shortens the file name in its middle and keeps the extension',
    top.includes('Image #4 — PNG · 16×8 · 2.0 KB · xxxx') && top.includes('…') && top.includes('.png ')
      && top.indexOf('╮') !== -1 && top.indexOf('╮') < COLS,
    top)
  await app.unmount()
  terminal.dispose()
}
{
  clearTranscriptImageCacheForTests()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  // Tall-ish first image: height-limited fit → the tallest card the region
  // allows. Wide second image: width-limited fit → a much shorter card of
  // the same width, so the rows the first card vacates sit below the second.
  const tall = { ...fakeImage('sha256:tall', 'tall.png'), width: 5000, height: 3400 }
  const wide = { ...fakeImage('sha256:wide', 'wide.png'), width: 9000, height: 3000 }
  const tree = (image: TranscriptImage) => (
    <Box width={COLS} height={ROWS} flexDirection="column">
      {Array.from({ length: ROWS }, (_, i) => <Text key={i}>{'#'.repeat(COLS)}</Text>)}
      <ImagePreviewOverlay image={image} onClose={() => {}} />
    </Box>
  )
  const app = await render(
    tree(tall),
    { stdin: new FakeStdin() as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await settled(() => screen.text().includes('tall.png'))
  const before = screen.text().split('\n')
  const oldTop = before.findIndex(line => line.includes('╭'))
  const oldBottom = before.findIndex((line, i) => i > oldTop && line.includes('╰'))
  app.rerender(tree(wide))
  await settled(() => screen.text().includes('wide.png'))
  await sleep(200)
  const lines = screen.text().split('\n')
  const top = lines.findIndex(line => line.includes('╭'))
  const bottom = lines.findIndex((line, i) => i > top && line.includes('╰'))
  // Rows the first card occupied but the second does not must show the
  // underlying '#' row again — no leftover borders, title or hint.
  const vacated = lines.filter((_, i) => i >= oldTop && i <= oldBottom && (i < top || i > bottom))
  const clean = vacated.every(line => line === '#'.repeat(COLS))
  check('overlay: switching to a shorter card repaints the rows the taller card vacated',
    oldBottom > bottom && vacated.length > 0 && clean && !screen.text().includes('tall.png'),
    JSON.stringify({ oldTop, oldBottom, top, bottom, vacatedRows: vacated.length, sample: vacated.filter(l => l !== '#'.repeat(COLS)).slice(0, 2) }))
  await app.unmount()
  terminal.dispose()
}

// Modal suppression must preserve lazy metadata fallback when lifted.
{
  clearTranscriptImageCacheForTests()
  const image = fakeImage('sha256:suppressed', 'suppressed.png')
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(
    <TranscriptImages images={[image]} suppressGraphics />,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  await sleep(100)
  check('transcript: modal suppression performs no thumbnail read',
    (readCounts.get(image.id) ?? 0) === 0,
    `reads=${readCounts.get(image.id) ?? 0}`)
  app.rerender(<TranscriptImages images={[image]} />)
  await sleep(100)
  check('transcript: graphics-disabled thumbnails stay lazy after suppression ends',
    (readCounts.get(image.id) ?? 0) === 0,
    `reads=${readCounts.get(image.id) ?? 0}`)
  await app.unmount()
  terminal.dispose()
}

// --- Chat integration: one shared overlay for composer + transcript --------
function makeChannel() {
  const staged = new Map<string, TranscriptImage>([
    ['stage-1', fakeImage('sha256:staged', 'staged.png')],
  ])
  return {
    version: 0,
    rows: [
      // Plain transcript text for the backdrop checks: faint while the
      // preview is open, plain again once it closes.
      { id: 0, kind: 'user', text: '§ backdrop probe text', images: [] },
      { id: 1, kind: 'user', text: '', images: [{ ...fakeImage('sha256:sent', 'sent.png'), width: 20, height: 16 }] },
    ] as ChatRow[],
    status: 'idle' as const,
    sessionTitle: 'probe',
    agentId: 'probe',
    agentBindingGeneration: 0,
    model: 'model-00',
    provider: 'fake-provider',
    tokens: { input: 0, output: 0 },
    cwd: '/tmp/demo',
    displayCwd: '/tmp/demo',
    gitBranch: 'main',
    working: false,
    spinnerMode: 'requesting' as const,
    responseChars: 0,
    activeToolCount: 0,
    mode: { id: 'default', plan: false },
    modeIndex: 0,
    cycleMode() {},
    turnStart: 0,
    lastUserText: '',
    pending: [],
    commandList: LOCAL_COMMANDS,
    commandCompletions: () => [],
    notifications: [],
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    subscribe: () => () => {},
    submit() {},
    steer() {},
    cancel() {},
    clear() {},
    notify() {},
    pushLocal(title: string, lines: readonly string[]) {
      this.rows.push({ id: this.rows.length, kind: 'local', text: title })
      for (const line of lines) this.rows.push({ id: this.rows.length, kind: 'local-output', text: line })
    },
    stagedImageGeneration: () => 0,
    stageImage: async () => '[Image #1]',
    stageComposerImage: async () => ({ stageId: 'stage-1' }),
    discardStagedImage() {},
    hasStagedImage: (stageId: string) => staged.has(stageId),
    stagedImage: (stageId: string) => staged.get(stageId),
    stagedImageLimits: () => ({
      maxImageBytes: 1024 * 1024,
      maxImagesPerMessage: 4,
      maxImageDimension: 8192,
      maxImagePixels: 64_000_000,
    }),
    listModels: () => Promise.resolve([]),
    listSessions: () => [],
    setResumeTarget: () => {},
  }
}

// Draft gallery navigation must not turn token navigation into draft edits.
{
  const draftGallery = new Map([
    ['gallery-1', fakeImage('sha256:draft-gallery-1', 'draft-first.png')],
    ['gallery-2', fakeImage('sha256:draft-gallery-2', 'draft-second.png')],
  ])
  let stagedCount = 0
  const channel = { ...makeChannel(),
    stageComposerImage: async () => ({ stageId: `gallery-${++stagedCount}` }),
    hasStagedImage: (id: string) => draftGallery.has(id),
    stagedImage: (id: string) => draftGallery.get(id),
  }
  const imagePath = `${process.env.HOME}/draft-gallery.png`
  writeFileSync(imagePath, png)
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(<AlternateScreen>
    <Chat channel={channel as never} questionStore={new QuestionStore()} onExit={() => {}} fullscreen />
  </AlternateScreen>, { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false })
  const screen = screenOf(terminal, ROWS)
  try {
    await settled(() => screen.text().includes('model-00'))
    for (const number of [1, 2]) {
      stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
      check(`draft gallery: staged token ${number} is live`, await settled(() => screen.text().includes(`[Image #${number}]`)))
    }
    const clickText = (value: string): void => {
      const point = screen.find(value)
      assert.ok(point, `${value}: ${screen.text()}`)
      stdin.write(`\x1b[<0;${point.col + 1};${point.row + 1}M\x1b[<0;${point.col + 1};${point.row + 1}m`)
    }
    clickText('[Image #1]')
    check('draft gallery: caret peek shows both capability-backed tokens', await settled(() => screen.text().includes('1/2')), screen.text())
    clickText('›')
    check('draft gallery: next mouse control opens the second image modal',
      await settled(() => screen.text().includes('2/2') && screen.text().includes('draft-second.png')), screen.text())
    stdin.write('\x1b[D')
    check('draft gallery: modal arrows change images, not the prompt caret', await settled(() => screen.text().includes('1/2')))
    stdin.write('\x1b')
    check('draft gallery: Esc closes the modal without reopening the original peek',
      await settled(() => !screen.text().includes(' — PNG · ') && screen.text().includes('[Image #1]') && screen.text().includes('[Image #2]')), screen.text())
    check('draft gallery: disabled graphics never read attachment bytes',
      [...draftGallery.values()].every(image => (readCounts.get(image.id) ?? 0) === 0))
  } finally { stdout.isTTY = false; await app.unmount(); terminal.dispose() }
}

// Modal `o` shortcut triggers the open-original path without firing during caret peek.
{
  const broken = fakeImage('sha256:open-shortcut', 'shortcut.png', true)
  const gallery = new Map([
    ['open-1', broken],
    ['open-2', fakeImage('sha256:open-shortcut-2', 'other.png', true)],
  ])
  let stagedCount = 0
  const channel = { ...makeChannel(),
    stageComposerImage: async () => ({ stageId: `open-${++stagedCount}` }),
    hasStagedImage: (id: string) => gallery.has(id),
    stagedImage: (id: string) => gallery.get(id),
  }
  const imagePath = `${process.env.HOME}/open-shortcut.png`
  writeFileSync(imagePath, png)
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(<AlternateScreen>
    <Chat channel={channel as never} questionStore={new QuestionStore()} onExit={() => {}} fullscreen />
  </AlternateScreen>, { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false })
  const screen = screenOf(terminal, ROWS)
  try {
    await settled(() => screen.text().includes('model-00'))
    for (const number of [1, 2]) {
      stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
      await settled(() => screen.text().includes(`[Image #${number}]`))
    }
    const clickText = (value: string): void => {
      const point = screen.find(value)
      assert.ok(point, `${value}: ${screen.text()}`)
      stdin.write(`\x1b[<0;${point.col + 1};${point.row + 1}M\x1b[<0;${point.col + 1};${point.row + 1}m`)
    }
    // Caret peek does not advertise or intercept `o`.
    clickText('[Image #1]')
    await settled(() => screen.text().includes('1/2'))
    check('open shortcut: caret peek does not show [o] hint', !screen.text().includes('[o]'), screen.text())
    // Promote to modal via next/prev control, then press `o`.
    clickText('›')
    await settled(() => screen.text().includes('2/2') && screen.text().includes('[o]'))
    stdin.write('\x1b[D')
    await settled(() => screen.text().includes('1/2') && screen.text().includes('shortcut.png'))
    const readsBefore = readCounts.get(broken.id) ?? 0
    stdin.write('o')
    check('open shortcut: modal o triggers original export and surfaces failure state',
      await settled(() => (readCounts.get(broken.id) ?? 0) === readsBefore + 1 && screen.text().includes('Could not open original; retry')),
      screen.text())
  } finally { stdout.isTTY = false; await app.unmount(); terminal.dispose() }
}

// R4: split side panel focused while the image modal is still on top. The
// modal owns o / Esc even though sidePanel.focus === 'panel'.
{
  const broken = fakeImage('sha256:split-preview', 'split.png', true)
  const gallery = new Map([
    ['split-1', broken],
    ['split-2', fakeImage('sha256:split-preview-2', 'split-other.png', true)],
  ])
  let stagedCount = 0
  const channel = { ...makeChannel(),
    stageComposerImage: async () => ({ stageId: `split-${++stagedCount}` }),
    hasStagedImage: (id: string) => gallery.has(id),
    stagedImage: (id: string) => gallery.get(id),
  }
  const imagePath = `${process.env.HOME}/split-preview.png`
  writeFileSync(imagePath, png)
  const previousSidePanelOpen = getSidePanelOpen()
  applySidePanelOpen(false)
  const terminal = new XTerm({ cols: 120, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  stdout.columns = 120
  const stdin = new FakeStdin()
  const app = await render(<AlternateScreen>
    <Chat channel={channel as never} questionStore={new QuestionStore()} onExit={() => {}} fullscreen />
  </AlternateScreen>, { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false })
  const screen = screenOf(terminal, ROWS)
  try {
    await settled(() => screen.text().includes('model-00'))
    for (const number of [1, 2]) {
      stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
      await settled(() => screen.text().includes(`[Image #${number}]`))
    }
    const clickText = (value: string): void => {
      const point = screen.find(value)
      assert.ok(point, `${value}: ${screen.text()}`)
      stdin.write(`\x1b[<0;${point.col + 1};${point.row + 1}M\x1b[<0;${point.col + 1};${point.row + 1}m`)
    }
    clickText('[Image #1]')
    await settled(() => screen.text().includes('1/2'))
    clickText('›')
    await settled(() => screen.text().includes('2/2') && screen.text().includes('[o]'))
    stdin.write('\x1b[D')
    await settled(() => screen.text().includes('1/2') && screen.text().includes('split.png'))
    stdin.write('\x02')
    check('side panel: Ctrl+B opens and focuses the split while the preview stays modal',
      await settled(() => getSidePanelOpen() && screen.text().includes(' — PNG · ')), screen.text())
    const readsBefore = readCounts.get(broken.id) ?? 0
    stdin.write('o')
    check('side panel: modal o still opens the original after the panel takes focus',
      await settled(() => (readCounts.get(broken.id) ?? 0) === readsBefore + 1
        && screen.text().includes('Could not open original; retry')), screen.text())
    stdin.write('\x1b')
    check('side panel: modal Esc still closes the preview instead of only returning focus',
      await settled(() => !screen.text().includes(' — PNG · ')), screen.text())
  } finally {
    stdout.isTTY = false
    await app.unmount()
    applySidePanelOpen(previousSidePanelOpen)
    terminal.dispose()
  }
}

// #885: a channel whose `stagedImage()` hands out a FRESH facade for the same
// attachment on every call must not send the preview into a render loop.
// Every per-commit reporter (PromptInput's caret report, the overlay's zoom
// view, the inspection session) keys on `image.id`, not facade identity.
// Needs terminal graphics: the loop only closes through the inspection
// request path, so this block answers the Kitty/cell-size probes itself.
{
  const disabled = process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES
  delete process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdin = new FakeStdin()
  const stdout = new (class extends FakeStdout {
    override _write(chunk: unknown, encoding: BufferEncoding, callback: () => void): void {
      const text = String(chunk)
      const replies: string[] = []
      if (text.includes('\x1b_Gi=31,')) replies.push('\x1b_Gi=31;OK\x1b\\')
      if (text.includes('\x1b[16t')) replies.push('\x1b[6;20;10t')
      if (text.includes('\x1b[14t')) replies.push(`\x1b[4;${ROWS * 20};${COLS * 10}t`)
      if (text.includes('\x1b[c')) replies.push('\x1b[?62;22c')
      super._write(chunk, encoding, () => { for (const reply of replies) stdin.write(reply); callback() })
    }
  })(terminal)
  const channel = { ...makeChannel(),
    // No transcript images: with graphics live they would decode and count
    // reads against the shared fixtures the later graphics-disabled cases audit.
    rows: [{ id: 0, kind: 'user', text: '§ unstable facade probe', images: [] }] as ChatRow[],
    // Same attachment, new facade every time — the identity-unstable shape.
    stagedImage: (id: string) => id === 'stage-1' ? fakeImage('sha256:unstable', 'unstable.png') : undefined,
  }
  const imagePath = `${process.env.HOME}/unstable.png`
  writeFileSync(imagePath, png)
  const app = await render(<AlternateScreen>
    <Chat channel={channel as never} questionStore={new QuestionStore()} onExit={() => {}} fullscreen />
  </AlternateScreen>, { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false })
  const screen = screenOf(terminal, ROWS)
  try {
    await settled(() => screen.text().includes('model-00'))
    stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
    check('unstable facade: the staged token is live', await settled(() => screen.text().includes('[Image #1]')), screen.text())
    const token = screen.find('[Image #1]')!
    stdin.write(`\x1b[<0;${token.col + 1};${token.row + 1}M\x1b[<0;${token.col + 1};${token.row + 1}m`)
    check('unstable facade: the token click opens the preview',
      await settled(() => screen.text().includes('unstable.png')), screen.text())
    // The loop tears the tree down within a few ms of opening (React #185);
    // a preview still standing after the commits settle is the assertion.
    await sleep(300)
    check('unstable facade: the preview survives the settled commits (no nested-update loop)',
      screen.text().includes('unstable.png'), screen.text())
  } finally {
    stdout.isTTY = false
    await app.unmount()
    terminal.dispose()
    if (disabled !== undefined) process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES = disabled
  }
}

// Inline frames grow into scrollback. Center the preview in the visible
// transcript tail, not in the full (potentially much taller) layout tree.
for (const columns of [32, 80]) {
  const terminalRows = 18
  const terminal = new XTerm({ cols: columns, rows: terminalRows, scrollback: 500, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  stdout.columns = columns
  stdout.rows = terminalRows
  const stdin = new FakeStdin()
  const imagePath = `${process.env.HOME}/inline-preview.png`
  writeFileSync(imagePath, png)
  const app = await render(
    <ThemeProvider theme="dark">
      <PageMargin>
        <Chat channel={makeChannel() as never} questionStore={new QuestionStore()} onExit={() => {}} fullscreen={false} />
      </PageMargin>
    </ThemeProvider>,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, terminalRows)
  await settled(() => screen.text().includes('model-00'))
  stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
  check(`inline ${columns}: the staged image remains in the visible prompt`,
    await settled(() => screen.text().includes('[Image #1]')), screen.text())
  stdin.write('\x1b[H')
  const previewVisible = () => screen.text().split('\n').some(line => line.includes('╭') && line.includes('Image #1'))
  check(`inline ${columns}: the preview opens above the prompt after content enters scrollback`,
    await settled(() => previewVisible() && screen.text().includes('❯') && screen.text().includes('model-00'))
      && terminal.buffer.active.baseY > 0,
    screen.text())
  stdin.write('\x1b')
  check(`inline ${columns}: Esc closes the preview and retains the draft`,
    await settled(() => !previewVisible() && screen.text().includes('[Image #1]')), screen.text())
  await app.unmount()
  terminal.dispose()
}

{
  clearTranscriptImageCacheForTests()
  const pastedImagePath = `${process.env.HOME}/composer.png`
  writeFileSync(pastedImagePath, png)
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const channel = makeChannel()
  const statusStore = new TuiStatusStore()
  statusStore.addView({
    key: 'budget-probe',
    maxRows: 1,
    registrationId: 1,
    component: ({ React: HostReact, ui }: TuiStatusViewProps) =>
      HostReact.createElement(ui.Text, null, 'RICH-BUDGET-PROBE'),
  }, 1, {})
  const chatTree = () => (
    <AlternateScreen>
      <Chat
        channel={channel as never}
        questionStore={new QuestionStore()}
        extensionStatus={statusStore}
        onExit={() => {}}
        fullscreen
      />
    </AlternateScreen>
  )
  // Pointer interaction is fullscreen-only (inline mode has no mouse
  // tracking); mirror the host's fullscreen wrapping.
  const app = await render(
    chatTree(),
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  // 首帧挂载 pacing：同 verify-extension-ui,等 React 树与输入监听落地。
  await sleep(600)
  check('chat: rich status graphics surface is mounted without a preview',
    screen.text().includes('RICH-BUDGET-PROBE'), screen.text())

  const click = (col: number, row: number): void => {
    stdin.write(`\x1b[<0;${col + 1};${row + 1}M`)
    stdin.write(`\x1b[<0;${col + 1};${row + 1}m`)
  }
  const dimAt = (col: number, row: number): boolean =>
    (terminal.buffer.active.getLine(row)?.getCell(col)?.isDim() ?? 0) !== 0
  const OVERLAY_HINT = ' — PNG · '
  check('chat: transcript text is plain before any preview opens',
    (() => { const probe = screen.find('§'); return probe !== null && !dimAt(probe.col, probe.row) })(),
    screen.text())

  // Transcript thumbnail (text fallback body) → the shared overlay.
  check('chat: transcript thumbnail fallback renders',
    await settled(() => screen.find('Image · sent.png') !== null), screen.text())
  const thumb = screen.find('Image · sent.png')!
  click(thumb.col, thumb.row)
  check('chat: thumbnail click opens the preview overlay',
    await settled(() =>
      screen.text().includes(OVERLAY_HINT) && screen.text().includes('sent.png')),
    screen.text())
  check('chat: preview temporarily unmounts rich status graphics consumers',
    !screen.text().includes('RICH-BUDGET-PROBE'), screen.text())
  {
    // The preview is confined to the transcript row: the prompt row (its
    // expand glyph) stays on screen, and the card ends above it.
    const hint = screen.find(OVERLAY_HINT)
    const promptGlyph = screen.find('⛶')
    check('chat: the preview leaves the prompt row visible',
      promptGlyph !== null, screen.text())
    check('chat: the preview card sits above the prompt row',
      hint !== null && promptGlyph !== null && hint.row < promptGlyph.row,
      JSON.stringify({ hint, promptGlyph }))
    // The backdrop shades the conversation behind the card (terminal faint);
    // the card's title row and the prompt row are untouched.
    // The near-square fixture leaves transcript text outside the card.
    const probe = screen.find('§')
    check('chat: transcript text outside the card is faint while the preview is open',
      probe !== null && dimAt(probe.col, probe.row),
      JSON.stringify({ probe }))
    check('chat: the card title row is not faint',
      hint !== null && !dimAt(hint.col + 3, hint.row) && !dimAt(hint.col - 4, hint.row),
      JSON.stringify({ hint }))
    check('chat: the prompt row is not faint',
      promptGlyph !== null && !dimAt(promptGlyph.col, promptGlyph.row),
      JSON.stringify({ promptGlyph }))
  }

  // Keep the same public id but replace the agent binding (the ABA case from
  // /new -> resume). The old preview disappears in the replacement render,
  // before an effect can leak one stale frame.
  channel.agentBindingGeneration += 1
  channel.version += 1
  app.rerender(chatTree())
  check('chat: agent replacement closes a preview even when the id is reused',
    await settled(() => !screen.text().includes(OVERLAY_HINT)
      && screen.text().includes('RICH-BUDGET-PROBE')
      && screen.find('Image · sent.png') !== null),
    screen.text())

  const thumbAfterBinding = screen.find('Image · sent.png')!
  click(thumbAfterBinding.col, thumbAfterBinding.row)
  await settled(() => screen.text().includes(OVERLAY_HINT))
  stdin.write('\x1b')
  check('chat: Esc closes the preview',
    await settled(() => !screen.text().includes(OVERLAY_HINT)
      && screen.text().includes('RICH-BUDGET-PROBE')
      && screen.find('Image · sent.png') !== null), screen.text())
  check('chat: closing the preview lifts the shade from the transcript',
    await settled(() => {
      const probe = screen.find('§ backdrop probe text')
      return probe !== null && !dimAt(probe.col, probe.row) && !dimAt(probe.col + 5, probe.row)
    }), screen.text())

  // Reopen, then a click OUTSIDE the centered card closes it.
  const readsAfterFirstOpen = readCounts.get('sha256:sent') ?? 0
  const thumb2 = screen.find('Image · sent.png')!
  click(thumb2.col, thumb2.row)
  await settled(() => screen.text().includes(OVERLAY_HINT))
  {
    // Reopening must not wipe the transcript around the card: on the card's
    // rows, the cells left of its border still carry the logo/banner glyphs.
    // (A dirty absolute node clears its whole rect before repainting; the
    // layer keeps its transparent catcher childless so that never fires.)
    await sleep(300)
    const lines = screen.text().split('\n')
    const top = lines.findIndex(line => line.includes('╭'))
    const bottom = lines.findIndex((line, i) => i > top && line.includes('╰'))
    const left = top === -1 ? -1 : lines[top]!.indexOf('╭')
    const outside = top === -1 || bottom === -1
      ? ''
      : lines.slice(top, bottom + 1).map(line => line.slice(0, Math.max(0, left))).join('')
    check('chat: reopening the preview keeps the transcript visible around the card',
      outside.trim().length > 0, JSON.stringify({ top, bottom, left, sample: outside.slice(0, 80) }))
  }
  click(0, 0)
  check('chat: click outside the card closes the preview',
    await settled(() => !screen.text().includes(OVERLAY_HINT)), screen.text())
  check('chat: opening and reopening a graphics-disabled preview never reads pixels',
    readsAfterFirstOpen === 0 && (readCounts.get('sha256:sent') ?? 0) === 0,
    `reads=${readCounts.get('sha256:sent')}`)

  const originalRows = channel.rows
  channel.rows = [...originalRows, { id: 2, kind: 'assistant', text: '',
    images: [{ ...fakeImage('sha256:gallery-next', 'next.png'), width: 20, height: 16 }] } as ChatRow]
  channel.version++
  app.rerender(chatTree())
  await settled(() => screen.find('Image · next.png') !== null)
  const galleryLast = screen.find('Image · next.png')!
  click(galleryLast.col, galleryLast.row)
  check('gallery: opening a transcript image snapshots images across messages',
    await settled(() => screen.text().includes('2/2')), screen.text())
  stdin.write('\x1b[D')
  check('gallery: left arrow selects the previous message image', await settled(() => screen.text().includes('1/2')))
  stdin.write('\x1b[C')
  check('gallery: right arrow selects the next image without editing the prompt',
    await settled(() => screen.text().includes('2/2') && screen.text().includes('— PNG · 20×16 · next.png')), screen.text())
  stdin.write('\x1b[C')
  await sleep(80)
  check('gallery: right at the end does not wrap', screen.text().includes('2/2'))
  const previousImage = screen.find('‹')!
  click(previousImage.col, previousImage.row)
  check('gallery: previous mouse control returns to the first image',
    await settled(() => screen.text().includes('1/2') && screen.text().includes('— PNG · 20×16 · sent.png')), screen.text())
  const nextImage = screen.find('›')!
  click(nextImage.col, nextImage.row)
  check('gallery: next mouse control advances', await settled(() => screen.text().includes('2/2')))
  stdin.write('\x1b[D')
  check('gallery: left arrow returns to the first image', await settled(() => screen.text().includes('1/2')))
  check('gallery: metadata-only navigation never reads neighboring attachments',
    (readCounts.get('sha256:gallery-next') ?? 0) === 0)
  stdin.write('\x1b')
  await settled(() => !screen.text().includes(OVERLAY_HINT))
  channel.rows = originalRows
  channel.version++
  app.rerender(chatTree())

  // A `present` delivery card's image row opens the same overlay. The card
  // has no attachment behind it, so Chat builds the facade from the file on
  // disk (dimensions from sharp, bytes from the path).
  {
    const presentDir = `${process.env.HOME}/present-preview`
    mkdirSync(presentDir, { recursive: true })
    const presentedName = 'kaggle-stable05-verified.png'
    const presentedPath = `${presentDir}/${presentedName}`
    writeFileSync(presentedPath, png)
    const presentFiles = [{ path: presentedPath, target: presentedPath, size: png.byteLength }]
    const presentRow = (id: number, files: typeof presentFiles): ChatRow => ({
      id,
      kind: 'tool',
      text: '',
      tool: {
        callId: `present-${id}`,
        name: 'present',
        argsText: JSON.stringify({ files: files.map(file => ({ path: file.path })) }),
        status: 'ok',
        startedAt: 0,
        durationMs: 5,
        callView: { card: 'files', files },
        resultView: { card: 'files', files },
        resultText: 'Presented 1 file',
      },
    }) as ChatRow
    channel.rows = [...originalRows, presentRow(3, presentFiles)]
    channel.version++
    app.rerender(chatTree())
    check('present: the delivery card reaches the transcript',
      await settled(() => screen.find(presentedName) !== null), screen.text())
    const facade = await presentedImageFacade(presentedPath)
    check('present: the facade declares the delivered file as its own original',
      facade?.path === presentedPath && facade.pathIsOriginal === true
      && facade.width === 16 && facade.height === 8,
      JSON.stringify(facade === undefined ? null
        : { path: facade.path, pathIsOriginal: facade.pathIsOriginal, width: facade.width, height: facade.height }))
    const delivered = screen.find(presentedName)!
    click(delivered.col, delivered.row)
    check('present: clicking the image deliverable opens the shared preview',
      await settled(() => screen.text().includes('Present — PNG · 16×8') && screen.text().includes(presentedName)),
      screen.text())
    stdin.write('\x1b')
    check('present: Esc closes the deliverable preview',
      await settled(() => !screen.text().includes('Present — PNG · 16×8')
        && screen.find(presentedName) !== null), screen.text())

    // A deliverable the preview cannot read falls back to the file-action
    // menu instead of becoming a dead click.
    const missingPath = `${presentDir}/missing-shot.png`
    const missingFiles = [{ path: missingPath, target: missingPath, size: 1024 }]
    channel.rows = [...originalRows, presentRow(4, missingFiles)]
    channel.version++
    app.rerender(chatTree())
    await settled(() => screen.find('missing-shot.png') !== null)
    const missing = screen.find('missing-shot.png')!
    click(missing.col, missing.row)
    check('present: an unreadable image falls back to the file-action menu',
      await settled(() => screen.text().includes('File actions')), screen.text())
    const clipboardWrites: string[] = []
    const listener = terminal.parser.registerOscHandler(52, data => {
      clipboardWrites.push(data)
      return true
    })
    const savedEnv = { SSH_CONNECTION: process.env.SSH_CONNECTION, TMUX: process.env.TMUX }
    try {
      // Copy through the terminal without touching the host clipboard or tmux buffer.
      process.env.SSH_CONNECTION = 'fixture'
      delete process.env.TMUX
      const copy = screen.find('Copy absolute path')!
      click(copy.col, copy.row)
      check('file actions: copy closes the menu and writes the absolute path to the terminal clipboard once',
        await settled(() => !screen.text().includes('File actions') && clipboardWrites.length > 0)
          && clipboardWrites.length === 1 && clipboardWrites[0] === `c;${Buffer.from(missingPath).toString('base64')}`,
        JSON.stringify(clipboardWrites))
    } finally {
      listener.dispose()
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    channel.rows = originalRows
    channel.version++
    app.rerender(chatTree())
  }

  // A delivery preview's probe is async; a result that lands after the user
  // moved to another overlay must be dropped instead of stealing focus. The
  // success probe is pre-warmed, so its callback is a microtask that runs
  // before the menu's first visible frame; the failure probe is parked in
  // stat so the test controls exactly when its callback lands.
  {
    const raceDir = `${process.env.HOME}/present-race`
    mkdirSync(raceDir, { recursive: true })
    const raceImage = `${raceDir}/alpha.png`
    const raceFile = `${raceDir}/notes.txt`
    writeFileSync(raceImage, png)
    writeFileSync(raceFile, 'notes')
    await presentedImageFacade(raceImage)
    const raceRow = (id: number, files: readonly { path: string; target: string; size: number }[]): ChatRow => ({
      id,
      kind: 'tool',
      text: '',
      tool: {
        callId: `present-race-${id}`,
        name: 'present',
        argsText: JSON.stringify({ files: files.map(file => ({ path: file.path })) }),
        status: 'ok',
        startedAt: 0,
        durationMs: 5,
        callView: { card: 'files', files: [...files] },
        resultView: { card: 'files', files: [...files] },
        resultText: 'Presented',
      },
    }) as ChatRow
    const files = [
      { path: raceImage, target: raceImage, size: png.byteLength },
      { path: raceFile, target: raceFile, size: 5 },
    ]
    channel.rows = [...originalRows, raceRow(5, files)]
    channel.version++
    app.rerender(chatTree())
    await settled(() => screen.find('alpha.png') !== null && screen.find('notes.txt') !== null)
    const alpha = screen.find('alpha.png')!
    const notes = screen.find('notes.txt')!
    click(alpha.col, alpha.row)
    click(notes.col, notes.row)
    check('present: a late successful probe keeps the overlay the user moved to',
      await settled(() => screen.text().includes('File actions') && !screen.text().includes('Present — PNG · 16×8'),
        { timeoutMs: 3000 }),
      screen.text())
    stdin.write('\x1b')
    await settled(() => !screen.text().includes('File actions'))

    // The same guard covers the fallback: a missing deliverable must not
    // replace the menu the user opened while its probe ran. Relative targets
    // keep the distinguishing file name inside the menu's path budget.
    const missingFiles = [
      { path: 'missing-race.png', target: 'missing-race.png', size: 1024 },
      { path: 'notes-race.txt', target: 'notes-race.txt', size: 5 },
    ]
    channel.rows = [...originalRows, raceRow(6, missingFiles)]
    channel.version++
    app.rerender(chatTree())
    await settled(() => screen.find('missing-race.png') !== null)
    const missing = screen.find('missing-race.png')!
    const notes2 = screen.find('notes-race.txt')!
    const realStat = fs.promises.stat
    let releaseMissing!: () => void
    const missingGate = new Promise<void>(resolve => { releaseMissing = resolve })
    let missingFinished!: () => void
    const missingStatDone = new Promise<void>(resolve => { missingFinished = resolve })
    let statStarted = false
    mock.method(fs.promises, 'stat', async (path: unknown, ...args: unknown[]) => {
      const target = String(path).endsWith('missing-race.png')
      if (target) {
        statStarted = true
        await missingGate
      }
      try {
        return await (realStat as unknown as (p: unknown, ...a: unknown[]) => Promise<unknown>)(path, ...args)
      } finally {
        if (target) missingFinished()
      }
    })
    syncBuiltinESMExports()
    try {
      const menuLines = (): string[] => screen.text().split('\n').filter(line => line.includes('File actions'))
      click(missing.col, missing.row)
      click(notes2.col, notes2.row)
      check('present: the notes menu opens while the probe is pending',
        await settled(() => menuLines().some(line => line.includes('notes-race.txt')), { timeoutMs: 3000 }),
        menuLines().join(' | '))
      await settled(() => statStarted, { timeoutMs: 3000 })
      assert.ok(statStarted, 'the missing probe reached the stat barrier')
      // Release the parked stat and wait for its rejection to travel through
      // the facade into the queued (guarded) dispatch before asserting.
      releaseMissing()
      await missingStatDone
      await new Promise<void>(resolve => setImmediate(resolve))
      // The guarded dispatch changes nothing, so there is no frame to wait
      // for; force the commit and wait for its queued writes so the stale
      // (unguarded) dispatch would be visible if it had landed.
      app.rerender(chatTree())
      await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => stdout.write('', resolve))
      check('present: a late failed probe keeps the overlay the user moved to',
        menuLines().length > 0 && menuLines().every(line => line.includes('notes-race.txt')),
        menuLines().join(' | '))
    } finally {
      mock.restoreAll()
      syncBuiltinESMExports()
    }
    stdin.write('\x1b')
    await settled(() => !screen.text().includes('File actions'))
    channel.rows = originalRows
    channel.version++
    app.rerender(chatTree())
  }

  // A raw history/rewind-looking token has no capability. Leave it in the
  // draft, then paste a real image: the allocator must skip #1 and bind #2.
  stdin.write('[Image #1]')
  check('chat: raw token text is visible but inert',
    await settled(() => screen.find('[Image #1]') !== null), screen.text())
  const rawToken = screen.find('[Image #1]')!
  click(rawToken.col + 2, rawToken.row)
  await sleep(150)
  check('chat: a raw token without sidecar capability does not open preview',
    !screen.text().includes(OVERLAY_HINT), screen.text())

  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: fresh paste skips the occupied raw number and mints #2',
    await settled(() => screen.find('[Image #2]') !== null), screen.text())
  const token = screen.find('[Image #2]')!
  click(token.col + 2, token.row)
  check('chat: composer token click opens the preview with the staged image',
    await settled(() =>
      screen.text().includes('Image #2 — PNG · 16×8 · staged.png')),
    screen.text())
  stdin.write('\x1b')
  await settled(() => !screen.text().includes(OVERLAY_HINT))

  // The expanded editor stays mounted below the shared preview. The preview
  // must be visible, then one Esc closes ONLY it and reveals the same draft.
  stdin.write(CTRL_SHIFT_E)
  check('chat: staged token remains visible in the expanded editor',
    await settled(() =>
      screen.text().includes('Draft editor') &&
      screen.find('[Image #2]') !== null),
    screen.text())
  const editorToken = screen.find('[Image #2]')!
  click(editorToken.col + 2, editorToken.row)
  // The card is a bounded layer (about 90% of the available region), so editor
  // chrome outside it stays visible; what matters is that the card paints
  // above the editor and its image box is present.
  check('chat: preview is the top modal above the expanded editor',
    await settled(() =>
      screen.text().includes(OVERLAY_HINT) &&
      screen.text().includes('[Image · staged.png]')),
    screen.text())
  stdin.write('\x1b')
  check('chat: Esc closes only the preview and restores the expanded draft',
    await settled(() =>
      !screen.text().includes(OVERLAY_HINT) &&
      screen.text().includes('Draft editor') &&
      screen.find('[Image #2]') !== null),
    screen.text())
  // Collapse the editor so the final outside-click negative case exercises
  // the ordinary Chat surface rather than the editor's full-screen catcher.
  stdin.write('\x1b')
  await settled(() => !screen.text().includes('Draft editor'))

  // An external-editor round trip is a new async draft lifecycle, but an
  // image token the editor preserves must keep its opaque sidecar binding.
  const savedVisual = process.env.VISUAL
  const savedEditor = process.env.EDITOR
  delete process.env.VISUAL
  process.env.EDITOR = `"${process.execPath}" -e "require('node:fs').appendFileSync(process.argv[1],' edited')"`
  stdin.write(CTRL_G)
  check('chat: external editor returns the preserved image token',
    await settled(() =>
      screen.text().includes('edited') &&
      screen.find('[Image #2]') !== null,
    { timeoutMs: 5000 }),
    screen.text())
  if (savedVisual === undefined) delete process.env.VISUAL
  else process.env.VISUAL = savedVisual
  if (savedEditor === undefined) delete process.env.EDITOR
  else process.env.EDITOR = savedEditor
  const editedToken = screen.find('[Image #2]')!
  click(editedToken.col + 2, editedToken.row)
  check('chat: external editor preserves the token capability binding',
    await settled(() =>
      screen.text().includes(OVERLAY_HINT) &&
      screen.text().includes('[Image · staged.png]')),
    screen.text())
  stdin.write('\x1b')
  await settled(() => !screen.text().includes(OVERLAY_HINT))

  // A plain text click (no token, no thumbnail) must not open anything.
  click(COLS - 3, 0)
  await sleep(200)
  check('chat: clicks elsewhere never open the preview',
    !screen.text().includes(OVERLAY_HINT))

  await app.unmount()
  terminal.dispose()
}

// --- Chat command + managed dialog: the real prompt slot keeps its draft --
{
  const dialogStore = new TuiDialogStore()
  const discarded: string[] = []
  const submitted: string[] = []
  let commandCalls = 0
  let commandImageCount = 0
  const commandNotices: Array<{ text: string; color?: string }> = []
  const channel = {
    ...makeChannel(),
    commandList: [
      ...LOCAL_COMMANDS,
      {
        name: 'vision-dialog',
        description: 'Fixture dialog command',
        external: true,
        acceptsImages: true,
      },
    ],
    submit(text: string) { submitted.push(text) },
    notify(text: string, options?: { color?: string }) {
      commandNotices.push({ text, color: options?.color })
    },
    discardStagedImage(stageId: string) { discarded.push(stageId) },
    runExternalCommandOutcome(
      _name: string,
      _rawInput: string,
      images: readonly { stageId: string }[],
    ) {
      commandCalls += 1
      commandImageCount = images.length
      return dialogStore.ask({
        kind: 'confirm',
        title: 'DRAFT-LEASE-DIALOG',
        confirmLabel: 'Continue',
        cancelLabel: 'Cancel',
      }).then(() => ({
        kind: 'error' as const,
        text: `\u001b[31mPlugin result\u001b[0m\n${'🌈'.repeat(150)}`,
        consumeDraft: false,
      }))
    },
  }
  const dialogImagePath = `${process.env.HOME}/dialog-command.png`
  writeFileSync(dialogImagePath, png)
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const injectControllerRef = React.createRef<InjectController | null>()
  const app = await render(
    <AlternateScreen>
      <Chat
        channel={channel as never}
        questionStore={new QuestionStore()}
        extensionDialogs={dialogStore}
        injectControllerRef={injectControllerRef}
        onExit={() => {}}
        fullscreen
      />
    </AlternateScreen>,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await sleep(500)
  const injector = injectControllerRef.current
  check('chat dialog: external injection controller is published while the prompt is visible',
    injector !== null)

  stdin.write('/vision-dialog ')
  stdin.write(`\x1b[200~${dialogImagePath}\x1b[201~`)
  check('chat dialog: image command draft is capability-backed',
    await settled(() => screen.text().includes('/vision-dialog') && screen.text().includes('[Image #1]')),
    screen.text())
  stdin.write('\r')
  check('chat dialog: the real managed dialog replaces the composer',
    await settled(() => screen.text().includes('DRAFT-LEASE-DIALOG'))
      && commandCalls === 1
      && commandImageCount === 1
      && !screen.text().includes('/vision-dialog'),
    `calls=${commandCalls}, images=${commandImageCount}\n${screen.text()}`)
  stdin.write('LEAK-SENTINEL')
  await sleep(150)
  check('chat dialog: ordinary dialog input cannot mutate or release the hidden draft',
    dialogStore.getSnapshot()?.kind === 'confirm' && !discarded.includes('stage-1'),
    JSON.stringify(discarded))
  injector?.append('INJECT-SENTINEL')
  injector?.submit()
  await sleep(150)
  check('chat dialog: external injection cannot submit or clear the hidden draft',
    submitted.length === 0 && !discarded.includes('stage-1'),
    `submitted=${JSON.stringify(submitted)}, discarded=${JSON.stringify(discarded)}`)
  stdin.write('\x03')
  check('chat dialog: Ctrl+C cancels only the dialog and restores the exact draft',
    await settled(() =>
      dialogStore.getSnapshot() === null
      && screen.text().includes('/vision-dialog')
      && screen.text().includes('[Image #1]')
      && !screen.text().includes('LEAK-SENTINEL')
      && !screen.text().includes('INJECT-SENTINEL'))
      && !discarded.includes('stage-1')
      && channel.hasStagedImage('stage-1'),
    `${JSON.stringify(discarded)}\n${screen.text()}`)
  const commandNotice = commandNotices.at(-1)
  check('chat command: result notices are bounded single-line text and retain error styling',
    commandNotice?.text.startsWith('Plugin result 🌈') === true
      && commandNotice.text.endsWith('…')
      && !/[\u0000-\u001f\u007f-\u009f]/u.test(commandNotice.text)
      && stringWidth(commandNotice.text) <= 200
      && commandNotice.color === 'error',
    JSON.stringify(commandNotice))
  injector?.append(' POST-DIALOG')
  check('chat dialog: external injection resumes only after the dialog closes',
    await settled(() => screen.text().includes('POST-DIALOG')),
    screen.text())

  const chip = screen.find('[Image #1]')!
  stdin.write(`\x1b[<0;${chip.col + 2};${chip.row + 1}M\x1b[<0;${chip.col + 2};${chip.row + 1}m`)
  const peekVisible = () => screen.text().split('\n').some(line => line.includes('╭') && line.includes('Image #1'))
  check('chat dialog: clicking the draft image opens its caret preview', await settled(peekVisible), screen.text())
  const overlappingFrames: string[] = []
  stdout.onFrame = () => {
    if (screen.text().includes('PEEK-SUSPEND-DIALOG') && peekVisible()) overlappingFrames.push(screen.text())
  }
  const peekDialog = dialogStore.ask({
    kind: 'confirm', title: 'PEEK-SUSPEND-DIALOG', confirmLabel: 'Continue', cancelLabel: 'Cancel',
  })
  check('chat dialog: a blocking dialog hides the caret preview from its first visible frame',
    await settled(() => screen.text().includes('PEEK-SUSPEND-DIALOG') && !peekVisible())
      && overlappingFrames.length === 0,
    overlappingFrames.join('\n') || screen.text())
  stdout.onFrame = undefined
  stdin.write('\x1b')
  await peekDialog
  check('chat dialog: closing the blocking dialog retains the image draft',
    await settled(() => screen.text().includes('[Image #1]') && screen.text().includes('POST-DIALOG')),
    screen.text())
  // Leave the chip before the next scenario opens the fullscreen editor.
  stdin.write('\x1b[F')
  await settled(() => !peekVisible())

  // A dialog can also arrive independently while the fullscreen draft editor
  // is open. It must withdraw the graphics layer and restore the same editor
  // after cancellation without an inline-viewport stale frame.
  stdin.write(CTRL_SHIFT_E)
  check('chat dialog: restored image draft opens in the fullscreen editor',
    await settled(() => screen.text().includes('Draft editor') && screen.text().includes('[Image #1]')),
    screen.text())
  const editorDialog = dialogStore.ask({
    kind: 'confirm',
    title: 'EDITOR-SUSPEND-DIALOG',
    confirmLabel: 'Continue',
    cancelLabel: 'Cancel',
  })
  check('chat dialog: dialog suspension withdraws the fullscreen editor layer',
    await settled(() =>
      screen.text().includes('EDITOR-SUSPEND-DIALOG')
      && !screen.text().includes('Draft editor')),
    screen.text())
  stdin.write('\x1b')
  await editorDialog
  check('chat dialog: closing the dialog restores the same editor and capability',
    await settled(() =>
      screen.text().includes('Draft editor')
      && screen.text().includes('/vision-dialog')
      && screen.text().includes('[Image #1]'))
      && !discarded.includes('stage-1'),
    `${JSON.stringify(discarded)}\n${screen.text()}`)

  await app.unmount()
  terminal.dispose()
}

// --- Prompt command transaction: async settle never clears newer edits ----
{
  type CommandAttempt = { resolve: (consume: boolean) => void }
  const attempts: CommandAttempt[] = []
  let invocations = 0
  let generation = 0
  const channel = {
    ...makeChannel(),
    commandList: [
      ...LOCAL_COMMANDS,
      { name: 'vision', description: 'Fixture vision command', external: true, acceptsImages: true },
    ],
    stagedImageGeneration: () => generation,
  }
  const controllerRef = React.createRef<PromptController | null>()
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const promptTree = () => (
    <PromptInput
      channel={channel as never}
      helpOpen={false}
      onToggleHelp={() => {}}
      onRunCommand={() => {
        invocations += 1
        return new Promise<boolean>(resolve => { attempts.push({ resolve }) })
      }}
      selectionActive={false}
      controllerRef={controllerRef}
    />
  )
  const app = await render(
    promptTree(),
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await sleep(300)

  stdin.write('/vision first')
  await settled(() => screen.text().includes('/vision first'))
  stdin.write('\r')
  check('prompt: async registry command keeps its submitted draft visible',
    await settled(() => invocations === 1) && screen.text().includes('/vision first'),
    screen.text())
  await sleep(100)
  stdin.write('\r')
  await sleep(100)
  check('prompt: duplicate Enter does not invoke the same pending attempt twice',
    invocations === 1, `invocations=${invocations}`)

  controllerRef.current?.append(' edited')
  check('prompt: host injection edits the pending draft synchronously',
    await settled(() => screen.text().includes('/vision first edited')), screen.text())
  await sleep(100)
  stdin.write('\r')
  check('prompt: an edited pending draft may start a distinct command attempt',
    await settled(() => invocations === 2), `invocations=${invocations}`)

  attempts[0]!.resolve(true)
  await sleep(100)
  check('prompt: late success cannot clear text appended after its snapshot',
    screen.text().includes('/vision first edited'), screen.text())
  attempts[1]!.resolve(true)
  check('prompt: the matching latest success clears exactly its own draft',
    await settled(() => !screen.text().includes('/vision first edited')), screen.text())

  stdin.write('/vision [Image #99]')
  await settled(() => screen.text().includes('[Image #99]'))
  stdin.write('\r')
  await settled(() => invocations === 3)
  attempts[2]!.resolve(false)
  await sleep(100)
  check('prompt: a rejected stale image token remains editable',
    screen.text().includes('/vision [Image #99]'), screen.text())

  controllerRef.current?.clear()
  await settled(() => !screen.text().includes('[Image #99]'))
  stdin.write('/vision session-bound')
  await settled(() => screen.text().includes('/vision session-bound'))
  stdin.write('\r')
  await settled(() => invocations === 4)
  generation += 1
  app.rerender(promptTree())
  attempts[3]!.resolve(true)
  await sleep(100)
  check('prompt: a previous-session success cannot consume the retained draft',
    screen.text().includes('/vision session-bound'), screen.text())

  await app.unmount()
  terminal.dispose()
}

// --- Prompt local command: a stale placeholder warns before the line is dropped
{
  const notices: string[] = []
  const channel = {
    ...makeChannel(),
    notify(text: string) { notices.push(text) },
    stagedImage: () => undefined,
  }
  let localRuns = 0
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(
    <PromptInput
      channel={channel as never}
      helpOpen={false}
      onToggleHelp={() => {}}
      onRunCommand={(name) => {
        if (name !== 'help') return false
        localRuns += 1
        return true
      }}
      selectionActive={false}
    />,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  stdin.write('/help [Image #9]')
  await settled(() => screen.text().includes('/help [Image #9]'))
  stdin.write('\r')
  check('prompt: a local command with an unstaged token warns and still runs',
    await settled(() => localRuns === 1 && notices.some(text => text.includes('[Image #9]'))),
    JSON.stringify({ localRuns, notices }))
  check('prompt: the consumed local command line is cleared',
    await settled(() => !screen.text().includes('/help [Image #9]')), screen.text())
  await app.unmount()
  terminal.dispose()
}

// --- Prompt async-paste fence: an old continuation cannot edit new draft --
{
  const pastedImagePath = `${process.env.HOME}/composer.png`
  const secondImagePath = `${process.env.HOME}/composer-b.png`
  const oversizedImagePath = `${process.env.HOME}/oversized.png`
  const directoryImagePath = `${process.env.HOME}/not-a-file.png`
  writeFileSync(pastedImagePath, png)
  writeFileSync(secondImagePath, png)
  writeFileSync(oversizedImagePath, Buffer.alloc(1024 * 1024 + 1))
  mkdirSync(directoryImagePath, { recursive: true })
  const stageResolvers: Array<(handle: { stageId: string }) => void> = []
  const resolveStage = (handle: { stageId: string }): void => {
    const resolve = stageResolvers.shift()
    assert(resolve !== undefined, `no staged-image promise waiting for ${handle.stageId}`)
    resolve(handle)
  }
  let stageCalls = 0
  let generation = 0
  const submitted: string[] = []
  const discarded: string[] = []
  let localCommandCalls = 0
  const channel = makeChannel()
  channel.stagedImageGeneration = () => generation
  channel.submit = (text: string) => { submitted.push(text) }
  channel.stageComposerImage = () => new Promise(resolve => {
    stageCalls += 1
    stageResolvers.push(resolve)
  })
  channel.discardStagedImage = (stageId: string) => { discarded.push(stageId) }
  channel.hasStagedImage = () => true
  channel.pushLocal = () => { localCommandCalls += 1 }

  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(
    <AlternateScreen>
      <Chat
        channel={channel as never}
        questionStore={new QuestionStore()}
        onExit={() => {}}
        fullscreen
      />
    </AlternateScreen>,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const screen = screenOf(terminal, ROWS)
  await sleep(500)

  // The prompt wraps long pasted paths across lines, and the expand glyph
  // (⛶) can sit at the wrap point INSIDE the filename — assert on the
  // whitespace- and glyph-free text so the wrapped fragments join back.
  const flat = (text: string): string => text.replace(/⛶/gu, '').replace(/\s+/gu, '')
  stdin.write(`\x1b[200~${oversizedImagePath}\x1b[201~`)
  check('chat: oversized pasted paths never reach attachment staging',
    await settled(() => flat(screen.text()).includes('oversized.png')) && stageCalls === 0,
    `calls=${stageCalls}\n${screen.text()}`)
  stdin.write('\x1b')
  await settled(() => !screen.text().includes('oversized.png'))

  stdin.write(`\x1b[200~${directoryImagePath}\x1b[201~`)
  check('chat: non-regular pasted paths never reach attachment staging',
    await settled(() => flat(screen.text()).includes('not-a-file.png')) && stageCalls === 0,
    `calls=${stageCalls}\n${screen.text()}`)
  stdin.write('\x1b')
  await settled(() => !screen.text().includes('not-a-file.png'))

  // Ordinary typing belongs to the same logical draft, so a delayed paste
  // follows the live caret instead of being spuriously cancelled.
  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: async paste reached the staging barrier',
    await settled(() => stageCalls === 1))
  stdin.write('live draft')
  resolveStage({ stageId: 'live-draft-stage' })
  check('chat: ordinary typing preserves the current draft image lease',
    await settled(() =>
      screen.text().includes('live draft') &&
      screen.text().includes('[Image #1]')),
    screen.text())
  stdin.write('\x1b')
  await settled(() => !screen.text().includes('live draft'))
  // Ctrl+Z makes the Esc clear recoverable, so the capability must SURVIVE it;
  // it is released when the draft's undo history ends (the submit below), and
  // `verify-composer-image-tokens` pins the unmount release of a stack-held one.
  check('chat: clearing an unsent draft keeps the capability for the undo step',
    !discarded.includes('live-draft-stage'), JSON.stringify(discarded))

  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: second async paste reached the staging barrier',
    await settled(() => stageCalls === 2))
  // Stay in the same session: sending the current logical draft, rather
  // than a session-generation change, is what must revoke the old paste.
  stdin.write('old draft')
  stdin.write('\r')
  check('chat: submitting a draft advances its image lease',
    await settled(() => submitted[0] === 'old draft'))
  stdin.write('fresh draft')
  resolveStage({ stageId: 'old-draft-stage' })
  await sleep(150)
  check('chat: old paste continuation cannot mutate the next same-session draft',
    screen.text().includes('fresh draft') &&
    !screen.text().includes('[Image #') &&
    !screen.text().includes(pastedImagePath),
    screen.text())
  check('chat: stale staged capability is reclaimed immediately',
    discarded.includes('old-draft-stage'), JSON.stringify(discarded))

  // Presentation numbers reset per session, while a stale token retained in
  // the draft would still reserve its visible number in bindStagedImage.
  generation += 1
  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: new-session paste reached the staging barrier',
    await settled(() => stageCalls === 3))
  resolveStage({ stageId: 'new-session-stage' })
  check('chat: image presentation numbering restarts in a new session',
    await settled(() => screen.text().includes('[Image #1]')), screen.text())

  // Every locally-handled slash command defaults to no composer images.
  // Admission must happen before Chat executes it, preserving both text and
  // the opaque capability instead of silently clearing the draft.
  stdin.write('\x1b')
  await settled(() => !screen.text().includes('[Image #1]'))
  stdin.write('/status ')
  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: command-image paste reached the staging barrier',
    await settled(() => stageCalls === 4))
  resolveStage({ stageId: 'command-image-stage' })
  check('chat: command-image token bound before admission',
    await settled(() => screen.text().includes('/status') && screen.text().includes('[Image #2]')), screen.text())
  stdin.write('\r')
  await sleep(150)
  check('chat: a local command that does not accept images is not executed',
    localCommandCalls === 0, String(localCommandCalls))
  check('chat: refused command preserves its exact image draft',
    screen.text().includes('/status')
    && screen.text().includes('[Image #2]')
    && !discarded.includes('command-image-stage'),
    screen.text())

  stdin.write('\x1b')
  await settled(() => !screen.text().includes('/status'))
  check('chat: clearing the refused command keeps its capability for the undo step',
    !discarded.includes('command-image-stage'), JSON.stringify(discarded))

  // Consecutive terminal drops are serialized through save + bind + insert.
  // The second storage call must not begin before the first visible token is
  // installed, and typing during the second save must preserve both bindings.
  generation += 1
  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  stdin.write(`\x1b[200~${secondImagePath}\x1b[201~`)
  check('chat: consecutive drops start only the first staged save',
    await settled(() => stageCalls === 5) && stageResolvers.length === 1,
    `calls=${stageCalls}, pending=${stageResolvers.length}`)
  resolveStage({ stageId: 'ordered-stage-a' })
  check('chat: second drop starts after the first token is visible',
    await settled(() => stageCalls === 6 && screen.text().includes('[Image #1]')),
    screen.text())
  stdin.write('between ')
  resolveStage({ stageId: 'ordered-stage-b' })
  check('chat: consecutive drops keep operation order and live typing',
    await settled(() => {
      const text = screen.text()
      return text.indexOf('[Image #1]') !== -1
        && text.indexOf('[Image #2]') > text.indexOf('[Image #1]')
        && text.includes('between')
    }), screen.text())

  stdin.write('\x1b')
  await settled(() => !screen.text().includes('[Image #1]'))

  stdin.write(`\x1b[200~${pastedImagePath}\x1b[201~`)
  check('chat: unmount-race paste reached the staging barrier',
    await settled(() => stageCalls === 7))
  await app.unmount()
  resolveStage({ stageId: 'unmounted-draft-stage' })
  check('chat: unmount revokes and reclaims a late staged capability',
    await settled(() => discarded.includes('unmounted-draft-stage')),
    JSON.stringify(discarded))
  terminal.dispose()
}

// --- Prompt ingress notice: an adapted paste says what changed -------------
{
  const notices: string[] = []
  const adaptedImagePath = `${process.env.HOME}/adapted.png`
  writeFileSync(adaptedImagePath, png)
  const channel = {
    ...makeChannel(),
    notify(text: string) { notices.push(text) },
    hasStagedImage: () => true,
    // The ingress gate resampled AND converted this paste (alpha filled with
    // white). The composer must surface all three facts, not just the token —
    // a silently rewritten image is what issue #938 exists to prevent.
    stageComposerImage: async () => ({
      stageId: 'stage-adapted',
      adjustment: {
        sourceMediaType: 'image/png',
        mediaType: 'image/jpeg',
        width: 1024,
        height: 768,
        resized: true,
        flattened: true,
      },
    }),
  }
  const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(terminal)
  const stdin = new FakeStdin()
  const app = await render(
    <PromptInput
      channel={channel as never}
      helpOpen={false}
      onToggleHelp={() => {}}
      onRunCommand={() => false}
      selectionActive={false}
    />,
    { stdin: stdin as never, stdout: stdout as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  stdin.write(`\x1b[200~${adaptedImagePath}\x1b[201~`)
  check('prompt: an adapted paste names the resize, the conversion and the alpha fill',
    await settled(() => notices.some(text => text.includes('[Image #1]')
      && text.includes('resized to 1024')
      && text.includes('PNG converted to JPEG')
      && text.includes('transparency filled white'))),
    JSON.stringify(notices))
  await app.unmount()
  terminal.dispose()
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log('\nverify-image-preview: all checks passed')
