/**
 * `typetorch infra plan / apply`: the schema, the pure diff (planInfra), and apply against a mocked Roblox (fetch):
 * multipart creates, the lockfile written after every create, prune that never deletes, free-only badges, the two-step
 * localization patch, notification strings, and the command's y/N. The key is a fake; nothing touches the network.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, UsageError } from "../src/args";
import { infraCommand, infraFlags } from "../src/commands/infra";
import { validateConfig } from "../src/config";
import { Settings, useSettings } from "../src/env";
import {
	applyInfra,
	emptyLock,
	entryId,
	InfraApi,
	INFRA_LOCK_FILE,
	planInfra,
	readInfraLock,
	resolveSale,
	validateInfra,
	type InfraConfig,
	type LiveState,
} from "../src/infra";
import { captureJson, setOutputMode } from "../src/log";
import { OpenCloud } from "../src/opencloud";

const FAKE_KEY = "test-api-key-not-real-0000";
const U = 4242;
const realFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = realFetch;
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const product = (id: number, name: string, extra: Record<string, unknown> = {}) => ({ id, name, description: "", price: null, forSale: false, immutable: false, ...extra });

describe("validateInfra", () => {
	test("a full config passes; typetorch.json carries it", () => {
		const infra = {
			products: { coins: { name: "100 Coins", price: 25, branches: { dev: { price: 5 } } } },
			passes: { vip: { name: "VIP", price: 199, forSale: true } },
			badges: { win: { name: "First win", enabled: true } },
			localization: { entries: { "shop.title": { source: "Shop", translations: { tr: "Mağaza", "es-es": "Tienda" } } } },
			notifications: { streak: { content: "Your {streak-days} day streak ends soon" } },
		};
		expect(validateInfra(infra).errors).toEqual([]);
		const checked = validateConfig({ project: "g", universeId: 1, placeId: 2, creator: { groupId: 3 }, infra });
		expect(checked.errors).toEqual([]);
		expect(checked.warnings).toEqual([]);
		expect(checked.config?.infra?.products?.coins.price).toBe(25);
	});

	test("every problem: unknown fields, matchmaking, on sale without a price, bad branch, long text, bad locale", () => {
		const { errors } = validateInfra({
			matchmaking: {},
			gamepasses: {},
			products: { "bad key!": { name: "x" }, a: { name: "A", forSale: true, colour: 1 }, b: { name: "B", price: -1, branches: { "Bad Branch": { price: 1 } } } },
			localization: { entries: { k: { source: "s", translations: { "not a locale": "x" } } } },
			notifications: { n: { content: "x".repeat(100) } },
		});
		const text = errors.join("\n");
		expect(text).toContain("first-party OAuth only");
		expect(text).toContain(`"infra.gamepasses" is not a setting`);
		expect(text).toContain("a key is 1-64 characters");
		expect(text).toContain(`"infra.products.a.colour" is not a setting`);
		expect(text).toContain("an item on sale needs a \"price\"");
		expect(text).toContain("whole number of Robux");
		expect(text).toContain("infra.products.b.branches.Bad Branch");
		expect(text).toContain("is not a locale code");
		expect(text).toContain("at most 99 characters");
		expect(validateConfig({ project: "g", universeId: 1, placeId: 2, creator: { groupId: 3 }, infra: { x: 1 } }).errors.length).toBe(1);
	});
});

describe("planInfra", () => {
	const live = (over: Partial<LiveState> = {}): LiveState => ({ products: [], passes: [], badges: [], badgeQuota: 5, entries: [], notifications: [], errors: {}, ...over });

	test("create, update, noop, adopt by name, immutable blocked", () => {
		const infra: InfraConfig = {
			products: {
				fresh: { name: "Fresh", price: 10 },
				changed: { name: "Changed", price: 20, description: "new" },
				same: { name: "Same" },
				adopted: { name: "Old one" },
				locked: { name: "Locked" },
			},
		};
		const lock = emptyLock(U);
		lock.products = { changed: 2, same: 3, locked: 5 };
		const changes = planInfra({
			infra,
			lock,
			branch: "prod",
			prune: false,
			live: live({ products: [product(2, "Changed", { price: 15, forSale: true, description: "old" }), product(3, "Same"), product(4, "Old one"), product(5, "Locked", { immutable: true })] }),
		});
		const by = (key: string) => changes.find((c) => c.key === key)!;
		expect(by("fresh")).toMatchObject({ action: "create", desired: { name: "Fresh", price: 10, isForSale: true } });
		expect(by("changed").action).toBe("update");
		expect(by("changed").fields).toEqual([
			{ field: "description", from: "old", to: "new" },
			{ field: "price", from: 15, to: 20 },
		]);
		expect(by("same").action).toBe("noop");
		expect(by("adopted")).toMatchObject({ action: "adopt", id: 4 });
		expect(by("locked").action).toBe("blocked");
	});

	test("a branch override is its own product; prune keeps every branch's variant", () => {
		const infra: InfraConfig = { products: { coins: { name: "Coins", price: 25, branches: { dev: { price: 5 } } } } };
		expect(resolveSale(infra.products, "prod")).toEqual([{ key: "coins", spec: { name: "Coins", description: undefined, price: 25, forSale: undefined } }]);
		expect(resolveSale(infra.products, "dev")).toEqual([{ key: "coins@dev", spec: { name: "Coins (dev)", description: undefined, price: 5, forSale: undefined } }]);
		const lock = emptyLock(U);
		lock.products = { coins: 1, "coins@dev": 2 };
		const changes = planInfra({ infra, lock, branch: "prod", prune: true, live: live({ products: [product(1, "Coins", { price: 25, forSale: true }), product(2, "Coins (dev)", { price: 5, forSale: true })] }) });
		expect(changes.map((c) => [c.key, c.action])).toEqual([["coins", "noop"]]); // the dev variant isn't pruned from prod
		// Planning for dev never touches the prod product.
		const dev = planInfra({ infra, lock, branch: "dev", prune: false, live: live({ products: [product(1, "Coins", { price: 25, forSale: true }), product(2, "Coins (dev)", { price: 6, forSale: true })] }) });
		expect(dev).toHaveLength(1);
		expect(dev[0]).toMatchObject({ key: "coins@dev", id: 2, action: "update", fields: [{ field: "price", from: 6, to: 5 }] });
	});

	test("prune only with --prune, and only what the lockfile manages: off sale, never deleted", () => {
		const lock = emptyLock(U);
		lock.products = { gone: 7, offsale: 8 };
		const liveState = live({ products: [product(7, "Gone", { forSale: true, price: 1 }), product(8, "Off"), product(9, "Not ours", { forSale: true, price: 1 })] });
		const without = planInfra({ infra: {}, lock, branch: "prod", prune: false, live: liveState });
		expect(without.map((c) => [c.key, c.action])).toEqual([["gone", "noop"]]);
		expect(without[0].note).toContain("--prune takes it off sale");
		const withPrune = planInfra({ infra: {}, lock, branch: "prod", prune: true, live: liveState });
		expect(withPrune.map((c) => [c.key, c.action, c.desired])).toEqual([
			["gone", "prune", { isForSale: false }],
			["offsale", "prune", {}],
		]);
	});

	test("badges: free creates up to today's quota, then blocked (never Robux)", () => {
		const infra: InfraConfig = { badges: { a: { name: "A" }, b: { name: "B" }, c: { name: "C", enabled: false } } };
		const lock = emptyLock(U);
		lock.badges = { c: 30 };
		const changes = planInfra({ infra, lock, branch: "prod", prune: false, live: live({ badges: [{ id: 30, name: "C", description: "", enabled: true }], badgeQuota: 1 }) });
		expect(changes.map((c) => [c.key, c.action])).toEqual([
			["a", "create"],
			["b", "blocked"],
			["c", "update"],
		]);
		expect(changes[1].note).toContain("never spends Robux");
	});

	test("localization: create, translation update, source change, prune only managed entries", () => {
		const infra: InfraConfig = { localization: { entries: { hello: { source: "Hello", translations: { tr: "Merhaba" } }, shop: { source: "Store" } } } };
		const lock = emptyLock(U);
		lock.localization.entries = [entryId("old", ""), entryId("shop", "")];
		const entries = [
			{ key: "shop", context: "", source: "Shop", translations: {} },
			{ key: "old", context: "", source: "Old", translations: {} },
			{ key: "scraped", context: "", source: "Not ours", translations: {} },
		];
		const changes = planInfra({ infra, lock, branch: "prod", prune: true, live: live({ entries, tableId: "t" }) });
		expect(changes.map((c) => [c.key, c.action])).toEqual([
			["hello", "create"],
			["shop", "update"],
			["old", "prune"],
		]);
		expect(changes[1].desired).toMatchObject({ deleteSources: ["Shop"] });
		// Without --prune a source change replaces nothing (it would delete the old entry).
		const noPrune = planInfra({ infra, lock, branch: "prod", prune: false, live: live({ entries, tableId: "t" }) });
		expect(noPrune.find((c) => c.key === "shop")).toMatchObject({ action: "noop", note: expect.stringContaining("--prune") });
		// An entry infra didn't make, with another source: blocked, never deleted, even with --prune.
		const foreign = planInfra({ infra: { localization: { entries: { scraped: { source: "Mine" } } } }, lock: emptyLock(U), branch: "prod", prune: true, live: live({ entries, tableId: "t" }) });
		expect(foreign.map((c) => [c.key, c.action, c.desired])).toEqual([["scraped", "blocked", undefined]]);
		// Without a table id, plan doesn't look the table up (that lookup can create one).
		const unknown = planInfra({ infra, lock: emptyLock(U), branch: "prod", prune: false, live: live({ entries: undefined }) });
		expect(unknown[0].note).toContain("isn't looked up by plan");
	});

	test("adoption: one live item per key; a branch variant never adopts prod's item by name; a refused read lists locked keys too", () => {
		const infra: InfraConfig = { products: { a: { name: "Same" }, b: { name: "Same" }, coins: { name: "Coins", branches: { dev: { name: "Coins" } } } } };
		const items = [product(1, "Same"), product(2, "Coins", { price: 25, forSale: true })];
		const prod = planInfra({ infra, lock: emptyLock(U), branch: "prod", prune: false, live: live({ products: items }) });
		expect(prod.filter((c) => c.action === "adopt").map((c) => [c.key, c.id])).toEqual([["a", 1], ["coins", 2]]);
		expect(prod.find((c) => c.key === "b")!.action).toBe("create");
		const dev = planInfra({ infra, lock: emptyLock(U), branch: "dev", prune: false, live: live({ products: items }) });
		expect(dev.find((c) => c.key === "coins@dev")!.action).toBe("create");
		const lock = emptyLock(U);
		lock.products = { removed: 9 };
		const refused = planInfra({ infra: {}, lock, branch: "prod", prune: true, live: live({ products: undefined, errors: { products: "403" } }) });
		expect(refused.map((c) => [c.key, c.action])).toEqual([["removed", "unknown"]]);
	});

	test("notification strings: create, update, adopt; a refused read is unknown, never applied", () => {
		const infra: InfraConfig = { notifications: { a: { content: "A!" }, b: { name: "Bee", content: "B2" }, c: { content: "C" } } };
		const lock = emptyLock(U);
		lock.notifications = { b: "id-b" };
		const changes = planInfra({ infra, lock, branch: "prod", prune: false, live: live({ notifications: [{ id: "id-b", name: "Bee", content: "B1" }, { id: "id-c", name: "c", content: "C" }] }) });
		expect(changes.map((c) => [c.key, c.action])).toEqual([
			["a", "create"],
			["b", "update"],
			["c", "adopt"],
		]);
		const refused = planInfra({ infra, lock, branch: "prod", prune: false, live: live({ notifications: undefined, errors: { notifications: "403" } }) });
		expect(refused.every((c) => c.action === "unknown")).toBe(true);
	});
});

interface Call {
	method: string;
	url: string;
	form?: Record<string, string>;
	json?: any;
}

/** A small fake Roblox: products and passes in memory, badges public, the localization table, notification strings. */
function fakeRoblox(options: { failCreate?: string; translationRefused?: boolean; badgeQuota?: number; entries?: unknown[] } = {}) {
	const calls: Call[] = [];
	const products: any[] = [];
	const passes: any[] = [];
	let nextId = 100;
	const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const method = init?.method ?? "GET";
		const call: Call = { method, url };
		if (init?.body instanceof FormData) call.form = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, String(v)]));
		else if (typeof init?.body === "string") call.json = JSON.parse(init.body);
		calls.push(call);
		if (!url.startsWith("https://badges.roblox.com") && (init?.headers as Record<string, string>)?.["x-api-key"] !== FAKE_KEY) return json(401, {});
		const sale = (list: any[], idField: string, base: string) => {
			if (method === "GET" && url.includes(`${base}/creator`)) return json(200, { [base.includes("developer") ? "developerProducts" : "gamePasses"]: list, nextPageToken: null });
			if (method === "POST" && url.endsWith(base)) {
				if (options.failCreate === call.form?.name) return json(500, { error: "boom" });
				const item = { [idField]: nextId++, name: call.form!.name, description: call.form!.description ?? "", isForSale: call.form!.isForSale === "true", priceInformation: call.form!.price ? { defaultPriceInRobux: Number(call.form!.price), enabledFeatures: [] } : null, isImmutable: false };
				list.push(item);
				return json(200, item);
			}
			if (method === "PATCH" && url.includes(`${base}/`)) return new Response("", { status: 204 });
			return undefined;
		};
		const p = sale(products, "productId", `/developer-products/v2/universes/${U}/developer-products`);
		if (p) return p;
		const g = sale(passes, "gamePassId", `/game-passes/v1/universes/${U}/game-passes`);
		if (g) return g;
		if (url.startsWith(`https://badges.roblox.com/v1/universes/${U}/badges`)) return json(200, { data: [], nextPageCursor: null });
		if (url === `https://badges.roblox.com/v1/universes/${U}/free-badges-quota`) return json(200, options.badgeQuota ?? 5);
		if (method === "POST" && url.endsWith(`/legacy-badges/v1/universes/${U}/badges`)) return json(200, { id: nextId++ });
		if (url.includes("/autolocalizationtable")) return json(200, { autoLocalizationTableId: "c8eaf87e-82b4-497d-95bc-174728e21564" });
		if (method === "GET" && url.includes("/localization-table/tables/") && url.includes("/entries")) return json(200, { data: options.entries ?? [], nextPageCursor: null });
		if (method === "PATCH" && url.includes("/localization-table/tables/")) {
			const failed = options.translationRefused ? call.json.entries.filter((e: any) => e.translations?.length).map((e: any) => ({ error: { errorMessage: "LocalizationTargetNotSupported" }, identifier: e.identifier, translations: e.translations })) : [];
			return json(200, { failedEntriesAndTranslations: failed, modifiedEntriesAndTranslations: [] });
		}
		if (url.includes("experience-notifications-list")) return json(200, { notificationStringConfigs: [], nextPageCursor: "" });
		if (url.endsWith("/create-notification")) return json(200, { id: `n-${nextId++}` });
		return json(500, { error: `unexpected ${method} ${url}` });
	}) as typeof fetch;
	return { calls, products, passes };
}

