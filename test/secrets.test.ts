/**
 * Secrets store (settings.ts `secrets`, secretstore.ts, commands/secrets.ts): the record names Roblox Secrets Store
 * entries for its tokens; `settings secrets set` writes the map (inline values stay), `inline off` drops them once the
 * store has every secret with the right domain, and later `backend setup` writes (withBackend) keep them out. No value is
 * ever printed. The Open Cloud secrets list is faked (the real one is never called).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { settingsCommand, settingsFlags } from "../src/commands/settings";
import { secretsChecks } from "../src/commands/doctor";
import { hostsFor, secretNeeds } from "../src/commands/secrets";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";
import { creatorHubSteps, domainCovers, listSecrets, storeProblems, suggestDomain } from "../src/secretstore";
import { bodyProblems, describeFields, inlineDropped, maskSecrets, parseRecord, signSettings, withBackend, type SettingsBody } from "../src/settings";
import { generateSigningKey, parseSigningKey, type DualSigner } from "../src/signing";
import { fakeDataStoreCloud } from "./fixtures/fake-datastore";

const KEY = "backend-game-key-0123456789";
const BASIN = "basin-send-token-0123456789";
const AT = () => new Date("2026-12-05T12:00:00.000Z");

function newSigner(): DualSigner {
	return { main: parseSigningKey(generateSigningKey().seed), fallback: parseSigningKey(generateSigningKey().seed) };
}

function project(): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-secrets-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod", dev: "dev" }, approval: "none" };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t"));
	const { config, errors } = validateConfig(raw);
	if (!config) throw new Error(errors.join("; "));
	useSettings(new Settings({ startDir: root, env: {} }));
	return { root, configPath: join(root, "typetorch.json"), config, warnings: [] };
}

async function run<T>(proj: Project, fn: () => Promise<T>): Promise<{ result?: T; error?: Error; out: string }> {
	const lines: string[] = [];
	const log = console.log;
	const err = console.error;
	console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
	const cwd = process.cwd();
	process.chdir(proj.root);
	try {
		return { result: await fn(), out: lines.join("\n") };
	} catch (error) {
		return { error: error as Error, out: lines.join("\n") };
	} finally {
		process.chdir(cwd);
		console.log = log;
		console.error = err;
	}
}

/** The fake DataStore plus a fake Secrets Store list (`store` = null: the key lacks universe.secret:read). */
function cloudWith(body: SettingsBody, signer: DualSigner, store: { id: string; domain: string }[] | null) {
	const record = signSettings(signer, 1, "2026-12-05T11:00:00.000Z", body);
	const cloud = fakeDataStoreCloud({ settings: record });
	const listed: string[] = [];
	const oc = {
		...cloud.oc,
		async request(method: string, path: string, opts: any = {}) {
			if (path.startsWith("/cloud/v2/universes/42/secrets")) {
				listed.push(`${method} ${path}`);
				const status = store === null ? 403 : 200;
				const json = store === null ? { message: "Forbidden" } : { secrets: store.map((s) => ({ ...s, secret: "never-read", create_time: "x" })), nextPageCursor: "" };
				return { status, ok: status === 200, body: json, text: JSON.stringify(json), headers: new Headers() };
			}
			return cloud.oc.request(method, path, opts);
		},
	};
	const current = () => parseRecord(cloud.values.settings).body as SettingsBody;
	return { cloud, oc, listed, current };
}

const baseBody = (): SettingsBody =>
	withBackend({ defaultBranch: "prod" }, { url: "https://api.example.com", key: KEY }, {});

