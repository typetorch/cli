/**
 * The checkbox list `typetorch serve pair` shows to pick the projects a device may use. The logic (pickerInit,
 * pickerKey, pickerRender) is pure, for tests; pickInteractively drives it on a terminal (raw mode, arrow keys).
 * Row 0 is "All projects" (also ones added later); the rest are the known projects.
 */
import { emitKeypressEvents } from "node:readline";

export interface PickerItem {
	label: string;
	detail?: string;
}

export interface PickerState {
	items: PickerItem[];
	/** 0 = "All projects", 1.. = items. */
	cursor: number;
	all: boolean;
	checked: boolean[];
	error?: string;
}

export type PickerKey = "up" | "down" | "toggle" | "all" | "enter" | "cancel";
export type PickerResult = "all" | number[] | "cancel";

export function pickerInit(items: PickerItem[], preselect: number[] = []): PickerState {
	return { items, cursor: preselect.length ? preselect[0] + 1 : 0, all: false, checked: items.map((_, i) => preselect.includes(i)) };
}

export function pickerKey(state: PickerState, key: PickerKey): { state: PickerState; done?: PickerResult } {
	const rows = state.items.length + 1;
	const next = { ...state, checked: [...state.checked], error: undefined };
	switch (key) {
		case "up":
			next.cursor = (state.cursor - 1 + rows) % rows;
			return { state: next };
		case "down":
			next.cursor = (state.cursor + 1) % rows;
			return { state: next };
		case "all":
			next.all = !state.all;
			return { state: next };
		case "toggle":
			if (state.cursor === 0) next.all = !state.all;
			else next.checked[state.cursor - 1] = !state.checked[state.cursor - 1];
			return { state: next };
		case "cancel":
			return { state: next, done: "cancel" };
		case "enter": {
			if (state.all) return { state: next, done: "all" };
			const picked = state.checked.flatMap((on, i) => (on ? [i] : []));
			if (picked.length === 0) return { state: { ...next, error: "pick at least one project (space), or All" } };
			return { state: next, done: picked };
		}
	}
}

export function pickerRender(state: PickerState): string[] {
	const lines = ["Which projects may this device use? (up/down, space toggles, a = all, enter = done, esc = cancel)"];
	const row = (index: number, on: boolean, label: string, detail?: string) =>
		`${state.cursor === index ? ">" : " "} [${on ? "x" : " "}] ${label}${detail ? `  ${detail}` : ""}`;
	lines.push(row(0, state.all, "All projects", "(also ones added later)"));
	state.items.forEach((item, i) => lines.push(row(i + 1, state.all || state.checked[i], item.label, item.detail)));
	if (state.error) lines.push(`  ${state.error}`);
	return lines;
}

/** Maps a terminal keypress to a picker key. */
export function keyOf(name: string | undefined, sequence: string | undefined, ctrl = false): PickerKey | undefined {
	if (ctrl && name === "c") return "cancel";
	if (name === "up" || name === "k") return "up";
	if (name === "down" || name === "j") return "down";
	if (name === "space" || sequence === " " || name === "x") return "toggle";
	if (name === "a") return "all";
	if (name === "return" || name === "enter") return "enter";
	if (name === "escape" || name === "q") return "cancel";
	return undefined;
}

/** Shows the list on the terminal (stderr) and resolves with the pick. Needs a TTY on stdin. */
export function pickInteractively(items: PickerItem[], preselect: number[] = [], io: { input: NodeJS.ReadStream; output: NodeJS.WriteStream } = { input: process.stdin, output: process.stderr }): Promise<PickerResult> {
	const { input, output } = io;
	let state = pickerInit(items, preselect);
	let drawn = 0;
	const draw = () => {
		if (drawn) output.write(`\x1b[${drawn}A\x1b[0J`);
		const lines = pickerRender(state);
		output.write(`${lines.join("\n")}\n`);
		drawn = lines.length;
	};
	return new Promise((done) => {
		emitKeypressEvents(input);
		const wasRaw = input.isRaw;
		input.setRawMode?.(true);
		input.resume();
		const finish = (result: PickerResult) => {
			input.off("keypress", onKey);
			input.setRawMode?.(wasRaw ?? false);
			input.pause();
			done(result);
		};
		const onKey = (sequence: string | undefined, key: { name?: string; ctrl?: boolean } | undefined) => {
			const mapped = keyOf(key?.name, sequence, key?.ctrl);
			if (!mapped) return;
			const step = pickerKey(state, mapped);
			state = step.state;
			draw();
			if (step.done) finish(step.done);
		};
		input.on("keypress", onKey);
		draw();
	});
}
