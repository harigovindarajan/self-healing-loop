/**
 * Guardrail 8 — kill switch.
 *
 * The cheap, always-checked emergency brake. At EVERY FSM transition the Reviewer runs this first:
 * if a human flipped the global `PLAYWRIGHT_AGENTS_DISABLE` env flag OR a DB-backed config row says
 * the agents are disabled, the whole run must hard-stop with `action: "abort"`. When both signals
 * are clear it passes, letting the remaining (more expensive) guardrails run.
 *
 * Single responsibility: it ONLY consults the two kill signals. It reads nothing else off the
 * context — not the diff, not the classification, not prior heals — so it stays trivially cheap and
 * is the safe thing to evaluate on every transition.
 *
 * Purity / offline-testability: both signals arrive via the injected `ctx.killSignal` (refinement
 * from the shared contract). `envDisabled()` is a sync read of `process.env`; `dbFlag()` is an
 * injected async getter standing in for a `patterns`/config row — so this guardrail never touches a
 * live DB or the network and is fully exercised with fakes.
 *
 * Boundary: imports the `Guardrail`/`GuardrailContext`/`GuardrailResult` types from the local shared
 * contract only. No @shl/db, no other adapter — honours `no-adapter-to-adapter`.
 */
import type { Guardrail, GuardrailContext, GuardrailResult } from "./types.js";

export const killSwitch: Guardrail = {
  id: "kill-switch",
  description:
    "Hard-aborts the run when PLAYWRIGHT_AGENTS_DISABLE is set or the DB kill flag reports disabled.",

  async check(ctx: GuardrailContext): Promise<GuardrailResult> {
    const { killSignal } = ctx;

    // Env flag first: a synchronous, zero-cost read. Short-circuits before we await the DB getter.
    if (killSignal.envDisabled()) {
      return {
        ok: false,
        action: "abort",
        reason: "Kill switch tripped: env PLAYWRIGHT_AGENTS_DISABLE is set.",
      };
    }

    // DB-backed flag (injected getter): a human-toggled config row disabling the agents fleet-wide.
    if (await killSignal.dbFlag()) {
      return {
        ok: false,
        action: "abort",
        reason: "Kill switch tripped: DB kill flag reports agents disabled.",
      };
    }

    // Both signals clear — let the run proceed.
    return { ok: true };
  },
};
