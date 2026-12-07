/**
 * `typetorch apikeys regenerate <id|name> [--keep-old <hours>]` against a fake backend: the request, the key shown once, the
 * keys in use (the CLI's own, the games' fleet key), a backend without the route, and answers that may have made a key.
 * Fake keys only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { apiKeysEntry, apiKeysFlags, findKey, keyState, parseKeepOld } from "../src/commands/apikeys";
import { keysCommand, keysFlags } from "../src/commands/keys";
import type { ApiKeyInfo } from "../src/backend";
import { redact, Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";

const ADMIN = "admin-token-for-tests-0123456789ab";
const ID = "a1b2c3d4e5";
const OWN = "0wn0wn0wn0";
const FLEET = "f1eetf1eet";
const ENV_FLEET = "envf1eet00";
const NEW = "n3wn3wn3wn";
const KEY = `ttk_${NEW}_${"R".repeat(20)}_new-secret_${"x".repeat(12)}`;
const FLEET_KEY = `ttk_${FLEET}_${"F".repeat(43)}`;
const DOTENV = `TYPETORCH_ADMIN_TOKEN=${ADMIN}\nTYPETORCH_API_KEY=${FLEET_KEY}\n`;

function project(): string {
	const root = mkdtempSync(join(tmpdir(), "tt-regenerate-"));
	writeFileSync(join(root, "typetorch.json"), JSON.stringify({ project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, approval: "none", backend: { url: "https://backend.example.com" } }));
	writeFileSync(join(root, ".env"), DOTENV);
	useSettings(new Settings({ startDir: root, env: { TYPETORCH_ADMIN_TOKEN: ADMIN, TYPETORCH_API_KEY: FLEET_KEY } }));
	return root;
}

const row = (id: string, name: string, roles: string[], extra: object = {}) => ({ id, name, roles, permissions: [], createdAt: null, createdBy: null, expiresAt: null, lastUsedAt: null, revokedAt: null, builtIn: false, ...extra });
const ROWS = [
	row(ID, "bot", ["support"]),
	row("01d01d01d0", "bot", ["support"], { replacedBy: ID, expiresAt: "2026-12-07T10:00:00.000Z" }),
	row(OWN, "admin (from env)", ["admin"], { origin: "env:admin" }),
	row(FLEET, "fleet.u42.20261206101010", ["fleet"]),
	row(ENV_FLEET, "fleet (from env)", ["fleet"], { origin: "env:fleet" }),
	row("ci00000000", "ci", ["fleet"]),
	row("tw1ntw1n01", "twin", ["viewer"]),
	row("tw1ntw1n02", "twin", ["viewer"]),
];
const made = (extra: object = {}): [number, unknown] => [201, { id: NEW, key: KEY, name: "bot", roles: ["support"], permissions: ["players:read"], role: "support", scopes: ["players:read"], createdAt: "2026-12-06T10:00:00.000Z", expiresAt: null, replaced: { id: ID, name: "bot", stopsAt: "2026-12-07T10:00:00.000Z" }, ...extra }];

function fakeBackend(answer: [number, unknown] | Error, options: { check?: [number, unknown] } = {}) {
	const posts: { path: string; body: unknown }[] = [];
	const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(input)).pathname;
		const reply = ([status, body]: [number, unknown]) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
		if (init?.method === "POST") {
			posts.push({ path, body: JSON.parse(String(init.body)) });
			if (answer instanceof Error) throw answer;
			return reply(answer);
		}
		if (path === "/v1/auth/check") return reply(options.check ?? [200, { ok: true, role: "admin", key: { id: OWN } }]);
		return reply([200, { keys: ROWS }]);
	}) as typeof fetch;
	return { fetch: fetcher, posts };
}

async function go(argv: string[], backend: { fetch: typeof fetch }, json = false) {
	const root = project();
	const lines: string[] = [];
	const { log, error: err } = console;
	console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
	console.error = console.log;
	const cwd = process.cwd();
	process.chdir(root);
	setOutputMode({ json, verbose: false });
	let error: Error | undefined;
	try {
		await apiKeysEntry(parseArgs(argv, apiKeysFlags), { fetch: backend.fetch });
	} catch (e) {
		error = e as Error;
	} finally {
		setOutputMode({ json: false, verbose: false });
		process.chdir(cwd);
		console.log = log;
		console.error = err;
	}
	expect(readFileSync(join(root, ".env"), "utf8")).toBe(DOTENV);
	return { out: lines.join("\n"), error };
}
const count = (text: string, part: string) => text.split(part).length - 1;

describe("apikeys regenerate", () => {
	test("by id or name: one POST, the key shown once, the old one's end", async () => {
		for (const target of [ID, "bot"]) {
			const backend = fakeBackend(made());
			const { out, error } = await go(["regenerate", target], backend);
			expect(error).toBeUndefined();
			expect(backend.posts).toEqual([{ path: `/v1/admin/keys/${ID}/regenerate`, body: {} }]);
			expect(count(out, KEY)).toBe(1);
			expect(out).toContain(`API key ${ID} regenerated: ${NEW} "bot", roles support (players:read), expires never`);
			expect(out).toContain(`The old key ${ID} no longer works`);
			expect(out).not.toContain("backend setup");
			expect(redact(`x ${KEY}`)).not.toContain(KEY);
		}
	});

	test("--keep-old, and --json like create's", async () => {
		const backend = fakeBackend(made());
		const { out } = await go(["regenerate", "bot", "--keep-old", "24"], backend);
		expect(backend.posts[0].body).toEqual({ keepOldHours: 24 });
		expect(out).toContain(`keeps working until 2026-12-07 10:00 UTC`);
		const json = await go(["regenerate", "bot", "--keep-old", "0"], backend, true);
		expect(backend.posts[1].body).toEqual({ keepOldHours: 0 });
		expect(count(json.out, KEY)).toBe(1);
		expect(JSON.parse(json.out)).toMatchObject({ id: NEW, key: KEY, replaced: { id: ID }, next: [] });
	});

	test("the CLI's own key: needs --keep-old 1 or more; then says what to update; .env is never written", async () => {
		const backend = fakeBackend(made({ name: "admin", roles: ["admin"], note: "TYPETORCH_ADMIN_TOKEN on the server\u001b[2J still holds the old value" }));
		for (const more of [[], ["--keep-old", "0"]]) {
			const { error } = await go(["regenerate", OWN, ...more], backend);
			expect(error?.message).toContain("--keep-old <1-168>");
		}
		expect(backend.posts).toEqual([]);
		const { out, error } = await go(["regenerate", "admin (from env)", "--keep-old", "2"], backend);
		expect(error).toBeUndefined();
		expect(out).toContain("put the new one in TYPETORCH_ADMIN_TOKEN");
		expect(out).toContain("on the server still holds the old value");
		expect(out).not.toContain("\u001b[2J");
	});

	test("the games' fleet key: pointed at backend setup --new-key; only with --keep-old said", async () => {
		for (const id of [FLEET, ENV_FLEET]) {
			const backend = fakeBackend(made({ roles: ["fleet"] }));
			const refused = await go(["regenerate", id], backend);
			expect(refused.error?.message).toContain("typetorch backend setup --new-key");
			expect(backend.posts).toEqual([]);
			const { out } = await go(["regenerate", id, "--keep-old", "0"], backend);
			expect(backend.posts).toHaveLength(1);
			expect(out).toContain("typetorch backend setup --new-key");
			expect(out).not.toContain(FLEET_KEY);
		}
		// Another key with the fleet role goes straight through, with the hint.
		const backend = fakeBackend(made({ roles: ["fleet"] }));
		expect((await go(["regenerate", "ci"], backend)).out).toContain("backend setup --new-key");
	});

	test("bad targets and flags: nothing is sent", async () => {
		const backend = fakeBackend(made());
		const cases: [string[], string][] = [
			[[], "regenerate <id|name>"],
			[["twin"], "tw1ntw1n01, tw1ntw1n02"],
			[["nobody"], "no active API key"],
			[["env:fleet"], "built-in key"],
			[[FLEET_KEY], "whole key"],
			[["bot", "extra"], 'unexpected argument "extra"'],
			[["bot", "--role", "viewer"], "--role belongs to"],
			...["-1", "169", "1.5", "2h", ""].map((v): [string[], string] => [["bot", `--keep-old=${v}`], "--keep-old"]),
		];
		for (const [argv, message] of cases) {
			const { error } = await go(["regenerate", ...argv], backend);
			expect(error?.message).toContain(message);
			expect(error?.message).not.toContain(FLEET_KEY);
		}
		for (const sub of [["create", "x", "--role", "viewer"], ["list"], ["edit", ID, "--role", "viewer"], ["revoke", ID]]) expect((await go([...sub, "--keep-old", "1"], backend)).error?.message).toContain("--keep-old belongs to `typetorch apikeys regenerate`");
		expect(backend.posts).toEqual([]);
		expect(parseKeepOld("168")).toBe(168);
	});

	test("typetorch keys regenerate names the two commands it could mean", async () => {
		await expect(keysCommand(parseArgs(["regenerate", "bot"], keysFlags))).rejects.toThrow(/apikeys regenerate.*keys rotate/);
	});

	test("a backend without the route", async () => {
		for (const answer of [[405, { error: "PATCH or DELETE only" }], [405, { error: "DELETE only" }], [404, { error: "not found" }], [404, "nope"]] as [number, unknown][]) {
			const { error } = await go(["regenerate", "bot"], fakeBackend(answer));
			expect(error?.message).toContain("can't regenerate keys yet");
		}
		expect((await go(["regenerate", "bot"], fakeBackend([404, { error: "no such key" }]))).error?.message).toContain("no such key");
		expect((await go(["regenerate", "bot"], fakeBackend([409, { error: "this key was already regenerated" }]))).error?.message).toContain("already regenerated");
	});

	test("an answer that may have made a key: sent once, says to check, never quotes a key", async () => {
		const timeout = Object.assign(new Error("x"), { name: "TimeoutError" });
		for (const answer of [timeout, new Error("socket closed"), [500, { error: "boom" }], [502, { key: KEY, error: "x" }], [201, { key: KEY }], [201, "cut off"]] as (Error | [number, unknown])[]) {
			const backend = fakeBackend(answer);
			const { out, error } = await go(["regenerate", "bot"], backend);
			expect(error?.message).toContain("typetorch apikeys list");
			expect(out + error?.message).not.toContain(KEY);
			expect(backend.posts).toHaveLength(1);
		}
	});

	test("the list: a replaced key says by which and when it stops; an id wins over a name", async () => {
		const { out } = await go(["list"], fakeBackend(made()));
		expect(out).toContain(`replaced by ${ID}, stops 2026-12-07 10:00`);
		expect(keyState({ builtIn: false, revokedAt: "2026-12-06T10:00:00.000Z", replacedBy: ID })).toBe(`revoked 2026-12-06 10:00, replaced by ${ID}`);
		expect(findKey([row("zzzzzzzzzz", ID, []), row(ID, "x", [])] as unknown as ApiKeyInfo[], ID).name).toBe("x");
	});
});
