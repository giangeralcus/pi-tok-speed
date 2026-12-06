export interface ModelRuntimeStats {
	msgs: number;
	inTok: number;
	tokens: number;
	cost: number;
	sec: number;
	ttftCount: number;
	ttftSecSum: number;
}

export interface StreamSample {
	estimatedTokPerSec: number;
	estimatedOutputTokens: number;
	sessionAvgTokPerSec: number;
	totalCost: number;
	ttftSec: number | null;
}

export interface FinalizedMessageStats {
	modelId: string;
	tokPerSec: number;
	decodeSec: number;
	ttftSec: number | null;
	sessionAvgTokPerSec: number;
	totalOut: number;
	totalCost: number;
	msgCount: number;
}

export interface SessionStatsRecord {
	ts: string;
	reason?: string;
	cwd?: string;
	model: string;
	messages: number;
	inputTokens: number;
	outputTokens: number;
	trackedOutputTokens?: number;
	cost: number;
	avgTokPerSec: number | null;
	avgTtftSec?: number | null;
	decodeSeconds: number | null;
	rateInPerM: number | null;
	rateOutPerM: number | null;
	perModel?: Record<
		string,
		{
			msgs: number;
			inputTokens: number;
			outputTokens: number;
			cost: number;
			avgTokPerSec: number | null;
			avgTtftSec?: number | null;
			decodeSeconds: number | null;
		}
	>;
}

export interface ModelLeaderboardRow {
	model: string;
	sessions: number;
	messages: number;
	outputTokens: number;
	cost: number;
	avgTokPerSec: number | null;
	avgTtftSec: number | null;
}

export interface StatsSummary {
	totalSessions: number;
	totalMessages: number;
	totalCost: number;
	rows: ModelLeaderboardRow[];
}

export const formatTokens = (n: number): string =>
	n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n)}`;

export const formatMoney = (n: number): string =>
	`$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;

export const formatDuration = (sec: number): string =>
	sec >= 10 ? `${sec.toFixed(0)}s` : `${sec.toFixed(1)}s`;

export const shortModelName = (id: string): string => {
	const tail = id.split("/").pop() ?? id;
	const parts = tail.split("-").filter(Boolean);
	return parts.length >= 2 ? parts.slice(0, 2).join("-") : tail || "?";
};

export class SessionTracker {
	reqStart = 0;
	t0 = 0;
	currentTtftSec: number | null = null;
	chars = 0;
	lastPaint = 0;

	totalIn = 0;
	totalOut = 0;
	totalCost = 0;
	totalSec = 0;
	totalTtftSec = 0;
	ttftCount = 0;
	msgCount = 0;

	readonly perModel = new Map<string, ModelRuntimeStats>();

	reset(): void {
		this.reqStart = 0;
		this.t0 = 0;
		this.currentTtftSec = null;
		this.chars = 0;
		this.lastPaint = 0;
		this.totalIn = 0;
		this.totalOut = 0;
		this.totalCost = 0;
		this.totalSec = 0;
		this.totalTtftSec = 0;
		this.ttftCount = 0;
		this.msgCount = 0;
		this.perModel.clear();
	}

	markRequestStart(nowMs: number, overwrite = true): void {
		if (overwrite || this.reqStart === 0) {
			this.reqStart = nowMs;
		}
	}

	avgTokPerSec(): number {
		return this.totalSec > 0 ? this.totalOut / this.totalSec : 0;
	}

	avgTtftSec(): number | null {
		return this.ttftCount > 0 ? this.totalTtftSec / this.ttftCount : null;
	}

	recordDelta(deltaChars: number, nowMs: number, throttleMs: number): { started: boolean; sample: StreamSample | null } {
		let started = false;
		if (this.t0 === 0) {
			this.t0 = nowMs;
			started = true;
			if (this.reqStart > 0 && nowMs >= this.reqStart) {
				this.currentTtftSec = (nowMs - this.reqStart) / 1000;
			} else {
				this.currentTtftSec = null;
			}
		}

		this.chars += deltaChars;
		if (nowMs - this.lastPaint < throttleMs) {
			return { started, sample: null };
		}

		this.lastPaint = nowMs;
		const elapsed = (nowMs - this.t0) / 1000;
		const estimatedOutputTokens = this.chars / 4;
		const estimatedTokPerSec = elapsed > 0 ? estimatedOutputTokens / elapsed : 0;

		return {
			started,
			sample: {
				estimatedTokPerSec,
				estimatedOutputTokens,
				sessionAvgTokPerSec: this.avgTokPerSec(),
				totalCost: this.totalCost,
				ttftSec: this.currentTtftSec,
			},
		};
	}

