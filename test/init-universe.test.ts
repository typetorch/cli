/**
 * `typetorch init` without Studio: `new` at the experience prompt (or --new-experience) creates the universe through
 * Open Cloud, names it, reads its owner back, and writes typetorch.json with the new ids. Open Cloud is mocked
 * through fetch; the key is a fake; nothing touches the network.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, UsageError } from "../src/args";
import { initFlags, newExperienceOptions, runInit } from "../src/commands/init";
import { useSettings } from "../src/env";
import type { InitContext, InitDeps, InitOptionsForPhases } from "../src/init/common";
import { robloxPhase, wantsNewExperience } from "../src/init/roblox";
import { emptyState, INIT_STATE_FILE, PHASES, readState, writeState, type InitState } from "../src/init/state";
import { BASEPLATE_TEMPLATE, createUniverse, describePlan, InitDryRun, parseGroupAnswer, parseOwner } from "../src/init/universe";
import { OpenCloud } from "../src/opencloud";
import { scriptedTui, type ScriptedTui } from "../src/tui";

const FAKE_KEY = "test-key-that-is-long-enough-000";
const realFetch = globalThis.fetch;
const roots: string[] = [];

afterEach(() => {
	globalThis.fetch = realFetch;
	useSettings(undefined);
});
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "tt-init-universe-"));
	roots.push(dir);
	return dir;
}

interface Call {
	method: string;
	url: string;
	body?: string;
}

/** Open Cloud as the new-experience path sees it; `create` decides the create's answer. */
function openCloud(options: { create?: (call: Call) => Response; owner?: { user?: string; group?: string }; visibility?: string } = {}) {
	const calls: Call[] = [];
	const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const call = { method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? init.body : undefined };
		calls.push(call);
		if (url.includes("/assets/v1/operations/")) return new Response("", { status: 404 });
		if (url.includes("/universes/v1/universes/create")) return options.create ? options.create(call) : json(200, { universeId: 900, rootPlaceId: 901 });
		if (call.method === "PATCH" && url.includes("/cloud/v2/universes/900/places/901")) return json(200, { displayName: "x" });
		if (call.method === "GET" && url.endsWith("/cloud/v2/universes/900"))
			return json(200, { path: "universes/900", displayName: "TT Test", visibility: options.visibility ?? "PRIVATE", ...(options.owner ?? { user: "users/77" }) });
		return json(500, { error: `unexpected ${call.method} ${url}` });
	}) as typeof fetch;
	return calls;
}

function context(answers: string[], options?: InitOptionsForPhases, state: InitState = emptyState()): { ctx: InitContext; tui: ScriptedTui; saves: number[] } {
	const tui = scriptedTui(answers);
	const dir = temp();
	const saves: number[] = [];
	const deps = {
		tui,
		fetch: globalThis.fetch,
		env: { OPENCLOUD_API_KEY: FAKE_KEY },
		capture: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
	} as unknown as InitDeps;
	const ctx: InitContext = { deps, tui, dir, state, total: PHASES.length, index: (p) => PHASES.indexOf(p) + 1, save: () => saves.push(Date.now()), options };
	return { ctx, tui, saves };
}

