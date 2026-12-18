import z from "@deepseek-ai/schemastery";
import { Context } from "@deepseek-ai/cordis";
//#region src/step-budget/index.d.ts
/** Stable Cordis plugin name for the step-budget row. */
declare const name = "step-budget";
/** Source kind stamped on a step-budget notice. Never `'user'` — see module doc. */
declare const STEP_BUDGET_SOURCE_KIND = "dsh-step-budget";
/** Default per-turn step budget. Mirrors WorkBuddy's requestMaxStepLimit. */
declare const DEFAULT_STEP_BUDGET = 100;
/** Steps granted per extra human user message in the same turn. */
declare const DEFAULT_USER_MESSAGE_BONUS = 10;
/** Steps granted for each successful file write operation in the same turn. */
declare const DEFAULT_WRITE_BONUS = 5;
/**
 * Tool names that count as a file write operation. Only these four write
 * files; every other tool (read, search, shell) leaves the budget alone —
 * shell commands are not classified because their effect is unknowable.
 */
declare const WRITE_TOOL_NAMES: readonly string[];
/**
 * Remaining-step thresholds, smallest first. A warning fires the first time
 * `left <= tier` and then never again for that tier.
 */
declare const WARNING_TIERS: readonly number[];
/** Plugin configuration. */
interface Config {
  /** Whether the step-budget row runs at all. */
  enabled?: boolean;
  /** Hard per-turn step ceiling before user-message bonuses. */
  budget?: number;
  /** Extra steps granted for each human user message after the opening one. */
  userMessageBonus?: number;
  /** Extra steps granted for each successful file write operation. */
  writeBonus?: number;
}
/**
 * Schema mirroring {@link Config}. The exported name is the loader
 * contract: DSH reads `Config` and nothing else.
 */
declare const Config: z<Config>;
/** Back-compat alias: both names are the same schema object. */
declare const ConfigSchema: z<Config>;
/** The slice of an Agent this row reads. */
interface StepBudgetAgent {
  readonly id: string;
  readonly ctx: StepBudgetAgentContext;
}
interface StepBudgetAgentContext {
  on: (event: string, listener: (payload: never) => void, options?: {
    prepend?: boolean;
  }) => () => void;
}
/** The slice of the `agent/pre-step` payload this row reads. */
interface StepBudgetPayload {
  readonly turn: number;
  readonly step: number;
  readonly messages: readonly StepBudgetMessage[];
  readonly agent: {
    readonly id: string;
    readonly session: StepBudgetSession;
  };
}
/** One message already in the decided batch. */
interface StepBudgetMessage {
  readonly source?: {
    readonly kind?: string;
  } | undefined;
}
/** The slice of a Session this row reads. */
interface StepBudgetSession {
  snapshotEvents: () => readonly unknown[];
}
/** The decision shape shared with the pre-step waterfall. */
type StepBudgetDecision = {
  readonly kind: 'reject';
} | {
  readonly kind: 'enter';
  readonly messages: readonly unknown[];
  readonly startsRequestSeries?: true;
};
/** Mutable per-Agent (per-turn) budget state. */
interface StepBudgetState {
  turn: number | undefined;
  warned: Set<number>;
}
/** A notice message this row hands to `agent/pre-step`. */
interface StepBudgetNotice {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly {
    readonly type: 'text';
    readonly text: string;
  }[];
  readonly source: {
    readonly kind: typeof STEP_BUDGET_SOURCE_KIND;
    readonly form: 'notice';
    readonly summary: string;
  };
}
/**
 * Count the human user messages committed in one turn, opening message included.
 *
 * Reads the session log rather than the pre-step batch so the count survives
 * a resume mid-turn; returns zero when the log has no boundary for the turn.
 * @param session - the Agent's session.
 * @param turn - the turn whose boundary to count from.
 * @returns how many `source.kind === 'user'` messages came in this turn.
 */
declare function userMessagesInTurn(session: StepBudgetSession, turn: number): number;
/**
 * Count the human messages in the batch claimed for this step.
 *
 * At pre-step time a freshly claimed user message is in `payload.messages`
 * but not yet committed to the log (the `user/message` event lands after
 * `step/start`), so the log count alone would lag a step behind.
 * @param messages - the claimed batch the caller sees.
 * @returns how many carry `source.kind === 'user'`.
 */