	finalizeMessage(input: {
		nowMs: number;
		modelId: string;
		inputTokens: number;
		outputTokens: number;
		cost: number;
	}): FinalizedMessageStats | null {
		const start = this.t0;
		const ttftSec = this.currentTtftSec;

		this.t0 = 0;
		this.reqStart = 0;
		this.currentTtftSec = null;
		this.chars = 0;
		this.lastPaint = 0;

		if (!start || input.outputTokens <= 0) return null;

		const decodeSec = (input.nowMs - start) / 1000;
		if (decodeSec <= 0) return null;

		const tokPerSec = input.outputTokens / decodeSec;

		this.totalIn += input.inputTokens;
		this.totalOut += input.outputTokens;
		this.totalCost += input.cost;
		this.totalSec += decodeSec;
		this.msgCount += 1;

		if (ttftSec !== null) {
			this.totalTtftSec += ttftSec;
			this.ttftCount += 1;
		}

		const pm = this.perModel.get(input.modelId) ?? {
			msgs: 0,
			inTok: 0,
			tokens: 0,
			cost: 0,
			sec: 0,
			ttftCount: 0,
			ttftSecSum: 0,
		};
		pm.msgs += 1;
		pm.inTok += input.inputTokens;
		pm.tokens += input.outputTokens;
		pm.cost += input.cost;
		pm.sec += decodeSec;
		if (ttftSec !== null) {
			pm.ttftCount += 1;
			pm.ttftSecSum += ttftSec;
		}
		this.perModel.set(input.modelId, pm);

		return {
			modelId: input.modelId,
			tokPerSec,
			decodeSec,
			ttftSec,
			sessionAvgTokPerSec: this.avgTokPerSec(),
			totalOut: this.totalOut,
			totalCost: this.totalCost,
			msgCount: this.msgCount,
		};
	}
}

export function formatStreamingStatus(sample: StreamSample): string {
	const avgPart = sample.sessionAvgTokPerSec > 0 ? ` · avg ${sample.sessionAvgTokPerSec.toFixed(0)}` : "";
	const ttftPart = sample.ttftSec !== null ? ` · ttft ${formatDuration(sample.ttftSec)}` : "";
	return `⚡ ~${sample.estimatedTokPerSec.toFixed(0)} tok/s${avgPart}${ttftPart} · ${formatMoney(sample.totalCost)} · ↓~${formatTokens(sample.estimatedOutputTokens)} tok`;
}

export function formatFinalizedStatus(stats: FinalizedMessageStats): string {
	const ttftPart = stats.ttftSec !== null ? ` · ttft ${formatDuration(stats.ttftSec)}` : "";
	return `⚡ ${stats.tokPerSec.toFixed(0)} tok/s · avg ${stats.sessionAvgTokPerSec.toFixed(0)}${ttftPart} · ${formatMoney(stats.totalCost)} · ↓${formatTokens(stats.totalOut)} tok`;
}

export function formatTurnEndStatus(tracker: SessionTracker): string {
	const avg = tracker.avgTokPerSec();
	const avgTtft = tracker.avgTtftSec();
	let breakdown = "";
	if (tracker.perModel.size > 1) {
		const parts = [...tracker.perModel.entries()].map(
			([id, s]) => `${shortModelName(id)} ${s.sec > 0 ? (s.tokens / s.sec).toFixed(0) : "?"}`,
		);
		breakdown = ` (${parts.slice(0, 3).join(" · ")}${parts.length > 3 ? " …" : ""})`;
	}
	const ttftPart = avgTtft !== null ? ` · ttft ${formatDuration(avgTtft)}` : "";
	return `⚡ avg ${avg.toFixed(0)} tok/s${breakdown}${ttftPart} · ${formatMoney(tracker.totalCost)} · ${tracker.msgCount} msg`;
}