describe("applyInfra", () => {
	test("multipart creates, the lockfile saved after each one; a failed create leaves the earlier ids recorded", async () => {
		const { calls } = fakeRoblox({ failCreate: "Broken" });
		const api = new InfraApi(new OpenCloud(FAKE_KEY), U);
		const infra: InfraConfig = { products: { a: { name: "A", price: 10, description: "d" }, b: { name: "Broken" } }, passes: { vip: { name: "VIP" } } };
		const lock = emptyLock(U);
		const changes = planInfra({ infra, lock, branch: "prod", prune: false, live: { products: [], passes: [], errors: {} } });
		const saved: string[] = [];
		const result = await applyInfra({ api, changes, lock, paymentSourceType: 2, save: (l) => saved.push(JSON.stringify(l.products)) });
		expect(result.done.map((c) => c.key)).toEqual(["a", "vip"]);
		expect(result.failed.map((f) => f.change.key)).toEqual(["b"]);
		expect(lock.products).toEqual({ a: 100 });
		expect(lock.passes).toEqual({ vip: 101 });
		expect(saved[0]).toBe(JSON.stringify({ a: 100 })); // written right after the first create
		const create = calls.find((c) => c.method === "POST" && c.form?.name === "A")!;
		expect(create.form).toEqual({ name: "A", description: "d", price: "10", isForSale: "true" });
		expect(calls.filter((c) => c.method === "POST" && c.form?.name === "Broken")).toHaveLength(1); // never retried
	});

	test("badges are created only for free; localization in two steps with a refused translation explained", async () => {
		const { calls } = fakeRoblox({ translationRefused: true });
		const api = new InfraApi(new OpenCloud(FAKE_KEY), U);
		const infra: InfraConfig = { badges: { win: { name: "Win" } }, localization: { entries: { hi: { source: "Hi", translations: { tr: "Selam" } } } } };
		const lock = emptyLock(U);
		const live = await (await import("../src/infra")).readLive(api, infra, lock);
		const changes = planInfra({ infra, lock, branch: "prod", prune: false, live });
		const result = await applyInfra({ api, changes, lock, paymentSourceType: 1, save: () => {} });
		const badge = calls.find((c) => c.url.endsWith("/legacy-badges/v1/universes/4242/badges"))!;
		expect(badge.form).toMatchObject({ name: "Win", expectedCost: "0", paymentSourceType: "1", isActive: "true" });
		const patches = calls.filter((c) => c.method === "PATCH" && c.url.includes("/localization-table/tables/"));
		expect(patches[0].json.entries).toEqual([{ identifier: { key: "hi", context: "", source: "Hi" }, translations: [] }]);
		expect(patches[1].json.entries).toEqual([{ identifier: { key: "hi", context: "", source: "Hi" }, translations: [{ locale: "tr", translationText: "Selam" }] }]);
		expect(lock.localization).toEqual({ tableId: "c8eaf87e-82b4-497d-95bc-174728e21564", entries: [entryId("hi", "")] }); // the entry exists
		expect(result.failed.map((f) => f.error).join()).toContain("add it in Creator Hub > Localization > Languages");
		expect(lock.badges.win).toBeGreaterThan(0);
	});

	test("an entry first seen at apply (no table id at plan time) is never duplicated or claimed; a refused translation claims nothing", async () => {
		const foreign = { identifier: { key: "hi", context: "", source: "Not ours" }, translations: [] };
		const { calls } = fakeRoblox({ entries: [foreign] });
		const api = new InfraApi(new OpenCloud(FAKE_KEY), U);
		const infra: InfraConfig = { localization: { entries: { hi: { source: "Hi" } } } };
		const lock = emptyLock(U);
		const live = await (await import("../src/infra")).readLive(api, infra, lock);
		expect(live.entries).toBeUndefined(); // plan didn't look the table up
		const changes = planInfra({ infra, lock, branch: "prod", prune: true, live });
		const result = await applyInfra({ api, changes, lock, paymentSourceType: 1, save: () => {} });
		expect(result.failed[0].error).toContain("infra didn't make");
		expect(calls.some((c) => c.method === "PATCH")).toBe(false);
		expect(lock.localization.entries).toEqual([]);
		// Same source, not ours, translation refused: nothing was written, so nothing is claimed.
		fakeRoblox({ entries: [{ identifier: { key: "hi", context: "", source: "Hi" }, translations: [] }], translationRefused: true });
		const lock2 = emptyLock(U);
		const infra2: InfraConfig = { localization: { entries: { hi: { source: "Hi", translations: { tr: "Selam" } } } } };
		const changes2 = planInfra({ infra: infra2, lock: lock2, branch: "prod", prune: false, live: await (await import("../src/infra")).readLive(api, infra2, lock2) });
		const result2 = await applyInfra({ api, changes: changes2, lock: lock2, paymentSourceType: 1, save: () => {} });
		expect(result2.failed).toHaveLength(1);
		expect(lock2.localization.entries).toEqual([]);
	});

	test("the configured table id is the one apply writes to (no lookup)", async () => {
		const { calls } = fakeRoblox();
		const api = new InfraApi(new OpenCloud(FAKE_KEY), U);
		const infra: InfraConfig = { localization: { tableId: "11111111-2222-3333-4444-555555555555", entries: { hi: { source: "Hi" } } } };
		const lock = emptyLock(U);
		const live = await (await import("../src/infra")).readLive(api, infra, lock);
		const changes = planInfra({ infra, lock, branch: "prod", prune: false, live });
		await applyInfra({ api, changes, lock, paymentSourceType: 1, save: () => {}, tableId: live.tableId });
		expect(calls.some((c) => c.url.includes("/autolocalizationtable"))).toBe(false);
		expect(calls.filter((c) => c.method === "PATCH").every((c) => c.url.includes("/tables/11111111-2222-3333-4444-555555555555?"))).toBe(true);
		expect(lock.localization.tableId).toBe("11111111-2222-3333-4444-555555555555");
	});
});

