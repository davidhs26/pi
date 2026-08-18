/**
 * Verify Gate Extension
 *
 * Runs the repository's verification commands (tests, typecheck, lint) after
 * each agent turn and feeds failures back to the agent so it fixes them before
 * the turn settles for good. Demonstrates the agent_settled event,
 * sendUserMessage for extension-triggered follow-up turns, and resetting
 * per-turn state from the input event's source field.
 *
 * Opt-in per repository: create .pi-verify.json in the project root:
 *
 *   { "commands": ["npm test"], "maxIterations": 3, "timeoutMs": 300000 }
 *
 * Without that file the extension does nothing. In print mode (pi -p) the
 * session ends at the first settle, so the gate only reports the failure
 * instead of injecting a follow-up turn.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CONFIG_FILE = ".pi-verify.json";
const FEEDBACK_TAIL_BYTES = 6 * 1024;

interface VerifyConfig {
	commands: string[];
	maxIterations: number;
	timeoutMs: number;
}

interface CommandResult {
	command: string;
	exitCode: number;
	timedOut: boolean;
	output: string;
}

function loadConfig(cwd: string): VerifyConfig | null {
	let raw: string;
	try {
		raw = readFileSync(join(cwd, CONFIG_FILE), "utf8");
	} catch {
		return null;
	}
	const data = JSON.parse(raw) as Partial<VerifyConfig>;
	if (!Array.isArray(data.commands) || data.commands.length === 0) {
		throw new Error(`${CONFIG_FILE}: "commands" must be a non-empty array of strings`);
	}
	return {
		commands: data.commands,
		maxIterations: Number.isInteger(data.maxIterations) && data.maxIterations! > 0 ? data.maxIterations! : 3,
		timeoutMs: Number.isFinite(data.timeoutMs) && data.timeoutMs! > 0 ? data.timeoutMs! : 300_000,
	};
}

function trimTail(text: string): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= FEEDBACK_TAIL_BYTES) return text;
	let start = buf.length - FEEDBACK_TAIL_BYTES;
	// Do not split a multi-byte codepoint.
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	return `[…${start} bytes trimmed]\n${buf.subarray(start).toString("utf8")}`;
}

function runCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
	return new Promise((resolve) => {
		let output = "";
		let timedOut = false;
		let settled = false;
		const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
		const finish = (exitCode: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ command, exitCode, timedOut, output: trimTail(output) });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
		}, timeoutMs);
		child.stdout?.on("data", (d: Buffer) => {
			output = trimTail(output + d.toString("utf8"));
		});
		child.stderr?.on("data", (d: Buffer) => {
			output = trimTail(output + d.toString("utf8"));
		});
		child.on("error", () => finish(-1));
		child.on("exit", (code) => finish(code ?? -1));
	});
}

export default function (pi: ExtensionAPI) {
	let config: VerifyConfig | null | undefined; // undefined = not loaded yet
	let iterations = 0;
	let lastFailureKey: string | null = null;
	let busy = false;

	pi.on("input", (event) => {
		// A real user message starts a fresh gate budget; messages injected by
		// extensions (like this one) must not reset it.
		if (event.source !== "extension") {
			iterations = 0;
			lastFailureKey = null;
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (busy) return;
		if (config === undefined) {
			try {
				config = loadConfig(ctx.cwd);
			} catch (err) {
				console.error(`[verify-gate] invalid config, gate disabled: ${(err as Error).message}`);
				config = null;
			}
		}
		if (!config) return;

		busy = true;
		try {
			let failure: CommandResult | null = null;
			for (const command of config.commands) {
				const result = await runCommand(command, ctx.cwd, config.timeoutMs);
				if (result.exitCode !== 0) {
					failure = result;
					break;
				}
			}
			if (!failure) {
				iterations = 0;
				lastFailureKey = null;
				return;
			}

			if (ctx.mode === "print") {
				// One-shot session: there is no follow-up turn to inject into.
				console.error(`[verify-gate] GATE_FAILED (print mode): \`${failure.command}\` failed.\n${failure.output}`);
				return;
			}

			const failureKey = `${failure.command}\n${failure.output}`;
			const repeated = failureKey === lastFailureKey;
			lastFailureKey = failureKey;
			iterations++;
			if (repeated || iterations > config.maxIterations) {
				const reason = repeated ? "no progress between runs" : `${config.maxIterations} iterations exhausted`;
				const message = `[verify-gate] GATE_FAILED (${reason}). Last command: \`${failure.command}\`.`;
				console.error(message);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				return;
			}

			const reason = failure.timedOut ? "timed out" : `exited with code ${failure.exitCode}`;
			pi.sendUserMessage(
				`[verify-gate] Verification failed: \`${failure.command}\` ${reason}.\n` +
					`Output (last ${FEEDBACK_TAIL_BYTES} bytes):\n${failure.output}\n\n` +
					`Fix it. Iteration ${iterations}/${config.maxIterations}.`,
			);
		} finally {
			busy = false;
		}
	});
}