describe("secretstore", () => {
	test("domains: exact host, *.parent (subdomains only), *, empty never", () => {
		expect(domainCovers("api.example.com", "api.example.com")).toBe(true);
		expect(domainCovers("API.example.com", "api.example.com:443")).toBe(true);
		expect(domainCovers("*.example.com", "api.example.com")).toBe(true);
		expect(domainCovers("*.example.com", "example.com")).toBe(false);
		expect(domainCovers("*.example.com", "evil-example.com")).toBe(false);
		expect(domainCovers("*", "anything.test")).toBe(true);
		expect(domainCovers("", "api.example.com")).toBe(false);
		expect(domainCovers("other.example.com", "api.example.com")).toBe(false);
	});
	test("suggested domain: one host as is; siblings as *.parent", () => {
		expect(suggestDomain(["api.example.com"])).toBe("api.example.com");
		expect(suggestDomain(["api.example.com", "ingest.example.com"])).toBe("*.example.com");
		expect(suggestDomain(["a.one.test", "b.two.test"])).toContain("one secret per host");
	});
	test("store problems: missing secret, a domain that misses a host", () => {
		const needs = [{ name: "tt_key", paths: ["backend.key"], hosts: ["api.example.com", "ingest.example.com"], value: "x" }];
		expect(storeProblems(needs, [])).toEqual(["secret tt_key (backend.key) is not in the experience's Secrets Store"]);
		expect(storeProblems(needs, [{ id: "tt_key", domain: "api.example.com" }])[0]).toContain("doesn't cover ingest.example.com");
		expect(storeProblems(needs, [{ id: "tt_key", domain: "*.example.com" }])).toEqual([]);
	});
	test("listSecrets keeps only id and domain, pages, and reports a missing scope", async () => {
		const pages = [
			{ secrets: [{ id: "a", domain: "x.test", secret: "never" }], nextPageCursor: "c1" },
			{ secrets: [{ id: "b", domain: "" }], nextPageCursor: "" },
		];
		const paths: string[] = [];
		const oc = { request: async (_m: string, path: string) => ({ status: 200, ok: true, body: pages[paths.push(path) - 1], text: "", headers: new Headers() }) } as any;
		const list = await listSecrets(oc, 9);
		expect(list.secrets).toEqual([{ id: "a", domain: "x.test" }, { id: "b", domain: "" }]);
		expect(paths[1]).toContain("cursor=c1");
		const denied = await listSecrets({ request: async () => ({ status: 403, ok: false, body: {}, text: "", headers: new Headers() }) } as any, 9);
		expect(denied.scopeMissing).toBe(true);
	});
	test("Creator Hub steps name the secret, where the value comes from and the domain, never a value", () => {
		const body = { ...baseBody(), secrets: { "backend.key": "tt_backend_key" } };
		const lines = creatorHubSteps(42, secretNeeds(body)).join("\n");
		expect(lines).toContain("tt_backend_key");
		expect(lines).toContain("domain: api.example.com");
		expect(lines).toContain("TYPETORCH_API_KEY");
		expect(lines).not.toContain(KEY);
	});
});

