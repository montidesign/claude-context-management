import { expect, mock, test } from 'claude-code/testing'

const BAND = { plugin: 'ctx', component: 'AbovePrompt', props: { hasSurvey: false } } as const
const MINUTE = 60_000

function engine(on: Parameters<Parameters<typeof test>[1]>[1], tokens: number, filled: string[], toasts: string[] = []) {
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.fill', (_, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: { tokens, window: 200_000, breakdown: { autoCompactThreshold: 160_000 } },
    },
  }))
}

const turn = (durationMs = 1000) => ({
  answer: 'ok',
  durationMs,
  isAborted: false,
  turnId: 't',
  reason: 'answer' as const,
  usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' },
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the band warns once the cache lifetime passes (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    mock.store(on, { cacheTtlMs: 5 * MINUTE })
    engine(on, 20_000, [])

    await $.turn.complete(turn())
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /cold/ })).toBeUndefined()

    await clock.advance(5 * MINUTE + 1)
    expect((await ui.find({ type: 'Text', text: /cold/ }))?.text).toMatch(/idle 5 min/)
    await ui.unmount()
  })

  test(`the band warns near the auto-compact point (${surface})`, async ($, on) => {
    mock.clock(on, { now: 1_000_000 })
    mock.store(on)
    engine(on, 130_000, []) // 130k of a 160k threshold: 81%

    await $.turn.complete(turn())
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /auto-compact/ }))?.text).toMatch(/81%/)
    await ui.unmount()
  })

  test(`after /ctx:handoff, /clear waits in the prompt box (${surface})`, async ($, on) => {
    mock.clock(on, { now: 1_000_000 })
    mock.store(on)
    const filled: string[] = []
    const toasts: string[] = []
    const lines: (string | undefined)[] = []
    on('ui.status', (_, e) => {
      lines.push(e.text)
      return { value: undefined }
    })
    engine(on, 20_000, filled, toasts)

    await $.prompt.submit({ text: '/ctx:handoff', command: { name: 'ctx:handoff', args: '' } } as never)
    await $.turn.complete(turn())

    expect(filled).toEqual(['/clear'])
    expect(toasts.at(-1)).toMatch(/Run \/clear/)
    expect(lines.at(-1)).toMatch(/run \/clear/)
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Handoff saved/ }))?.text).toBeDefined()
    await ui.unmount()
  })
}

test('the status entry shows the context share and counts the cache down', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on, { cacheTtlMs: 5 * MINUTE })
  const lines: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    lines.push(e.text)
    return { value: undefined }
  })
  engine(on, 40_000, []) // 40k of a 160k threshold: 25%

  await $.turn.complete(turn())
  expect(lines.at(-1)).toBe('ctx 25% of auto-compact · cache warm 5m')

  await clock.advance(2 * MINUTE)
  expect(lines.at(-1)).toBe('ctx 25% of auto-compact · cache warm 3m')

  await clock.advance(4 * MINUTE)
  expect(lines.at(-1)).toBe('ctx 25% of auto-compact · cache cold → /ctx:handoff')
})