declare function claimedHumanMessages(messages: readonly StepBudgetMessage[]): number;
/**
 * Count the successful file write operations committed in one turn.
 *
 * Reads the session log: a `tool/call` names the tool and a matching
 * `tool/result` records whether it succeeded (`isError !== true`). Only the
 * four file-write tools in {@link WRITE_TOOL_NAMES} count; a failed write
 * earns nothing — the point is to reward progress, not attempts.
 * @param session - the Agent's session.
 * @param turn - the turn whose operations to count.
 * @returns how many successful write operations happened this turn.
 */
declare function writeOperationsInTurn(session: StepBudgetSession, turn: number): number;
/**
 * The turn's budget: the base plus the bonus for each extra user message.
 * @param userMessages - every human message seen this turn, opening included.
 * @param base - the base budget.
 * @param bonus - steps per extra message.
 * @param writeOps - successful file write operations this turn.
 * @param writeBonus - steps per write operation.
 * @returns the ceiling for this turn.
 */
declare function budgetForTurn(userMessages: number, base?: number, bonus?: number, writeOps?: number, writeBonus?: number): number;
/**
 * The warning text for one tier at the moment it fires.
 * @param tier - the remaining-step threshold that was crossed.
 * @param used - steps already used this turn.
 * @param budget - this turn's ceiling.
 * @returns the model-facing notice text.
 */
declare function stepBudgetNoticeText(tier: number, used: number, budget: number): string;
/**
 * Pick the warning a step should deliver, if any. Does not mutate `warned`:
 * a caller that yields the notice (a progress reminder already occupies this
 * step) leaves the tier unspent for the next step.
 * @param left - remaining steps before the proposed step.
 * @param warned - tiers already announced this turn.
 * @returns the tier to announce (most urgent among reached), or undefined.
 */
declare function pickWarningTier(left: number, warned: ReadonlySet<number>): number | undefined;
/** The notice message carrying one budget warning. */
declare function stepBudgetMessage(text: string): StepBudgetNotice;
/** What one step's evaluation decided. */
interface StepBudgetVerdict {
  readonly kind: 'ok' | 'warn' | 'reject';
  readonly tier?: number;
  readonly text?: string;
}
/**
 * Evaluate one proposed step against the turn's budget.
 * @param state - the per-Agent state (turn + spent warning tiers).
 * @param payload - the pre-step payload.
 * @param base - the base budget.
 * @param bonus - steps per extra user message.
 * @param writeBonus - steps per successful write operation.
 * @returns the verdict for this step (does not spend a tier by itself).
 */
declare function evaluateStep(state: StepBudgetState, payload: StepBudgetPayload, base?: number, bonus?: number, writeBonus?: number): StepBudgetVerdict;
/**
 * Wrap one `agent/pre-step` waterfall call: call `next()` first, then apply
 * the budget to the resulting decision.
 *
 * Failures are logged and never block the step (same rule as the memory row).
 * @param state - per-Agent state.
 * @param payload - the pre-step payload.
 * @param next - the rest of the waterfall.
 * @param logger - diagnostic sink.
 * @param config - effective budget settings.
 * @returns the decision the loop should act on.
 */
declare function withStepBudget(state: StepBudgetState, payload: StepBudgetPayload, next: () => Promise<StepBudgetDecision>, logger: {
  warn(message: string): void;
}, config?: Pick<Config, 'budget' | 'userMessageBonus' | 'writeBonus'>): Promise<StepBudgetDecision>;
/** Default state for one Agent. */
declare function createStepBudgetState(): StepBudgetState;
/**
 * Cordis entry point.
 * @param ctx - the plugin context.
 * @param config - resolved plugin configuration.
 */
declare function apply(ctx: Context, config: Config): void;
//#endregion
export { Config, ConfigSchema, DEFAULT_STEP_BUDGET, DEFAULT_USER_MESSAGE_BONUS, DEFAULT_WRITE_BONUS, STEP_BUDGET_SOURCE_KIND, StepBudgetAgent, StepBudgetAgentContext, StepBudgetDecision, StepBudgetMessage, StepBudgetNotice, StepBudgetPayload, StepBudgetSession, StepBudgetState, StepBudgetVerdict, WARNING_TIERS, WRITE_TOOL_NAMES, apply, budgetForTurn, claimedHumanMessages, createStepBudgetState, evaluateStep, name, pickWarningTier, stepBudgetMessage, stepBudgetNoticeText, userMessagesInTurn, withStepBudget, writeOperationsInTurn };