describe("parsing", () => {
	test("`new` at the prompt, owners, group answers", () => {
		expect(wantsNewExperience(" new ")).toBe(true);
		expect(wantsNewExperience("Create")).toBe(true);
		expect(wantsNewExperience("42")).toBe(false);
		expect(parseOwner("users/5", undefined)).toEqual({ userId: 5 });
		expect(parseOwner(undefined, "groups/8")).toEqual({ groupId: 8 });
		expect(parseOwner("users/x", "")).toBeUndefined();
		expect(parseGroupAnswer("")).toEqual({});
		expect(parseGroupAnswer("me")).toEqual({});
		expect(parseGroupAnswer("8015542")).toEqual({ groupId: 8015542 });
		expect(parseGroupAnswer("https://www.roblox.com/communities/8015542/LEDO")).toEqual({ groupId: 8015542 });
		expect(parseGroupAnswer("someone")).toHaveProperty("error");
		expect(parseGroupAnswer("0")).toHaveProperty("error");
	});

	test("--new-experience options; its options alone are refused", () => {
		const parse = (argv: string[]) => newExperienceOptions(parseArgs(argv, initFlags));
		expect(parse([])).toBeUndefined();
		expect(parse(["--new-experience", "--group", "12", "--template", "6560363541", "--experience-name", "TT", "--dry-run"])).toEqual({
			newExperience: true,
			groupId: 12,
			templatePlaceId: 6560363541,
			name: "TT",
			dryRun: true,
		});
		expect(() => parse(["--dry-run"])).toThrow(UsageError);
		expect(() => parse(["--new-experience", "--group", "abc"])).toThrow(UsageError);
		expect(() => parse(["--new-experience", "--experience-name", "x".repeat(51)])).toThrow(UsageError);
	});

	test("the plan says what will be created and with which calls", () => {
		const lines = describePlan({ name: "TT", templatePlaceId: BASEPLATE_TEMPLATE, groupId: 3 }).join("\n");
		expect(lines).toContain("private experience from template place 95206881 (Baseplate)");
		expect(lines).toContain("group 3");
		expect(lines).toContain("/universes/v1/universes/create?groupId=3");
	});
});

describe("createUniverse", () => {
	test("one POST with the template, isPublish false, the group in the query; never retried", async () => {
		let creates = 0;
		const calls = openCloud({
			create: () => {
				creates++;
				return new Response("{}", { status: 503 });
			},
		});
		await expect(createUniverse(new OpenCloud(FAKE_KEY), { name: "x", templatePlaceId: 1, groupId: 3 })).rejects.toThrow(/503/);
		expect(creates).toBe(1);
		expect(calls[0].url).toBe("https://apis.roblox.com/universes/v1/universes/create?groupId=3");
		expect(JSON.parse(calls[0].body!)).toEqual({ templatePlaceId: 1, isPublish: false });
	});
});

