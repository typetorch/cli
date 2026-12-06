/** `typetorch serve pair --projects`: the flag, project names, and the checkbox picker's logic (no terminal). */
import { describe, expect, test } from "bun:test";
import { parseArgs, UsageError } from "../src/args";
import { grantFromFlag } from "../src/commands/serve";
import { resolveProjects, type ProjectChoice } from "../src/serve/ops";
import { keyOf, pickerInit, pickerKey, pickerRender, type PickerKey } from "../src/serve/picker";

const alpha = { project: "alpha", universeId: 1, placeId: 2 };
const lobby = { project: "alpha", universeId: 1, placeId: 5 };
const beta = { project: "beta", universeId: 3, placeId: 4 };
const known: ProjectChoice[] = [
	{ ...alpha, running: true, root: "/g/alpha" },
	{ ...beta, running: false, lastSeen: "2026-12-01T00:00:00.000Z" },
];

describe("--projects", () => {
	test("takes a value, or none (alone or before another flag)", () => {
		expect(parseArgs(["pair", "--projects", "a,b"], { projects: "maybe" }).flags.projects).toBe("a,b");
		expect(parseArgs(["pair", "--projects"], { projects: "maybe" }).flags.projects).toBe(true);
		expect(parseArgs(["pair", "--projects", "--json"], { projects: "maybe" }).flags).toEqual({ projects: true, json: true });
		expect(parseArgs(["pair", "--projects="], { projects: "maybe" }).flags.projects).toBe(true);
		expect(parseArgs(["pair", "--projects=all"], { projects: "maybe" }).flags.projects).toBe("all");
	});

	test("names resolve against the known projects (every place of a name), or <universeId>/<placeId>", () => {
		expect(resolveProjects("all", known)).toBe("all");
		expect(resolveProjects(" Beta ", known)).toEqual([beta]);
		expect(resolveProjects("alpha", [...known, { ...lobby, running: false }])).toEqual([alpha, lobby]);
		expect(resolveProjects("3/4,alpha", known)).toEqual([beta, alpha]);
		expect(() => resolveProjects("gamma,beta", known)).toThrow("unknown project gamma: known alpha, beta, or all");
		expect(() => resolveProjects("x", [])).toThrow("none yet");
	});

	const never = async (): Promise<never> => {
		throw new Error("no picker expected");
	};

	test("without a terminal: a value, else this repo's project; --projects alone is an error naming the flag", async () => {
		expect(await grantFromFlag("beta", known, alpha, false, never)).toEqual([beta]);
		expect(await grantFromFlag(undefined, known, alpha, false, never)).toEqual([alpha]);
		await expect(grantFromFlag(true, known, alpha, false, never)).rejects.toThrow("--projects needs a value");
		await expect(grantFromFlag(undefined, known, undefined, false, never)).rejects.toThrow("--projects");
		expect(await grantFromFlag(undefined, [known[1]], undefined, false, never)).toEqual([beta]);
		// this repo's project counts even before its first serve
		expect(await grantFromFlag("alpha", [known[1]], alpha, false, never)).toEqual([alpha]);
		await expect(grantFromFlag("nope", known, alpha, false, never)).rejects.toBeInstanceOf(UsageError);
	});

	test("on a terminal: the picker when asked, or when several projects are known; this repo's preselected", async () => {
		const calls: { labels: string[]; preselect: number[] }[] = [];
		const pick = (answer: "all" | number[] | "cancel") => async (items: { label: string; detail?: string }[], preselect: number[]) => {
			calls.push({ labels: items.map((i) => `${i.label} ${i.detail}`), preselect });
			return answer;
		};
		expect(await grantFromFlag(undefined, known, beta, true, pick([0, 1]))).toEqual([alpha, beta]);
		expect(calls[0]).toEqual({ labels: ["alpha experience 1 place 2, running", "beta experience 3 place 4, last run 2026-12-01"], preselect: [1] });
		expect(await grantFromFlag(true, known, undefined, true, pick("all"))).toBe("all");
		await expect(grantFromFlag(true, known, undefined, true, pick("cancel"))).rejects.toThrow("cancelled");
		// one known project: no question
		expect(await grantFromFlag(undefined, [known[0]], alpha, true, never)).toEqual([alpha]);
		await expect(grantFromFlag(true, [], undefined, true, pick("all"))).rejects.toThrow("no known projects");
	});
});

describe("picker", () => {
	const items = [{ label: "alpha" }, { label: "beta", detail: "running" }, { label: "gamma" }];
	const run = (keys: PickerKey[], preselect: number[] = []) => {
		let state = pickerInit(items, preselect);
		for (const key of keys) {
			const step = pickerKey(state, key);
			state = step.state;
			if (step.done) return { state, done: step.done };
		}
		return { state, done: undefined };
	};

	test("space toggles the row under the cursor; enter returns the checked ones", () => {
		expect(run(["down", "toggle", "down", "down", "toggle", "enter"]).done).toEqual([0, 2]);
		expect(run(["enter"], [1]).done).toEqual([1]);
		// the cursor starts on the preselected row
		expect(run(["up", "toggle", "enter"], [1]).done).toEqual([0, 1]);
		expect(run(["toggle", "enter"], [1]).done).toBeUndefined();
	});

	test("All (row 0, or the a key) wins; enter with nothing checked asks again; esc cancels", () => {
		expect(run(["toggle", "enter"]).done).toBe("all");
		expect(run(["all", "enter"], [2]).done).toBe("all");
		const empty = run(["enter"]);
		expect(empty.done).toBeUndefined();
		expect(empty.state.error).toContain("pick at least one");
		expect(run(["down", "cancel"]).done).toBe("cancel");
		// the cursor wraps around
		expect(run(["up", "toggle", "enter"]).done).toEqual([2]);
	});

	test("renders a checkbox per row with the cursor", () => {
		const { state } = run(["down", "toggle", "down"]);
		expect(pickerRender(state).slice(1)).toEqual(["  [ ] All projects  (also ones added later)", "  [x] alpha", "> [ ] beta  running", "  [ ] gamma"]);
		expect(pickerRender(pickerKey(state, "all").state).slice(1).every((line) => line.includes("[x]"))).toBe(true);
	});

	test("terminal keys", () => {
		expect(keyOf("up", undefined)).toBe("up");
		expect(keyOf("j", "j")).toBe("down");
		expect(keyOf("space", " ")).toBe("toggle");
		expect(keyOf("return", "\r")).toBe("enter");
		expect(keyOf("c", "\x03", true)).toBe("cancel");
		expect(keyOf("escape", "\x1b")).toBe("cancel");
		expect(keyOf("z", "z")).toBeUndefined();
	});
});
