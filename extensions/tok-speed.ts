/**
 * tok-speed — live tokens/sec, TTFT, and spend tracker for pi's footer.
 *
 * Status line (default footer stays untouched):
 * - While streaming:    `⚡ ~54 tok/s · avg 57 · ttft 1.2s · $0.0123 · ↓~1.2k tok`
 * - Message finalized:  `⚡ 58 tok/s · avg 57 · ttft 1.2s · $0.0123 · ↓256 tok`
 * - Turn ended:         `⚡ avg 57 tok/s (glm 51 · dsv4 69) · ttft 1.4s · $0.0123 · 12 msg`
 *
 * Commands:
 * - `/tokspeed`         toggle on/off
 * - `/tokspeed on|off`  explicit toggle
 * - `/tokspeed stats`   cross-session per-model speed & spend leaderboard
 * - `/tokspeed reset`   reset current session counters
 *
 * Debug: TOKSPEED_DEBUG=1 → <os.tmpdir()>/tok-speed.log
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	SessionTracker,
	formatDuration,
	formatFinalizedStatus,
	formatMoney,
	formatStatsLeaderboard,
	formatStreamingStatus,
	formatTokens,
	formatTurnEndStatus,
	summarizeStatsLog,
	type SessionStatsRecord,
} from "../lib/metrics.ts";

const KEY = "tok-speed";
const DEFAULT_THROTTLE_MS = 250;

export interface TokSpeedOptions {
	now?: () => number;
	statsPath?: string;
	debugPath?: string;
	debug?: boolean;
	throttleMs?: number;
}

export function createTokSpeedExtension(options: TokSpeedOptions = {}) {
	const now = options.now ?? (() => Date.now());
	const statsPath = options.statsPath ?? join(homedir(), ".pi", "agent", "tok-speed-stats.jsonl");
	const debugPath = options.debugPath ?? join(tmpdir(), "tok-speed.log");
	const debug = options.debug ?? process.env.TOKSPEED_DEBUG === "1";
	const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;

	const dbg = (line: string) => {
		if (!debug) return;
		try {
			mkdirSync(dirname(debugPath), { recursive: true });
			appendFileSync(debugPath, `${new Date(now()).toISOString()} ${line}\n`);
		} catch {
			/* ignore debug write errors */
		}
	};

	return function registerTokSpeed(pi: ExtensionAPI) {
		let enabled = true;
		const tracker = new SessionTracker();

		pi.on("session_start", async (_event, ctx) => {
			tracker.reset();
			if (!ctx.hasUI) return;
			try {
				const lines = readFileSync(statsPath, "utf-8")
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean);
				const last = lines[lines.length - 1];
				if (last) {
					const s = JSON.parse(last) as Partial<SessionStatsRecord>;
					if (s && typeof s.cost === "number") {
						const ttftPart =
							typeof s.avgTtftSec === "number" ? ` · ttft ${formatDuration(s.avgTtftSec)}` : "";
						ctx.ui.notify(
							`last session: ⚡ avg ${s.avgTokPerSec?.toFixed(0) ?? "?"} tok/s${ttftPart} · ${formatMoney(s.cost)} · ${s.messages ?? "?"} msg · ↑${formatTokens(s.inputTokens ?? 0)} ↓${formatTokens(s.outputTokens ?? 0)} tok`,
							"info",
						);
					}
				}
			} catch {
				/* no stats file yet */
			}
		});

		pi.registerCommand("tokspeed", {
			description: "Toggle live tokens/sec status or show cross-session stats (on|off|stats|reset)",
			handler: async (args, ctx) => {
				const sub = (typeof args === "string" ? args : "").trim().toLowerCase();

				if (sub === "stats") {
					try {
						const raw = readFileSync(statsPath, "utf-8");
						ctx.ui.notify(formatStatsLeaderboard(summarizeStatsLog(raw)), "info");
					} catch {
						ctx.ui.notify("tok-speed stats: no sessions recorded yet", "info");
					}
					return;
				}

				if (sub === "reset") {
					tracker.reset();
					if (enabled) {
						ctx.ui.setStatus(KEY, ctx.ui.theme.fg("dim", "⚡ tok-speed on"));
					}
					ctx.ui.notify("tok-speed session counters reset", "info");
					return;
				}

				if (sub === "on") {
					enabled = true;
				} else if (sub === "off") {
					enabled = false;
				} else {
					enabled = !enabled;
				}

				if (enabled) {
					const line = tracker.msgCount > 0 ? formatTurnEndStatus(tracker) : "⚡ tok-speed on";
					ctx.ui.setStatus(KEY, ctx.ui.theme.fg("dim", line));
					ctx.ui.notify("tok-speed on", "info");
				} else {
					ctx.ui.setStatus(KEY, undefined);
					ctx.ui.notify("tok-speed off", "info");
				}
			},
		});

		pi.on("model_select", async (event, ctx) => {
			if (!ctx.hasUI) return;
			const c = event.model?.cost;
			const s = tracker.perModel.get(event.model?.id ?? "");
			const sesPart =
				s && s.msgs > 0 && s.sec > 0
					? ` · this session: ${s.msgs} msg · avg ${(s.tokens / s.sec).toFixed(0)} tok/s · ${formatMoney(s.cost)}`
					: "";
			if (c) {
				ctx.ui.notify(
					`${event.model.id}: in $${c.input}/M · out $${c.output}/M tok${c.cacheRead ? ` · cache read $${c.cacheRead}/M` : ""}${sesPart}`,
					"info",
				);
			}
		});

		pi.on("turn_start", async () => {
			if (!enabled) return;
			tracker.markRequestStart(now(), false);
		});

		pi.on("before_provider_request", async () => {
			if (!enabled) return;
			tracker.markRequestStart(now(), true);
		});

		pi.on("message_update", async (event, ctx) => {
			if (!enabled || (!ctx.hasUI && !debug)) return;
			const ev = event.assistantMessageEvent;
			if (!ev) return;
			if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") {
				return;
			}
			const { started, sample } = tracker.recordDelta(ev.delta.length, now(), throttleMs);
			if (started) {
				const ttftNote =
					tracker.currentTtftSec !== null ? ` ttft=${tracker.currentTtftSec.toFixed(2)}s` : "";
				dbg(`stream start (model=${ctx.model?.id ?? "?"}${ttftNote})`);
			}
			if (sample && ctx.hasUI) {
				ctx.ui.setStatus(KEY, ctx.ui.theme.fg("accent", formatStreamingStatus(sample)));
			}
		});

		pi.on("message_end", async (event, ctx) => {
			if (!enabled || (!ctx.hasUI && !debug)) return;
			if (event.message.role !== "assistant") return;
			const m = event.message as AssistantMessage;
			const modelId = m.model || ctx.model?.id || "?";
			const result = tracker.finalizeMessage({
				nowMs: now(),
				modelId,
				inputTokens: m.usage?.input ?? 0,
				outputTokens: m.usage?.output ?? 0,
				cost: m.usage?.cost?.total ?? 0,
			});
			if (!result) return;

			dbg(
				`final out=${m.usage?.output ?? 0} elapsed=${result.decodeSec.toFixed(2)}s ttft=${result.ttftSec?.toFixed(2) ?? "-"}s tps=${result.tokPerSec.toFixed(1)} avg=${result.sessionAvgTokPerSec.toFixed(1)} msgs=${result.msgCount} cost=${result.totalCost.toFixed(4)}`,
			);
			if (ctx.hasUI) {
				ctx.ui.setStatus(KEY, ctx.ui.theme.fg("dim", formatFinalizedStatus(result)));
			}
		});

		pi.on("turn_end", async (_event, ctx) => {
			if (!enabled || !ctx.hasUI) return;
			if (tracker.msgCount === 0) return;
			ctx.ui.setStatus(KEY, ctx.ui.theme.fg("dim", formatTurnEndStatus(tracker)));
		});

		pi.on("session_shutdown", async (event, ctx) => {
			// Authoritative token/cost totals come from session history (covers turns before reload).
			// Speed metrics (avgTokPerSec, avgTtftSec) stay strictly on the tracked decode window
			// so reloading mid-session never inflates tok/s.
			const model = ctx.model?.id ?? "?";
			let inTok = tracker.totalIn;
			let outTok = tracker.totalOut;
			let cost = tracker.totalCost;
			let msgs = tracker.msgCount;
			const histPerModel = new Map<
				string,
				{ msgs: number; inputTokens: number; outputTokens: number; cost: number }
			>();

			try {
				inTok = 0;
				outTok = 0;
				cost = 0;
				msgs = 0;
				for (const e of ctx.sessionManager.getBranch()) {
					if (e.type !== "message" || e.message.role !== "assistant") continue;
					const m = e.message as AssistantMessage;
					if (!m.usage) continue;
					inTok += m.usage.input ?? 0;
					outTok += m.usage.output ?? 0;
					cost += m.usage.cost?.total ?? 0;
					msgs += 1;
					const mid = m.model || "?";
					const pm = histPerModel.get(mid) ?? {
						msgs: 0,
						inputTokens: 0,
						outputTokens: 0,
						cost: 0,
					};
					pm.msgs += 1;
					pm.inputTokens += m.usage.input ?? 0;
					pm.outputTokens += m.usage.output ?? 0;
					pm.cost += m.usage.cost?.total ?? 0;
					histPerModel.set(mid, pm);
				}
			} catch {
				inTok = tracker.totalIn;
				outTok = tracker.totalOut;
				cost = tracker.totalCost;
				msgs = tracker.msgCount;
			}

			const trackedAvg = tracker.avgTokPerSec();
			const trackedTtft = tracker.avgTtftSec();
			const rates = ctx.model?.cost;
			const perModelOut: NonNullable<SessionStatsRecord["perModel"]> = {};

			for (const [id, hp] of histPerModel.entries()) {
				const rt = tracker.perModel.get(id);
				perModelOut[id] = {
					...hp,
					cost: Number(hp.cost.toFixed(6)),
					avgTokPerSec: rt && rt.sec > 0 ? Number((rt.tokens / rt.sec).toFixed(2)) : null,
					avgTtftSec:
						rt && rt.ttftCount > 0 ? Number((rt.ttftSecSum / rt.ttftCount).toFixed(2)) : null,
					decodeSeconds: rt && rt.sec > 0 ? Number(rt.sec.toFixed(2)) : null,
				};
			}

			const record: SessionStatsRecord = {
				ts: new Date(now()).toISOString(),
				reason: event.reason,
				cwd: ctx.cwd,
				model,
				messages: msgs,
				inputTokens: inTok,
				outputTokens: outTok,
				trackedOutputTokens: tracker.totalOut !== outTok ? tracker.totalOut : undefined,
				cost: Number(cost.toFixed(6)),
				avgTokPerSec: trackedAvg > 0 ? Number(trackedAvg.toFixed(2)) : null,
				avgTtftSec: trackedTtft !== null ? Number(trackedTtft.toFixed(2)) : null,
				decodeSeconds: tracker.totalSec > 0 ? Number(tracker.totalSec.toFixed(2)) : null,
				rateInPerM: rates?.input ?? null,
				rateOutPerM: rates?.output ?? null,
				perModel: Object.keys(perModelOut).length > 0 ? perModelOut : undefined,
			};

			try {
				mkdirSync(dirname(statsPath), { recursive: true });
				appendFileSync(statsPath, `${JSON.stringify(record)}\n`);
			} catch {
				/* ignore stats write errors */
			}
			dbg(`session end (${event.reason}): ${JSON.stringify(record)}`);
		});
	};
}

export default createTokSpeedExtension();
