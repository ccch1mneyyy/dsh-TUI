/** One terminal screen per mount. Backend and session policy stay with the caller. */
import React from 'react'
import { AlternateScreen, render, ThemeProvider, type Instance, type RenderOptions } from '../ui.js'
import { PageMargin } from '../components/PageMargin.js'
import { armFirstFrameAck } from '../handoffAck.js'
import { markBoot } from '../utils/bootTrace.js'
import { createExitFunnel, finishExit } from './terminalExit.js'

interface ScreenOptions {
  fullscreen: boolean
  terminalImages: boolean
  debug: (message: string) => void
  onUserExit: (error?: unknown) => void
}

interface MountOptions {
  buildContent: () => React.ReactElement
  themeHost?: () => React.ComponentProps<typeof ThemeProvider>['themeHost']
  waitForFirstFrame: boolean
  io?: Pick<RenderOptions, 'stdout' | 'stdin' | 'stderr' | 'patchConsole'>
}

/** The exit funnel must already be available to signals and commands before render. */
export function createTuiScreen(options: ScreenOptions) {
  const { fullscreen, terminalImages, debug } = options
  const funnel = createExitFunnel(options)
  let instance: Instance | undefined

  async function mount({ buildContent, themeHost, waitForFirstFrame, io }: MountOptions) {
    const stdout = io?.stdout ?? process.stdout
    const buildTree = (): React.ReactElement => {
      // The alternate screen owns the physical rows; only its content is inset.
      const content = React.createElement(PageMargin, null, buildContent())
      return React.createElement(ThemeProvider, {
        themeHost: themeHost?.(),
        children: fullscreen ? React.createElement(AlternateScreen, null, content) : content,
      })
    }
    const tree = buildTree()
    const frame = waitForFirstFrame ? Promise.withResolvers<void>() : undefined
    armFirstFrameAck(stdout)
    markBoot('render-start')
    instance = await render(tree, {
      ...io,
      exitOnCtrlC: false,
      terminalImages,
      ...(frame ? { onFrame: () => frame.resolve() } : {}),
    })
    markBoot('render-done')
    void instance.waitUntilExit().then(funnel.handleExit, funnel.handleExit)

    return {
      // Composition can block the event loop. Wait for the frame and its
      // write callback, but don't block forever if there is no first frame.
      async firstFrameFlushed(): Promise<void> {
        if (frame) {
          const timeout = setTimeout(frame.resolve, 1000).unref()
          await frame.promise
          clearTimeout(timeout)
        }
        await new Promise<void>(resolve => { stdout.write('', () => resolve()) })
      },
      refresh(): void { instance?.rerender(buildTree()) },
      teardown(beforeUnmount: () => void): void {
        funnel.markTeardown()
        beforeUnmount()
        instance?.unmount()
        instance = undefined
      },
    }
  }

  return {
    mount,
    handleExit: funnel.handleExit,
    finishExit(notice: string | undefined, stderrNotice: string | undefined, done: () => void, flags?: { keepAltScreen?: boolean }) {
      return finishExit(debug, instance, fullscreen, notice, stderrNotice, done, flags)
    },
  }
}
