// State contract for the ctx nudge module (hooks/nudge.tsx).

/** What the band above the prompt is showing, or null for nothing. */
export type Nudge =
  | { kind: 'cold'; idleMinutes: number }
  | { kind: 'context'; percent: number }
  | { kind: 'ready' }

declare module 'claude-code' {
  interface PluginState {
    ctx: {
      /** The band's current message. */
      nudge: Nudge | null
      /** When the last main-loop turn ended, in $.clock.now() milliseconds; 0 before the first. */
      lastTurnEnd: number
      /** True from the moment /ctx:handoff starts until its turn ends. */
      isHandoffRunning: boolean
      /** Context used after the last turn, as a whole percentage of the auto-compact point; null before one. */
      contextShare: number | null
    }
  }
}
