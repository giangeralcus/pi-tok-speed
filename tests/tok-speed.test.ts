import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTokSpeedExtension } from "../extensions/tok-speed.ts";
import {
	SessionTracker,
	formatDuration,
	formatMoney,
	formatStatsLeaderboard,
	formatTokens,
	shortModelName,
	summarizeStatsLog,
} from "../lib/metrics.ts";

function createFakePi() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<void> | void>>();
	const commands = new Map<string, (args: any, ctx: any) => Promise<void> | void>();

	const pi = {
		on(event: string, fn: (event: any, ctx: any) => Promise<void> | void) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand(name: string, spec: { handler: (args: any, ctx: any) => Promise<void> | void }) {
			commands.set(name, spec.handler);
		},
	};

	const emit = async (event: string, payload: any, ctx: any) => {
		for (const fn of handlers.get(event) ?? []) {
			await fn(payload, ctx);
		}
	};

	const runCommand = async (name: string, args: string, ctx: any) => {
		const fn = commands.get(name);
		assert.ok(fn, `command /${name} should be registered`);
		await fn(args, ctx);
	};

	return { pi, emit, runCommand };
}

function createFakeCtx(overrides: Record<string, any> = {}) {
	const statuses: Array<{ key: string; value: string | undefined }> = [];
	const notifications: Array<{ text: string; level: string }> = [];

	const ctx = {
		hasUI: true,
		cwd: "/workspace/demo",
		model: { id: "anthropic/claude-sonnet-4", cost: { input: 3, output: 15, cacheRead: 0.3 } },
		ui: {
			theme: { fg: (_style: string, text: string) => text },
			setStatus: (key: string, value: string | undefined) => statuses.push({ key, value }),
			notify: (text: string, level: string) => notifications.push({ text, level }),
		},
		sessionManager: {
			getBranch: () => [],
		},
		...overrides,
	};

	return { ctx, statuses, notifications };
}

test("format helpers handle edge cases", () => {
	assert.equal(formatTokens(256), "256");
	assert.equal(formatTokens(1250), "1.3k");
	assert.equal(formatMoney(0), "$0.00");
	assert.equal(formatMoney(0.0042), "$0.0042");
	assert.equal(formatMoney(1.234), "$1.23");
	assert.equal(formatDuration(1.24), "1.2s");
	assert.equal(formatDuration(12.6), "13s");
	assert.equal(shortModelName("openrouter/glm-5.3-flash"), "glm-5.3");
	assert.equal(shortModelName("gpt-5"), "gpt-5");
});

test("tracks TTFT, live streaming estimate, exact tok/s, and turn-end summary", async () => {
	let clock = 1_000_000;
	const tempDir = mkdtempSync(join(tmpdir(), "tokspeed-test-"));
	const statsPath = join(tempDir, "nested", "tok-speed-stats.jsonl");

	try {
		const { pi, emit } = createFakePi();
		const register = createTokSpeedExtension({
			now: () => clock,
			statsPath,
			throttleMs: 250,
		});
		register(pi as any);

		const { ctx, statuses } = createFakeCtx();

		await emit("session_start", {}, ctx);
		await emit("turn_start", {}, ctx);
		clock += 300;
		await emit("before_provider_request", {}, ctx);

		// First delta arrives 1.2s after provider request
		clock += 1200;
		await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "a".repeat(80) } }, ctx);

		// Second delta 500ms later triggers status paint (elapsed 0.5s, 200 chars -> 50 est tok -> ~100 tok/s)
		clock += 500;
		await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "b".repeat(120) } }, ctx);
		assert.match(statuses.at(-1)?.value ?? "", /~100 tok\/s/);
		assert.match(statuses.at(-1)?.value ?? "", /ttft 1\.2s/);

		// Finalize after 2.0s total decode with 120 exact output tokens -> 60 tok/s
		clock += 1500;
		await emit(
			"message_end",
			{
				message: {
					role: "assistant",
					model: "openrouter/glm-5.3-flash",
					usage: { input: 500, output: 120, cost: { total: 0.0025 } },
				},
			},
			ctx,
		);
		assert.equal(statuses.at(-1)?.value, "⚡ 60 tok/s · avg 60 · ttft 1.2s · $0.0025 · ↓120 tok");

		await emit("turn_end", {}, ctx);
		assert.equal(statuses.at(-1)?.value, "⚡ avg 60 tok/s · ttft 1.2s · $0.0025 · 1 msg");
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("model_select notification uses English and reports per-model session stats", async () => {
	let clock = 2_000_000;
	const { pi, emit } = createFakePi();
	createTokSpeedExtension({ now: () => clock })(pi as any);

	const { ctx, notifications } = createFakeCtx();
	await emit("turn_start", {}, ctx);
	clock += 500;
	await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "hi" } }, ctx);
	clock += 1000;
	await emit(
		"message_end",
		{
			message: {
				role: "assistant",
				model: "deepseek/deepseek-v4-flash",
				usage: { input: 100, output: 80, cost: { total: 0.01 } },
			},
		},
		ctx,
	);

	await emit(
		"model_select",
		{ model: { id: "deepseek/deepseek-v4-flash", cost: { input: 0.5, output: 1.5, cacheRead: 0.1 } } },
		ctx,
	);

	const toast = notifications.at(-1)?.text ?? "";
	assert.match(toast, /this session: 1 msg · avg 80 tok\/s · \$0\.01/);
	assert.doesNotMatch(toast, /sesi ini/i);
});

