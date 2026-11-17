// Handoff nudges: a band above the prompt that says when to run /ctx:handoff, and a /clear pre-filled after it.
//
// - Cold: the prompt cache expires after the session sits idle (5 minutes or 1 hour, learned from what the
//   API reports), so the next message re-sends the whole conversation at full price.
// - Context: the conversation has used a set share of the room before auto-compaction (default 80%).
// - Ready: /ctx:handoff finished; /clear is waiting in the prompt box and STATE.md reloads after it.
// A status entry under the prompt always shows the context share and the time left on the cache.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Nudge } from '../types'

const nudge = atom({ plugin: 'ctx', key: 'nudge' } as const, null as Nudge | null)
const lastTurnEnd = atom({ plugin: 'ctx', key: 'lastTurnEnd' } as const, 0)
const isHandoffRunning = atom({ plugin: 'ctx', key: 'isHandoffRunning' } as const, false)
const contextShare = atom({ plugin: 'ctx', key: 'contextShare' } as const, null as number | null)

const MINUTE = 60_000
const SHORT_TTL = 5 * MINUTE
const LONG_TTL = 60 * MINUTE
const TTL_KEY = 'cacheTtlMs' // learned lifetime, kept across sessions in $.store
const HANDOFF = 'ctx:handoff'

let coldTimer: { cancel: () => void } | undefined
let ticker: { cancel: () => void } | undefined
let isTurnRunning = false

// The cache lifetime, learned from earlier sessions. Until a gap has shown it, assume the hour.
async function cacheTtl($: EngineInterface) {
  const stored = Number(await $.store.get(TTL_KEY))
  return stored === SHORT_TTL || stored === LONG_TTL ? stored : LONG_TTL
}

async function armColdTimer($: EngineInterface, endedAt: number) {
  coldTimer?.cancel()
  const wait = endedAt + (await cacheTtl($)) - (await $.clock.now())
  coldTimer = $.clock.after(Math.max(wait, 0), async () => {
    if ((await read($, isHandoffRunning)) || (await read($, lastTurnEnd)) !== endedAt) return
    const idleMinutes = Math.round(((await $.clock.now()) - endedAt) / MINUTE)
    await update($, nudge, () => ({ kind: 'cold' as const, idleMinutes }))
    $.ui.toast('Session is cold: run /ctx:handoff before your next message', { timeoutMs: 10_000 })
    await refreshStatus($)
  })
}

// The always-on entry, e.g. "ctx 34% of auto-compact · cache warm 52m", ending in a handoff hint when due.
async function refreshStatus($: EngineInterface, threshold = thresholdPercent) {
  if ((await read($, nudge))?.kind === 'ready') {
    $.ui.status('Handoff saved → run /clear to start fresh (it is in the prompt box)')
    return
  }
  const percent = await read($, contextShare)
  const endedAt = await read($, lastTurnEnd)
  const parts = [percent === null ? 'ctx: measured after the first reply' : `ctx ${percent}% of auto-compact`]
  let isDue = percent !== null && percent >= threshold

  if (isTurnRunning) parts.push('cache warm')
  else if (endedAt) {
    const left = endedAt + (await cacheTtl($)) - (await $.clock.now())
    if (left > 0) parts.push(`cache warm ${Math.ceil(left / MINUTE)}m`)
    else {
      parts.push('cache cold')
      isDue = true
    }
  }

  $.ui.status(parts.join(' · ') + (isDue ? ' → /ctx:handoff' : ''))
}

// Count the cache down once a minute.
function startTicker($: EngineInterface) {
  if (!ticker) ticker = $.clock.every(MINUTE, () => void refreshStatus($))
}

let thresholdPercent = 80

async function reset($: EngineInterface) {
  coldTimer?.cancel()
  await update($, nudge, () => null)
  await update($, lastTurnEnd, () => 0)
  await update($, isHandoffRunning, () => false)
  await update($, contextShare, () => null)
  isTurnRunning = false
  await refreshStatus($)
}

export const register: Register = (on, options) => {
  const configured = Number(options.contextPercent)
  const contextPercent = configured > 0 && configured <= 100 ? configured : 80
  thresholdPercent = contextPercent
  ticker = undefined // a reload drops the old timers

  // A reload drops timers: re-arm from the last turn's end.
  on('session.start', async ($, e, next) => {
    const endedAt = await read($, lastTurnEnd)
    if (endedAt) await armColdTimer($, endedAt)
    startTicker($)
    await refreshStatus($)
    return next(e)
  })

  // /clear: the old conversation and its nudges are gone.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') await reset($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === HANDOFF) await update($, isHandoffRunning, () => true)
    await update($, nudge, () => null)
    if (!e.command) {
      isTurnRunning = true
      await refreshStatus($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The model can run the skill on its own, for example when asked to "wrap up".
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (e.skill === HANDOFF) await update($, isHandoffRunning, () => true)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) return next(e)
    const now = await $.clock.now()

    // Learn the cache lifetime from a turn that started after a gap of 5 to 60 minutes:
    // a cache hit means the hour, a near-total miss means five minutes.
    const previousEnd = await read($, lastTurnEnd)
    const u = e.usage
    if (previousEnd && u && !e.isAborted) {
      const gap = now - e.durationMs - previousEnd
      const total = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      if (gap > SHORT_TTL + 30_000 && gap < LONG_TTL - 30_000 && total > 10_000) {
        if (u.cache_read_input_tokens > total * 0.5) await $.store.set(TTL_KEY, LONG_TTL)
        else if (u.cache_read_input_tokens < total * 0.1) await $.store.set(TTL_KEY, SHORT_TTL)
      }
    }

    isTurnRunning = false
    await update($, lastTurnEnd, () => now)
    await armColdTimer($, now)
    startTicker($)

    // Measure against the auto-compact point, or the whole window when auto-compact is off.
    const usage = await $.session.usage({ breakdown: 'summary' })
    const tokens = usage.context.tokens
    const limit = usage.context.breakdown?.autoCompactThreshold ?? usage.context.window
    const percent = tokens && limit ? Math.round((tokens / limit) * 100) : null
    await update($, contextShare, () => percent)
    await refreshStatus($)

    if (await read($, isHandoffRunning)) {
      await update($, isHandoffRunning, () => false)
      if (e.reason === 'answer') {
        await update($, nudge, () => ({ kind: 'ready' as const }))
        $.ui.toast('Handoff saved. Run /clear to start a fresh session.', { timeoutMs: 15_000 })
        try {
          await $.prompt.fill({ text: '/clear' })
        } catch {} // the band still says to run /clear
      }
      await refreshStatus($)
      return next(e)
    }

    if (percent !== null && percent >= contextPercent) {
      await update($, nudge, () => ({ kind: 'context' as const, percent }))
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, nudge)
    if (e.props.hasSurvey || !current) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const message =
      current.kind === 'cold'
        ? `Session cold (idle ${current.idleMinutes} min). Run /ctx:handoff, then /clear, to avoid re-sending the whole conversation.`
        : current.kind === 'context'
          ? `Context at ${current.percent}% of the auto-compact point. Run /ctx:handoff, then /clear.`
          : 'Handoff saved. Press Enter to /clear; STATE.md loads in the new session.'

    return (
      <Box>
        <Text color={current.kind === 'ready' ? 'green' : 'yellow'}>{message} </Text>
        <Button key="dismiss" label="Dismiss" onPress={() => update($, nudge, () => null)} />
      </Box>
    )
  })
}
