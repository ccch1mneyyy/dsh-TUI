/**
 * verify-handoff-stdin — /restart | /update 交接时，父进程必须"只分离、不销毁"
 * 自己的 stdin。
 *
 * 机制与取舍见 src/ink/stdin-handoff.ts（update.ts 保留导出）。
 *
 * 用法:node --import tsx/esm scripts/verify-handoff-stdin.ts
 */
import { createReadStream, readFileSync } from 'node:fs'

import { detachHandoffStdin } from '../src/update.js'
import { pauseNativeStdinRead } from '../src/ink/stdin-handoff.js'

let failures = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failures++
}

type FakeStdin = Pick<NodeJS.ReadStream, 'removeAllListeners' | 'pause' | 'unref'> & {
  calls: string[]
  liveListeners: Set<string>
}

/** 假 console 流:记录调用；destroy 一旦被调用即为缺陷（回显 bug 的根因）。 */
function fakeStdin(): FakeStdin {
  const calls: string[] = []
  const liveListeners = new Set(['readable', 'data'])
  return {
    calls,
    liveListeners,
    removeAllListeners(event: string) {
      calls.push(`removeAllListeners:${event}`)
      liveListeners.delete(event)
      return this
    },
    pause() {
      calls.push('pause')
      return this
    },
    unref() {
      calls.push('unref')
      return this
    },
  }
}

const stdin = fakeStdin()
detachHandoffStdin(stdin as unknown as NodeJS.ReadStream)

check('readable 监听已摘除', !stdin.liveListeners.has('readable'))
check('data 监听已摘除', !stdin.liveListeners.has('data'))
check(
  '没有 destroy（销毁会把 cooked/ECHO 写回，踩掉替换进程的 raw）',
  !stdin.calls.some(call => call.startsWith('destroy')),
  stdin.calls.join(','),
)

// Redirected input is an fs.ReadStream with no unref(), unlike a console or
// pipe. CLI update/restart fixtures must still hand off without closing it.
const fileInput = createReadStream(new URL(import.meta.url))
try {
  await new Promise<void>((resolve, reject) => {
    fileInput.once('open', () => { resolve() })
    fileInput.once('error', reject)
  })
  detachHandoffStdin(fileInput)
  check('普通文件 stdin 无 unref 也可分离，且保留句柄', !fileInput.destroyed)
} catch (error) {
  check('普通文件 stdin 无 unref 也可分离，且保留句柄', false, String(error))
} finally {
  fileInput.destroy()
}

// 交接路径本身:看门狗只能走 detachHandoffStdin，不能再出现 stream.destroy()。
const source = readFileSync(new URL('../src/update.ts', import.meta.url), 'utf8')
check('src/update.ts 交接路径不再销毁 stdin', !/\bstdin\.destroy\(\)/.test(source))
check('看门狗走 detachHandoffStdin', /detachHandoffStdin\(stdin\)/.test(source))

// ── 临时交接的可逆原生读暂停（#2074）────────────────────────────────────
// Windows 上编辑器与父进程共享控制台输入缓冲：suspendStdin() 若只摘监听
// 不停原生读，编辑器一个键都收不到（resumeStdin 再把字节当垃圾排空）。
// pauseNativeStdinRead 是 detachHandoffStdin 的可逆孪生：暂存 _read、
// readStop，恢复时还原 _read 引用并 readStart，绝不 unref / 摘全部监听。
{
  type PauseStdin = NodeJS.ReadStream & {
    _read?: (size: number) => void
    _handle?: { readStop?: () => number; readStart?: () => number }
  }
  const makeStdin = (): PauseStdin & { handleCalls: string[] } => {
    const calls: string[] = []
    const stream = {
      handleCalls: calls,
      _read: function originalRead() { calls.push('original-read') },
      _handle: {
        readStop() { calls.push('readStop') },
        readStart() { calls.push('readStart') },
      },
    }
    return stream as unknown as PauseStdin & { handleCalls: string[] }
  }

  // 非 Windows：直接不暂停（POSIX 编辑器自己开 /dev/tty，不抢继承的 stdin）。
  const posixStdin = makeStdin()
  check(
    '可逆暂停: 非 win32 平台返回 undefined 且不动 stdin',
    pauseNativeStdinRead(posixStdin, 'linux') === undefined && posixStdin.handleCalls.length === 0,
  )

  // win32：暂停后编辑器窗口内原生读停止、_read 被空函数顶替；恢复后原
  // 引用原样回归并 readStart。unref / removeAllListeners 一律不出现。
  const winStdin = makeStdin()
  const originalReadFn = winStdin._read
  const restore = pauseNativeStdinRead(winStdin, 'win32')
  const pausedRead = winStdin._read
  check('可逆暂停: win32 返回恢复闭包', typeof restore === 'function')
  check('可逆暂停: readStop 已调用', winStdin.handleCalls.includes('readStop'), winStdin.handleCalls.join(','))
  check('可逆暂停: _read 被顶替为空函数', typeof pausedRead === 'function' && pausedRead !== originalReadFn && pausedRead.name === '')
  winStdin._read?.(1)
  check('可逆暂停: 交接窗口内不会触发原 _read', !winStdin.handleCalls.includes('original-read'))
  restore?.()
  check('可逆暂停: 恢复后 _read 引用还原（同一函数）', winStdin._read === originalReadFn)
  check('可逆暂停: 恢复时 readStart 已调用', winStdin.handleCalls.includes('readStart'), winStdin.handleCalls.join(','))
  winStdin._read?.(1)
  check('可逆暂停: 恢复后原 _read 可再次触发', winStdin.handleCalls.includes('original-read'))

  // 重定向输入（fs.ReadStream）：没有 TTY handle，fail-closed 不暂停、
  // 不顶替 _read，避免破坏正常的流 refill。
  const bareStdin = makeStdin()
  delete (bareStdin as Partial<PauseStdin>)._handle
  check(
    '可逆暂停: 无 handle（重定向流）返回 undefined 且保留 _read',
    pauseNativeStdinRead(bareStdin, 'win32') === undefined && typeof bareStdin._read === 'function' && bareStdin._read.name === 'originalRead',
  )

  // ink.tsx 接线：suspend/resume 成对调用（源码断言，同 update.ts 先例）。
  const inkSource = readFileSync(new URL('../src/ink/ink.tsx', import.meta.url), 'utf8')
  check(
    'ink 接线: suspendStdin 暂停原生读并存恢复闭包',
    /this\.nativeReadRestore = pauseNativeStdinRead\(stdin\)/.test(inkSource),
  )
  check(
    'ink 接线: resumeStdin 先还原原生读再走既有恢复序列',
    /restoreNativeRead\?\.\(\)/.test(inkSource),
  )
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
