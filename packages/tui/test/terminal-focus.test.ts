import assert from "node:assert";
import { describe, it } from "node:test";
import {
	type Component,
	TERMINAL_FOCUS_IN,
	TERMINAL_FOCUS_OUT,
	type TerminalFocusState,
	type TUI,
} from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class InputRecorder implements Component {
	readonly inputs: string[] = [];

	render(): string[] {
		return [""];
	}

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	invalidate(): void {}
}

interface Harness {
	terminal: VirtualTerminal;
	tui: TUI;
	recorder: InputRecorder;
	states: TerminalFocusState[];
}

function createHarness(): Harness {
	const terminal = new VirtualTerminal(60, 20);
	const tui: TUI = new TuiMainScreen(terminal);
	const recorder = new InputRecorder();
	const states: TerminalFocusState[] = [];
	tui.onTerminalFocusChange((state) => states.push(state));
	tui.setFocus(recorder);
	tui.start();
	return { terminal, tui, recorder, states };
}

describe("terminal focus reports", () => {
	it("starts unknown: a focused terminal sends nothing until focus changes", () => {
		const { tui } = createHarness();
		assert.strictEqual(tui.getTerminalFocusState(), "unknown");
		tui.stop();
	});

	it("maps CSI I and CSI O to focused and unfocused", () => {
		const { terminal, tui, states } = createHarness();

		terminal.sendInput(TERMINAL_FOCUS_IN);
		assert.strictEqual(tui.getTerminalFocusState(), "focused");

		terminal.sendInput(TERMINAL_FOCUS_OUT);
		assert.strictEqual(tui.getTerminalFocusState(), "unfocused");

		assert.deepStrictEqual(states, ["focused", "unfocused"]);
		tui.stop();
	});

	it("does not repeat a report the state already has", () => {
		const { terminal, tui, states } = createHarness();

		terminal.sendInput(TERMINAL_FOCUS_IN);
		terminal.sendInput(TERMINAL_FOCUS_IN);

		assert.deepStrictEqual(states, ["focused"]);
		tui.stop();
	});

	it("never hands a focus report to the focused component", () => {
		const { terminal, tui, recorder } = createHarness();

		terminal.sendInput(TERMINAL_FOCUS_OUT);
		terminal.sendInput("a");
		terminal.sendInput(TERMINAL_FOCUS_IN);

		assert.deepStrictEqual(recorder.inputs, ["a"]);
		tui.stop();
	});

	it("stops listening after unsubscribe", () => {
		const terminal = new VirtualTerminal(60, 20);
		const tui: TUI = new TuiMainScreen(terminal);
		const states: TerminalFocusState[] = [];
		const unsubscribe = tui.onTerminalFocusChange((state) => states.push(state));
		tui.start();

		terminal.sendInput(TERMINAL_FOCUS_IN);
		unsubscribe();
		terminal.sendInput(TERMINAL_FOCUS_OUT);

		assert.deepStrictEqual(states, ["focused"]);
		assert.strictEqual(tui.getTerminalFocusState(), "unfocused");
		tui.stop();
	});
});