describe("record rules", () => {
	test("backend.key may be missing only when a secret names it; bad names and paths are refused", () => {
		const noKey = { backend: { url: "https://api.example.com" } } as SettingsBody;
		expect(bodyProblems(noKey).join()).toContain("backend.key must be");
		expect(bodyProblems({ ...noKey, secrets: { "backend.key": "tt_key" } })).toEqual([]);
		expect(bodyProblems({ ...noKey, secrets: { "backend.key": "9bad" } }).join()).toContain("secrets.backend.key must be a secret name");
		expect(bodyProblems({ ...baseBody(), secrets: { "game.x": "tt_key" } }).join()).toContain("not a token path");
	});
	test("hosts per path: backend.key covers the ingest host too; a Basin token its streams", () => {
		const body = withBackend({}, { url: "https://api.example.com", key: KEY, ingest: "https://ingest.example.com" }, {});
		expect(hostsFor(body, "backend.key")).toEqual(["api.example.com", "ingest.example.com"]);
		const basin = withBackend({}, { url: "https://api.example.com", key: KEY }, { sink: { backend: "basin", events: "https://e.ingest.cloudflare.com", recordings: "https://r.ingest.cloudflare.com", token: BASIN } });
		expect(hostsFor(basin, "analytics.token")).toEqual(["e.ingest.cloudflare.com", "r.ingest.cloudflare.com"]);
	});
	test("withBackend keeps dropped values out, follows the key's copies, and --inline-secrets writes them again", () => {
		const off = { ...baseBody(), secrets: { "backend.key": "tt_key", "fleet.token": "tt_key", "analytics.token": "tt_key" } } as SettingsBody;
		delete off.backend!.key;
		delete off.fleet!.token;
		delete (off.analytics as Record<string, unknown>).token;
		expect(inlineDropped(off).sort()).toEqual(["analytics.token", "backend.key", "fleet.token"]);
		const again = withBackend(off, { url: "https://api2.example.com", key: KEY }, {});
		expect(JSON.stringify(again)).not.toContain(KEY);
		expect(again.backend!.url).toBe("https://api2.example.com");
		expect(again.secrets).toEqual({ "backend.key": "tt_key", "fleet.token": "tt_key", "analytics.token": "tt_key" });
		expect(bodyProblems(again)).toEqual([]);
		const inline = withBackend(off, { url: "https://api.example.com", key: KEY }, { inlineSecrets: true });
		expect(inline.backend!.key).toBe(KEY);
		expect(inline.fleet!.token).toBe(KEY);
		// A Basin sink's own token is not a copy of the backend key: its mapping to the backend secret goes.
		const basin = withBackend(off, { url: "https://api.example.com", key: KEY }, { sink: { backend: "basin", events: "https://e.ingest.cloudflare.com", recordings: "https://r.ingest.cloudflare.com", token: BASIN } });
		expect(basin.secrets!["analytics.token"]).toBeUndefined();
		expect((basin.analytics as Record<string, unknown>).token).toBe(BASIN);
	});
	test("masking keeps secret names visible (they are names) and still hides the inline values", () => {
		const body = { ...baseBody(), secrets: { "backend.key": "tt_key" } } as SettingsBody;
		const masked = maskSecrets(body) as Record<string, any>;
		expect(masked.secrets).toEqual({ "backend.key": "tt_key" });
		expect(masked.backend.key).toContain("hidden");
		expect(maskSecrets(body.secrets, "secrets")).toEqual({ "backend.key": "tt_key" });
	});
	test("describeFields says where the key is, never its value", () => {
		const body = { ...baseBody(), secrets: { "backend.key": "tt_key" } } as SettingsBody;
		delete body.backend!.key;
		const text = describeFields(body).join("\n");
		expect(text).toContain("key in secret tt_key");
		expect(text).toContain("backend.key=tt_key (secret only)");
	});
});