export function summarizeStatsLog(jsonlContent: string): StatsSummary {
	const lines = jsonlContent
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);

	let totalSessions = 0;
	let totalMessages = 0;
	let totalCost = 0;

	const agg = new Map<
		string,
		{
			sessions: number;
			messages: number;
			outputTokens: number;
			cost: number;
			weightedTok: number;
			decodeSec: number;
			ttftWeighted: number;
			ttftMsgs: number;
		}
	>();

	for (const line of lines) {
		let rec: Partial<SessionStatsRecord>;
		try {
			rec = JSON.parse(line) as Partial<SessionStatsRecord>;
		} catch {
			continue;
		}

		if (typeof rec.cost !== "number" && typeof rec.messages !== "number") continue;

		totalSessions += 1;
		totalMessages += rec.messages ?? 0;
		totalCost += rec.cost ?? 0;

		const entries: Array<[string, { msgs: number; outputTokens: number; cost: number; avgTokPerSec?: number | null; avgTtftSec?: number | null; decodeSeconds?: number | null }]> =
			rec.perModel && Object.keys(rec.perModel).length > 0
				? Object.entries(rec.perModel)
				: [
						[
							rec.model || "unknown",
							{
								msgs: rec.messages ?? 0,
								outputTokens: rec.outputTokens ?? 0,
								cost: rec.cost ?? 0,
								avgTokPerSec: rec.avgTokPerSec ?? null,
								avgTtftSec: rec.avgTtftSec ?? null,
								decodeSeconds: rec.decodeSeconds ?? null,
							},
						],
					];

		for (const [modelId, m] of entries) {
			const row = agg.get(modelId) ?? {
				sessions: 0,
				messages: 0,
				outputTokens: 0,
				cost: 0,
				weightedTok: 0,
				decodeSec: 0,
				ttftWeighted: 0,
				ttftMsgs: 0,
			};
			row.sessions += 1;
			row.messages += m.msgs ?? 0;
			row.outputTokens += m.outputTokens ?? 0;
			row.cost += m.cost ?? 0;

			if (typeof m.decodeSeconds === "number" && m.decodeSeconds > 0 && typeof m.avgTokPerSec === "number" && m.avgTokPerSec > 0) {
				row.weightedTok += m.avgTokPerSec * m.decodeSeconds;
				row.decodeSec += m.decodeSeconds;
			}
			if (typeof m.avgTtftSec === "number" && m.avgTtftSec >= 0 && (m.msgs ?? 0) > 0) {
				row.ttftWeighted += m.avgTtftSec * (m.msgs ?? 0);
				row.ttftMsgs += m.msgs ?? 0;
			}
			agg.set(modelId, row);
		}
	}

	const rows: ModelLeaderboardRow[] = [...agg.entries()]
		.map(([model, r]) => ({
			model,
			sessions: r.sessions,
			messages: r.messages,
			outputTokens: r.outputTokens,
			cost: Number(r.cost.toFixed(6)),
			avgTokPerSec: r.decodeSec > 0 ? Number((r.weightedTok / r.decodeSec).toFixed(1)) : null,
			avgTtftSec: r.ttftMsgs > 0 ? Number((r.ttftWeighted / r.ttftMsgs).toFixed(2)) : null,
		}))
		.sort((a, b) => (b.avgTokPerSec ?? -1) - (a.avgTokPerSec ?? -1) || b.messages - a.messages);

	return {
		totalSessions,
		totalMessages,
		totalCost: Number(totalCost.toFixed(6)),
		rows,
	};
}

export function formatStatsLeaderboard(summary: StatsSummary, maxRows = 5): string {
	if (summary.totalSessions === 0) {
		return "tok-speed stats: no sessions recorded yet";
	}
	const header = `tok-speed stats (${summary.totalSessions} sessions · ${summary.totalMessages} msg · ${formatMoney(summary.totalCost)}):`;
	const lines = summary.rows.slice(0, maxRows).map((r) => {
		const speed = r.avgTokPerSec !== null ? `${r.avgTokPerSec.toFixed(0)} tok/s` : "? tok/s";
		const ttft = r.avgTtftSec !== null ? ` · ttft ${formatDuration(r.avgTtftSec)}` : "";
		return `• ${shortModelName(r.model)}: ${speed}${ttft} · ${formatMoney(r.cost)} · ${r.messages} msg`;
	});
	return [header, ...lines].join("\n");
}
