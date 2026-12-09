// The guard-call settings compared by the live run. V0 is what shipped before RAA-583; SHIPPED is whatever
// hooks/guard.ts says now.
import { GUARD_SETTINGS, GUARD_VERDICT_SCHEMA as VERDICT_SCHEMA, type GuardSettings } from '../../hooks/guard'

export const VARIANTS: Record<string, GuardSettings> = {
  V0: { maxTokens: 200, timeoutMs: 15_000 },
  V1: { maxTokens: 200, timeoutMs: 15_000, thinking: false },
  V2: { maxTokens: 200, timeoutMs: 15_000, effort: 'low' },
  V3: { maxTokens: 1024, timeoutMs: 15_000 },
  V4: { maxTokens: 1024, timeoutMs: 15_000, effort: 'low' },
  V5: { maxTokens: 1024, timeoutMs: 15_000, thinking: false },
  V6: { maxTokens: 200, timeoutMs: 15_000, schema: VERDICT_SCHEMA },
  V7: { maxTokens: 512, timeoutMs: 15_000, thinking: false, schema: VERDICT_SCHEMA },
  SHIPPED: GUARD_SETTINGS,
}