describe("settings secrets command", () => {
	setOutputMode({ json: false, verbose: false });
	test("set names the secret for the key and its copies, keeps the inline values, prints the Creator Hub steps", async () => {
		const proj = project();
		const signer = newSigner();
		const { oc, current } = cloudWith(baseBody(), signer, [{ id: "tt_backend_key", domain: "api.example.com" }]);
		const done = await run(proj, () => settingsCommand(parseArgs(["secrets", "set", "backend.key", "tt_backend_key"], settingsFlags), { oc, signer, now: AT }));
		expect(done.error).toBeUndefined();
		const body = current();
		expect(body.secrets).toEqual({ "backend.key": "tt_backend_key", "fleet.token": "tt_backend_key", "analytics.token": "tt_backend_key" });
		expect(body.backend!.key).toBe(KEY);
		expect(done.out).toContain("Create Secret");
		expect(done.out).toContain("is in the Secrets Store");
		expect(done.out).not.toContain(KEY);
	});
	test("inline off: refused while the store lacks the secret or can't be read; then drops every inline copy", async () => {
		const proj = project();
		const signer = newSigner();
		const named = { ...baseBody(), secrets: { "backend.key": "tt_backend_key", "fleet.token": "tt_backend_key", "analytics.token": "tt_backend_key" } } as SettingsBody;
		const missing = cloudWith(named, signer, []);
		const refused = await run(proj, () => settingsCommand(parseArgs(["secrets", "inline", "off"], settingsFlags), { oc: missing.oc, signer, now: AT }));
		expect(refused.error?.message).toContain("not in the experience's Secrets Store");
		expect(missing.current().backend!.key).toBe(KEY);
		const noScope = cloudWith(named, signer, null);
		const unknown = await run(proj, () => settingsCommand(parseArgs(["secrets", "inline", "off"], settingsFlags), { oc: noScope.oc, signer, now: AT }));
		expect(unknown.error?.message).toContain("universe.secret:read");
		const ready = cloudWith(named, signer, [{ id: "tt_backend_key", domain: "*.example.com" }]);
		const off = await run(proj, () => settingsCommand(parseArgs(["secrets", "inline", "off"], settingsFlags), { oc: ready.oc, signer, now: AT }));
		expect(off.error).toBeUndefined();
		const body = ready.current();
		expect(JSON.stringify(body)).not.toContain(KEY);
		expect(JSON.stringify(ready.cloud.values.settings)).not.toContain(KEY);
		expect(body.backend!.url).toBe("https://api.example.com");
		expect(inlineDropped(body).sort()).toEqual(["analytics.token", "backend.key", "fleet.token"]);
		expect(off.out).toContain("settings #2");
		// Unsetting the only source of the key is refused until backend setup --inline-secrets writes it again.
		const unset = await run(proj, () => settingsCommand(parseArgs(["secrets", "unset", "backend.key"], settingsFlags), { oc: ready.oc, signer, now: AT }));
		expect(unset.error?.message).toContain("--inline-secrets");
		// status: names, no values.
		const status = await run(proj, () => settingsCommand(parseArgs(["secrets"], settingsFlags), { oc: ready.oc, signer, now: AT }));
		expect(status.out).toContain("tt_backend_key");
		expect(status.out).toContain("every named secret is in the Secrets Store");
	});
	test("status without a map warns that the tokens sit inline", async () => {
		const proj = project();
		const signer = newSigner();
		const { oc } = cloudWith(baseBody(), signer, []);
		const status = await run(proj, () => settingsCommand(parseArgs(["secrets", "status"], settingsFlags), { oc, signer, now: AT }));
		expect(status.out).toContain("plain text");
		expect(status.out).not.toContain(KEY);
	});
	test("unset with an inline value left: the map entry and its copies go", async () => {
		const proj = project();
		const signer = newSigner();
		const named = { ...baseBody(), secrets: { "backend.key": "tt_backend_key", "fleet.token": "tt_backend_key", "analytics.token": "tt_backend_key" } } as SettingsBody;
		const { oc, current } = cloudWith(named, signer, []);
		const done = await run(proj, () => settingsCommand(parseArgs(["secrets", "unset", "backend.key"], settingsFlags), { oc, signer, now: AT }));
		expect(done.error).toBeUndefined();
		expect(current().secrets).toBeUndefined();
		expect(current().backend!.key).toBe(KEY);
	});
});

describe("doctor", () => {
	const named = () => ({ ...baseBody(), secrets: { "backend.key": "tt_backend_key", "fleet.token": "tt_backend_key", "analytics.token": "tt_backend_key" } }) as SettingsBody;
	test("no map with inline tokens: a warning naming the paths, never the value", async () => {
		const checks = await secretsChecks(baseBody(), async () => ({ secrets: [] }), 42);
		expect(checks).toHaveLength(1);
		expect(checks[0]!.status).toBe("warn");
		expect(checks[0]!.detail).toContain("backend.key");
		expect(JSON.stringify(checks)).not.toContain(KEY);
	});
	test("a map: ok when the store has it with the right domain; fail when missing; info when unreadable", async () => {
		const ok = await secretsChecks(named(), async () => ({ secrets: [{ id: "tt_backend_key", domain: "api.example.com" }] }), 42);
		expect(ok.find((c) => c.name === "secrets")!.status).toBe("ok");
		expect(ok.find((c) => c.name === "secrets inline")!.detail).toContain("inline off");
		const missing = await secretsChecks(named(), async () => ({ secrets: [{ id: "tt_backend_key", domain: "other.example.com" }] }), 42);
		expect(missing.find((c) => c.name === "secrets")!.status).toBe("fail");
		const unknown = await secretsChecks(named(), async () => ({ scopeMissing: true }), 42);
		expect(unknown.find((c) => c.name === "secrets")!.detail).toContain("universe.secret:read");
	});
});