describe("infra command", () => {
	function game(infra: unknown, lock?: unknown) {
		const root = mkdtempSync(join(tmpdir(), "tt-infra-"));
		writeFileSync(join(root, "typetorch.json"), JSON.stringify({ project: "g", universeId: U, placeId: 2, creator: { groupId: 3 }, infra }, null, "\t"));
		if (lock) writeFileSync(join(root, INFRA_LOCK_FILE), JSON.stringify(lock));
		useSettings(new Settings({ startDir: root, env: { OPENCLOUD_API_KEY: FAKE_KEY } }));
		return root;
	}
	const run = (root: string, argv: string[], confirm?: (q: string) => Promise<boolean>) => infraCommand(parseArgs([...argv, "--config", join(root, "typetorch.json")], infraFlags), { confirm });

	test("plan --json writes nothing; apply asks, a no changes nothing, a yes writes the lockfile", async () => {
		const { calls } = fakeRoblox();
		const root = game({ products: { a: { name: "A" } } });
		setOutputMode({ json: true, verbose: false });
		const out = await captureJson(() => run(root, ["plan"]));
		expect((out as any).changes.map((c: any) => [c.key, c.action])).toEqual([["a", "create"]]);
		expect(calls.every((c) => c.method === "GET")).toBe(true);
		setOutputMode({ json: false, verbose: false });
		await run(root, ["apply"], async () => false);
		expect(calls.every((c) => c.method === "GET")).toBe(true);
		await run(root, ["apply"], async () => true);
		expect(readInfraLock(root, U).products).toEqual({ a: 100 });
		expect(JSON.parse(readFileSync(join(root, INFRA_LOCK_FILE), "utf8")).universeId).toBe(U);
	});

	test("apply at no terminal needs --yes; a lockfile from another universe is refused; unknown subcommand", async () => {
		fakeRoblox();
		const root = game({ products: { a: { name: "A" } } });
		const { NotInteractiveError } = await import("../src/interact");
		await expect(
			run(root, ["apply"], async () => {
				throw new NotInteractiveError("no interactive terminal");
			}),
		).rejects.toThrow(/pass --yes/);
		const other = game({}, { v: 1, universeId: 1 });
		await expect(run(other, ["plan"])).rejects.toThrow(/belong to another experience/);
		await expect(run(root, ["destroy"])).rejects.toBeInstanceOf(UsageError);
	});
});
