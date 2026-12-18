import z from "@deepseek-ai/schemastery";
import { randomUUID } from "node:crypto";
//#region src/step-budget/index.ts
/**
* Step budget: a hard per-turn step ceiling, with graduated warnings.
*
* The problem it answers is a model that keeps investigating with no stop
* condition: one turn reached 203 steps and produced 286 万字 of thinking
* before the user interrupted it. `dsh-pi-mode/progress.js` cannot stop that
* — its silence timer resets every time a visible message is sent, and its
* reminder carries no consequence. This row is the counter-based backstop: it
* watches `agent/pre-step` and counts steps per turn, never resetting on
* visible text.
*
* The budget is 100 steps (WorkBuddy's `requestMaxStepLimit`). Each human
* user message that arrives during a turn besides the opening one raises it
* by 10: the user speaking is a signal the turn still has work to do. All
* other inputs (time-context, memory, progress reminders) do not count.
* Each successful file write operation (write/edit/apply_patch/
* str_replace_editor) raises it by 5: writing means the turn is producing
* deliverable work, not idling in investigation. Failed writes earn nothing.
* Shell commands are not classified.
*
* Warnings arrive by remaining steps only — the opening step is silent, and
* so is everything above 50 steps. The tiers are 50 / 25 / 10 / 3. At zero
* the next proposed step is rejected (no step opens; the turn ends `blocked`).
*
* Coexistence with the pi-mode progress reminder (the only other listener
* that adds messages at this point):
*  - its silence timer resets only on `source.kind === 'user'`, so notices we
*    inject use their own `dsh-step-budget` kind and never reset it;
*  - it skips its own reminder when the claimed batch carries one already, and
*    we skip ours when its message is already in the decision — one notice a
*    step at most. A rejection is ours alone and is never yielded.
*
* @module step-budget
*/
/** Stable Cordis plugin name for the step-budget row. */
const name = "step-budget";
/** Source kind stamped on a step-budget notice. Never `'user'` — see module doc. */
const STEP_BUDGET_SOURCE_KIND = "dsh-step-budget";
/** Default per-turn step budget. Mirrors WorkBuddy's requestMaxStepLimit. */
const DEFAULT_STEP_BUDGET = 100;
/** Steps granted per extra human user message in the same turn. */
const DEFAULT_USER_MESSAGE_BONUS = 10;
/** Steps granted for each successful file write operation in the same turn. */
const DEFAULT_WRITE_BONUS = 5;
/**
* Tool names that count as a file write operation. Only these four write
* files; every other tool (read, search, shell) leaves the budget alone —
* shell commands are not classified because their effect is unknowable.
*/
const WRITE_TOOL_NAMES = [
	"write",
	"edit",
	"apply_patch",
	"str_replace_editor"
];
/**
* Remaining-step thresholds, smallest first. A warning fires the first time
* `left <= tier` and then never again for that tier.
*/
const WARNING_TIERS = [
	3,
	10,
	25,
	50
];
/** The source kind real human input carries (same vocabulary as the memory row). */
const HUMAN_SOURCE_KIND = "user";
/** The pi-mode progress reminder's source kind; used only to avoid a double notice. */
const PROGRESS_REMINDER_SOURCE_KIND = "pi-progress-reminder";
/**
* Schema mirroring {@link Config}. The exported name is the loader
* contract: DSH reads `Config` and nothing else.
*/
const Config = z.object({
	enabled: z.boolean().default(true).description("是否启用步数上限"),
	budget: z.number().default(100).description("每轮步数上限（基准）"),
	userMessageBonus: z.number().default(10).description("本轮内每多一条用户消息增加的步数"),
	writeBonus: z.number().default(5).description("本轮内每次成功的文件写入增加的步数")
});
/** Back-compat alias: both names are the same schema object. */
const ConfigSchema = Config;
/**
* Count the human user messages committed in one turn, opening message included.
*
* Reads the session log rather than the pre-step batch so the count survives
* a resume mid-turn; returns zero when the log has no boundary for the turn.
* @param session - the Agent's session.
* @param turn - the turn whose boundary to count from.
* @returns how many `source.kind === 'user'` messages came in this turn.
*/
function userMessagesInTurn(session, turn) {
	let events;
	try {
		events = session.snapshotEvents() ?? [];
	} catch {
		return 0;
	}
	let start = -1;
	for (let index = 0; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type === "turn/start" && event.data?.turn === turn) start = index;
	}
	if (start < 0) return 0;
	let count = 0;
	for (let index = start + 1; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type !== "user/message") continue;
		if ((event.data?.message?.source ?? event.data?.source)?.kind === HUMAN_SOURCE_KIND) count += 1;
	}
	return count;
}
/**
* Count the human messages in the batch claimed for this step.
*
* At pre-step time a freshly claimed user message is in `payload.messages`
* but not yet committed to the log (the `user/message` event lands after
* `step/start`), so the log count alone would lag a step behind.
* @param messages - the claimed batch the caller sees.
* @returns how many carry `source.kind === 'user'`.
*/
function claimedHumanMessages(messages) {
	let count = 0;
	for (const message of messages) if (message.source?.kind === HUMAN_SOURCE_KIND) count += 1;
	return count;
}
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
function writeOperationsInTurn(session, turn) {
	let events;
	try {
		events = session.snapshotEvents() ?? [];
	} catch {
		return 0;
	}
	let start = -1;
	for (let index = 0; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type === "turn/start" && event.data?.turn === turn) start = index;
	}
	if (start < 0) return 0;
	const writeCalls = /* @__PURE__ */ new Set();
	for (let index = start + 1; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type === "tool/call" && typeof event.data?.name === "string" && WRITE_TOOL_NAMES.includes(event.data.name) && typeof event.data.callId === "string") writeCalls.add(event.data.callId);
	}
	let count = 0;
	for (let index = start + 1; index < events.length; index += 1) {
		const raw = events[index];
		if (typeof raw !== "object" || raw === null) continue;
		const event = raw;
		if (event.type !== "tool/result") continue;
		const id = event.data?.message?.toolCallId;
		if (typeof id !== "string" || !writeCalls.has(id)) continue;
		if (event.data?.message?.isError === true) continue;
		count += 1;
		writeCalls.delete(id);
	}
	return count;
}
/**
* The turn's budget: the base plus the bonus for each extra user message.
* @param userMessages - every human message seen this turn, opening included.
* @param base - the base budget.
* @param bonus - steps per extra message.
* @param writeOps - successful file write operations this turn.
* @param writeBonus - steps per write operation.
* @returns the ceiling for this turn.
*/
function budgetForTurn(userMessages, base = 100, bonus = 10, writeOps = 0, writeBonus = 5) {
	return base + Math.max(0, userMessages - 1) * bonus + Math.max(0, writeOps) * writeBonus;
}
/**
* The warning text for one tier at the moment it fires.
* @param tier - the remaining-step threshold that was crossed.
* @param used - steps already used this turn.
* @param budget - this turn's ceiling.
* @returns the model-facing notice text.
*/
function stepBudgetNoticeText(tier, used, budget) {
	const left = budget - used;
	if (tier === 50) return `【步数预算】已用 ${used}/${budget} 步，还剩 ${left} 步。接下来只做完成当前任务必需的事，别顺手扩大范围。`;
	if (tier === 25) return `【步数预算】已用 ${used}/${budget} 步，还剩 ${left} 步。开始收尾：不再开始新的工作，把手上的事做完。`;
	if (tier === 10) return `【步数预算】已用 ${used}/${budget} 步，还剩 ${left} 步。只做收尾必需的最后几步，然后立即给出最终答复；如果觉得当前信息不足以给出可靠结论，就如实说明还缺什么，不要硬凑。`;
	return `【步数预算】只剩 ${left} 步。立即给出最终答复，结束本轮；如果觉得当前信息不足以给出可靠结论，就如实说明还缺什么，不要硬凑。`;
}
/**
* Pick the warning a step should deliver, if any. Does not mutate `warned`:
* a caller that yields the notice (a progress reminder already occupies this
* step) leaves the tier unspent for the next step.
* @param left - remaining steps before the proposed step.
* @param warned - tiers already announced this turn.
* @returns the tier to announce (most urgent among reached), or undefined.
*/
function pickWarningTier(left, warned) {
	if (left <= 0) return void 0;
	const fresh = WARNING_TIERS.filter((tier) => left <= tier).filter((tier) => !warned.has(tier));
	return fresh.length === 0 ? void 0 : fresh[0];
}
/** The notice message carrying one budget warning. */
function stepBudgetMessage(text) {
	return {
		id: randomUUID(),
		role: "user",
		content: [{
			type: "text",
			text
		}],
		source: {
			kind: STEP_BUDGET_SOURCE_KIND,
			form: "notice",
			summary: "步数预算提醒"
		}
	};
}
/** Whether the decided batch already carries a pi-mode progress reminder. */
function hasProgressReminder(messages) {
	return messages.some((message) => typeof message === "object" && message !== null && message.source?.kind === PROGRESS_REMINDER_SOURCE_KIND);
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
function evaluateStep(state, payload, base = 100, bonus = 10, writeBonus = 5) {
	if (state.turn !== payload.turn) {
		state.turn = payload.turn;
		state.warned.clear();
	}
	const budget = budgetForTurn(userMessagesInTurn(payload.agent.session, payload.turn) + claimedHumanMessages(payload.messages), base, bonus, writeOperationsInTurn(payload.agent.session, payload.turn), writeBonus);
	const used = payload.step - 1;
	const left = budget - used;
	if (left <= 0) return { kind: "reject" };
	const tier = pickWarningTier(left, state.warned);
	if (tier === void 0) return { kind: "ok" };
	return {
		kind: "warn",
		tier,
		text: stepBudgetNoticeText(tier, used, budget)
	};
}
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
async function withStepBudget(state, payload, next, logger, config = {}) {
	const decision = await next();
	if (decision.kind === "reject") return decision;
	try {
		const verdict = evaluateStep(state, payload, config.budget ?? 100, config.userMessageBonus ?? 10, config.writeBonus ?? 5);
		if (verdict.kind === "reject") return { kind: "reject" };
		if (verdict.kind === "warn" && verdict.tier !== void 0 && verdict.text !== void 0) {
			if (hasProgressReminder(decision.messages)) return decision;
			state.warned.add(verdict.tier);
			return {
				...decision,
				messages: [...decision.messages, stepBudgetMessage(verdict.text)]
			};
		}
		return decision;
	} catch (error) {
		logger.warn(`step-budget: step ${payload.turn}.${payload.step} evaluation skipped: ${error instanceof Error ? error.message : String(error)}`);
		return decision;
	}
}
/** Default state for one Agent. */
function createStepBudgetState() {
	return {
		turn: void 0,
		warned: /* @__PURE__ */ new Set()
	};
}
/**
* Cordis entry point.
* @param ctx - the plugin context.
* @param config - resolved plugin configuration.
*/
function apply(ctx, config) {
	if (config.enabled === false) return;
	const logger = { warn: (message) => ctx.logger.warn(`step-budget: ${message}`) };
	const stepConfig = {
		budget: config.budget ?? 100,
		userMessageBonus: config.userMessageBonus ?? 10,
		writeBonus: config.writeBonus ?? 5
	};
	ctx.on("agent/created", (({ agent }) => {
		const state = createStepBudgetState();
		agent.ctx.on("agent/pre-step", ((payload, next) => withStepBudget(state, payload, next, logger, stepConfig)), { prepend: true });
	}));
}
//#endregion
export { Config, ConfigSchema, DEFAULT_STEP_BUDGET, DEFAULT_USER_MESSAGE_BONUS, DEFAULT_WRITE_BONUS, STEP_BUDGET_SOURCE_KIND, WARNING_TIERS, WRITE_TOOL_NAMES, apply, budgetForTurn, claimedHumanMessages, createStepBudgetState, evaluateStep, name, pickWarningTier, stepBudgetMessage, stepBudgetNoticeText, userMessagesInTurn, withStepBudget, writeOperationsInTurn };
