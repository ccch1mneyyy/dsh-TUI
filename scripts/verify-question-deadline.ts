/**
 * rc.3 question timeout/deadline compatibility regression (AITOOL-28 T14).
 *
 * Drives the 0.3.0 `UserQuestionService` through the TUI's real shared
 * `QuestionStore` (the waterfall answerer used in production) and checks:
 * the `wait`/`timeoutMs` request union, deadline expiry dismissing the
 * parked question (no stranded dialog), the held state disabling expiry,
 * and a domain rejection being preserved while a deadline runs.
 *
 * Run: node --import tsx/esm scripts/verify-question-deadline.ts
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { UserQuestionError, UserQuestionService } from '@deepseek-ai/dsh-user-questions'
import { QuestionStore } from '../src/dsh-adapter/questions.js'

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`ok ${passed} - ${label}`)
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const QUESTION = { id: 'q1', question: 'Pick one', options: [{ label: 'a' }, { label: 'b' }] }

// 1. A plain request (neither `wait` nor `timeoutMs`) resolves through the
// real store — the request union stays backward compatible.
{
  const ctx = new Context()
  const service = new UserQuestionService(ctx)
  const store = new QuestionStore()
  ctx.on('user-questions/request', (request: never) => store.ask(request))
  const answer = service.ask({ questions: [QUESTION] })
  await sleep(20)
  store.answerCurrent({ selected: ['a'] })
  const result = await answer
  check('plain request resolves through the store', result.answers[0]?.selected.includes('a') === true, result)
}

// 2. Deadline expiry rejects with ASK_TIMED_OUT and dismisses the parked
// question via the store's existing abort seam.
{
  const ctx = new Context()
  const service = new UserQuestionService(ctx)
  const store = new QuestionStore()
  let dispatched: Parameters<QuestionStore['hasPendingRequest']>[0] | undefined
  ctx.on('user-questions/request', (request: never) => {
    dispatched = request
    return store.ask(request)
  })
  const answer = service.ask({ questions: [QUESTION], timeoutMs: 60 })
  const rejection = assert.rejects(answer, (error: unknown) => {
    check('deadline expiry rejects with ASK_TIMED_OUT', (error as { code?: string })?.code === 'ASK_TIMED_OUT', (error as { code?: string })?.code)
    return true
  })
  await sleep(150)
  await rejection
  check('the parked question is dismissed (no stranded dialog)', dispatched !== undefined && !store.hasPendingRequest(dispatched))
}

// 3. hold() permanently disables expiry; watch reports the held state.
{
  const ctx = new Context()
  const service = new UserQuestionService(ctx)
  const store = new QuestionStore()
  ctx.on('user-questions/request', (request: never) => store.ask(request))
  const answer = service.ask({ questions: [QUESTION], timeoutMs: 60 })
  await sleep(10)
  const deadline = (service as unknown as { deadlines: Map<string, { deadline: { hold: () => boolean; signal: AbortSignal; watch: (signal: AbortSignal) => AsyncGenerator<{ remainingMs?: number; held?: boolean }> } }> }).deadlines.values().next().value!.deadline
  check('hold() disables expiry', deadline.hold() === true)
  const stream = deadline.watch(new AbortController().signal)
  await sleep(120)
  const event = await stream.next()
  check('watch reports held after the original timeout', event.value?.held === true && !deadline.signal.aborted, event.value)
  store.answerCurrent({ selected: ['a'] })
  const result = await answer
  check('held question still resolves when answered', result.answers[0]?.selected.includes('a') === true, result)
}

// 4. A domain rejection during the deadline is preserved, not converted to
// a generic abort or to ASK_TIMED_OUT (the countdown/stream-failure path).
{
  const ctx = new Context()
  const service = new UserQuestionService(ctx)
  ctx.on('user-questions/request', () => Promise.reject(new UserQuestionError('user cancelled the review', 'ASK_CANCELLED')))
  await assert.rejects(service.ask({ questions: [QUESTION], timeoutMs: 5000 }), (error: unknown) => {
    check('domain rejection preserved during the deadline', (error as { code?: string })?.code === 'ASK_CANCELLED', (error as { code?: string })?.code)
    return true
  })
}

console.log(`question-deadline OK (${passed} checks)`)