describe("the roblox phase with `new`", () => {
	test("creates, names, reads the owner back, writes typetorch.json with the new ids", async () => {
		const calls = openCloud();
		const { ctx, tui, saves } = context(["new", "", "TT Test", "y", "y"]);
		ctx.state.answers.project = "tt-test";
		await robloxPhase(ctx);
		const written = JSON.parse(readFileSync(join(ctx.dir, "typetorch.json"), "utf8"));
		expect(written).toMatchObject({ project: "tt-test", universeId: 900, placeId: 901, creator: { userId: 77 }, members: { "77": "owner" } });
		expect(ctx.state.answers).toMatchObject({ universeId: 900, placeId: 901, ownerId: 77 });
		// Kept right after the create (a save), dropped once typetorch.json has them (a later run asks again).
		expect(saves.length).toBeGreaterThan(0);
		expect(ctx.state.answers.newUniverseId).toBeUndefined();
		const create = calls.find((c) => c.url.includes("/universes/create"))!;
		expect(create.url).not.toContain("groupId");
		expect(JSON.parse(create.body!)).toEqual({ templatePlaceId: BASEPLATE_TEMPLATE, isPublish: false });
		const rename = calls.find((c) => c.method === "PATCH")!;
		expect(rename.url).toContain("/cloud/v2/universes/900/places/901?updateMask=displayName");
		expect(JSON.parse(rename.body!)).toEqual({ displayName: "TT Test" });
		expect(tui.output.join("\n")).not.toContain(FAKE_KEY);
		expect(existsSync(join(ctx.dir, ".env"))).toBe(false); // the key came from the environment
	});

	test("--new-experience --group: no prompt for the experience or the owner; a group owner from Open Cloud", async () => {
		const calls = openCloud({ owner: { group: "groups/3" } });
		// Questions: create? y, write typetorch.json? y (the owner is known from an earlier run).
		const { ctx, tui } = context(["y", "y"], { newExperience: true, groupId: 3, name: "TT Group" });
		ctx.state.answers.ownerId = 5;
		await robloxPhase(ctx);
		expect(calls.find((c) => c.url.includes("/universes/create"))!.url).toContain("?groupId=3");
		expect(tui.asked.some((q) => /Paste the experience|Who owns it/.test(q))).toBe(false);
		expect(JSON.parse(readFileSync(join(ctx.dir, "typetorch.json"), "utf8"))).toMatchObject({ universeId: 900, creator: { groupId: 3 }, members: { "5": "owner" } });
	});

	test("a resumed run reuses the universe it created: no second create", async () => {
		const calls = openCloud();
		const state = emptyState();
		state.answers.newUniverseId = 900;
		state.answers.newRootPlaceId = 901;
		const { ctx, tui } = context(["y"], undefined, state);
		await robloxPhase(ctx);
		expect(calls.some((c) => c.url.includes("/universes/create"))).toBe(false);
		expect(tui.output.join("\n")).toContain("continuing with the experience this setup created earlier");
		expect(JSON.parse(readFileSync(join(ctx.dir, "typetorch.json"), "utf8"))).toMatchObject({ universeId: 900, placeId: 901 });
	});

	test("--dry-run shows the plan and creates and writes nothing", async () => {
		const calls = openCloud();
		const { ctx, tui } = context([], { newExperience: true, name: "TT", dryRun: true });
		await expect(robloxPhase(ctx)).rejects.toBeInstanceOf(InitDryRun);
		expect(calls.filter((c) => c.method !== "GET").length).toBe(0);
		expect(tui.output.join("\n")).toContain("create a private experience");
		expect(existsSync(join(ctx.dir, "typetorch.json"))).toBe(false);
		expect(existsSync(join(ctx.dir, ".env"))).toBe(false);
	});

	test("--dry-run after an earlier create still creates and writes nothing", async () => {
		const calls = openCloud();
		const state = emptyState();
		state.answers.newUniverseId = 900;
		state.answers.newRootPlaceId = 901;
		const { ctx } = context([], { newExperience: true, dryRun: true }, state);
		await expect(robloxPhase(ctx)).rejects.toBeInstanceOf(InitDryRun);
		expect(calls.filter((c) => c.method !== "GET").length).toBe(0);
		expect(existsSync(join(ctx.dir, "typetorch.json"))).toBe(false);
	});

	test("runInit --dry-run runs the step even when done and saves no state; a real create is saved before typetorch.json exists", async () => {
		openCloud();
		const dir = temp();
		writeState(dir, { version: 1, done: { roblox: { at: "2026-12-24T00:00:00Z" } }, answers: {} });
		const before = readFileSync(join(dir, INIT_STATE_FILE), "utf8");
		const tui = scriptedTui([]);
		await expect(runInit({ dir, tui, only: ["roblox"], deps: { env: { OPENCLOUD_API_KEY: FAKE_KEY } }, phaseOptions: { newExperience: true, name: "TT", dryRun: true } })).rejects.toBeInstanceOf(InitDryRun);
		expect(tui.output.join("\n")).toContain("create a private experience");
		expect(readFileSync(join(dir, INIT_STATE_FILE), "utf8")).toBe(before);
		// A real create whose follow-up fails: the ids are on disk although neither typetorch.json nor the project step exists.
		const fresh = temp();
		openCloud();
		const failing = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).endsWith("/cloud/v2/universes/900")) return new Response("{}", { status: 500 });
			return failing(input, init);
		}) as typeof fetch;
		await expect(runInit({ dir: fresh, tui: scriptedTui(["y"]), only: ["roblox"], deps: { env: { OPENCLOUD_API_KEY: FAKE_KEY } }, phaseOptions: { newExperience: true, name: "TT" } })).rejects.toThrow();
		expect(readState(fresh).answers).toMatchObject({ newUniverseId: 900, newRootPlaceId: 901 });
	});

	test("a key without universe:write gets words to act on", async () => {
		openCloud({ create: () => new Response(JSON.stringify({ message: "Scope not authorized" }), { status: 403 }) });
		const { ctx } = context(["y"], { newExperience: true, name: "TT" });
		await expect(robloxPhase(ctx)).rejects.toThrow(/needs universe:write/);
		expect(ctx.state.answers.newUniverseId).toBeUndefined();
	});

	test("a public result is warned about", async () => {
		openCloud({ visibility: "PUBLIC" });
		const { ctx, tui } = context(["y", "y"], { newExperience: true, name: "TT" });
		await robloxPhase(ctx);
		expect(tui.output.join("\n")).toContain("is public");
	});
});