test("session_shutdown keeps avgTokPerSec accurate across mid-session reloads and creates missing dirs", async () => {
	let clock = 3_000_000;
	const tempDir = mkdtempSync(join(tmpdir(), "tokspeed-reload-"));
	const statsPath = join(tempDir, "deep", "dir", "tok-speed-stats.jsonl");

	try {
		const { pi, emit } = createFakePi();
		createTokSpeedExtension({ now: () => clock, statsPath })(pi as any);

		// Simulate 1 turn before reload (1000 out tokens, untracked decode time) + 1 turn after reload (100 out tokens in 2s = 50 tok/s)
		const { ctx } = createFakeCtx({
			sessionManager: {
				getBranch: () => [
					{
						type: "message",
						message: {
							role: "assistant",
							model: "glm-5.3-flash",
							usage: { input: 400, output: 1000, cost: { total: 0.05 } },
						},
					},
					{
						type: "message",
						message: {
							role: "assistant",
							model: "glm-5.3-flash",
							usage: { input: 100, output: 100, cost: { total: 0.005 } },
						},
					},
				],
			},
		});

		await emit("turn_start", {}, ctx);
		clock += 1000;
		await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "ok" } }, ctx);
		clock += 2000;
		await emit(
			"message_end",
			{
				message: {
					role: "assistant",
					model: "glm-5.3-flash",
					usage: { input: 100, output: 100, cost: { total: 0.005 } },
				},
			},
			ctx,
		);

		await emit("session_shutdown", { reason: "exit" }, ctx);

		const saved = JSON.parse(readFileSync(statsPath, "utf-8").trim());
		assert.equal(saved.outputTokens, 1100);
		assert.equal(saved.trackedOutputTokens, 100);
		// Must be 50 tok/s (100/2s), NOT 550 tok/s (1100/2s)
		assert.equal(saved.avgTokPerSec, 50);
		assert.equal(saved.avgTtftSec, 1);
		assert.equal(saved.cost, 0.055);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("/tokspeed subcommands (on, off, reset, stats) and corrupt JSONL resilience", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "tokspeed-cmd-"));
	const statsPath = join(tempDir, "tok-speed-stats.jsonl");

	try {
		const { pi, emit, runCommand } = createFakePi();
		let clock = 4_000_000;
		createTokSpeedExtension({ now: () => clock, statsPath })(pi as any);
		const { ctx, statuses, notifications } = createFakeCtx();

		// Empty stats before any file exists
		await runCommand("tokspeed", "stats", ctx);
		assert.match(notifications.at(-1)?.text ?? "", /no sessions recorded yet/);

		// Toggle off & on explicitly
		await runCommand("tokspeed", "off", ctx);
		assert.equal(statuses.at(-1)?.value, undefined);
		await runCommand("tokspeed", "on", ctx);
		assert.equal(statuses.at(-1)?.value, "⚡ tok-speed on");

		// Record one message then reset
		await emit("turn_start", {}, ctx);
		clock += 500;
		await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "hello" } }, ctx);
		clock += 1000;
		await emit(
			"message_end",
			{
				message: {
					role: "assistant",
					model: "glm-5.3-flash",
					usage: { input: 50, output: 50, cost: { total: 0.001 } },
				},
			},
			ctx,
		);
		await runCommand("tokspeed", "reset", ctx);
		assert.match(notifications.at(-1)?.text ?? "", /reset/);

		// Summarize multi-session log with a malformed line mixed in
		const log = [
			"NOT_VALID_JSON",
			JSON.stringify({
				model: "glm-5.3-flash",
				messages: 4,
				outputTokens: 400,
				cost: 0.02,
				avgTokPerSec: 50,
				avgTtftSec: 1.5,
				decodeSeconds: 8,
			}),
			JSON.stringify({
				model: "deepseek-v4-flash",
				messages: 2,
				outputTokens: 280,
				cost: 0.01,
				avgTokPerSec: 70,
				avgTtftSec: 2.0,
				decodeSeconds: 4,
			}),
		].join("\n");

		const summary = summarizeStatsLog(log);
		assert.equal(summary.totalSessions, 2);
		assert.equal(summary.totalMessages, 6);
		assert.equal(summary.rows[0].model, "deepseek-v4-flash");
		assert.equal(summary.rows[0].avgTokPerSec, 70);

		const text = formatStatsLeaderboard(summary);
		assert.match(text, /2 sessions · 6 msg · \$0\.03/);
		assert.match(text, /deepseek-v4: 70 tok\/s/);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("SessionTracker ignores empty or zero-duration messages", () => {
	const t = new SessionTracker();
	assert.equal(
		t.finalizeMessage({ nowMs: 1000, modelId: "m", inputTokens: 10, outputTokens: 0, cost: 0 }),
		null,
	);
	t.recordDelta(10, 1000, 250);
	assert.equal(
		t.finalizeMessage({ nowMs: 1000, modelId: "m", inputTokens: 10, outputTokens: 20, cost: 0 }),
		null,
	);
});
