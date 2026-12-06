/**
 * `typetorch serve --remote` through the serve hub: the host device store (codes, grants, migration), routing
 * (resolveTarget), the hub's gateway with two project serves, its admin API, and a serve's registration (HubLink).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICES_FILE, DeviceStore, deviceLabel, hashOf, MAX_CODES, type Grant, type ProjectRef } from "../src/serve/devices";
import { Hub, HUB_FILE, hostSecret } from "../src/serve/hub";
import { findHub, hubCall, HubLink, hubMismatch, type HubHandle } from "../src/serve/hubclient";
import { MAX_BAD_CODES, newCode, normalizeCode, normalizeUrl, PAIRING_FILE } from "../src/serve/pairing";
import type { Hello } from "../src/serve/protocol";
import { parsePlace, resolveTarget, rojoPath, type HubServe } from "../src/serve/remote";
import { ControlServer, HttpError } from "../src/serve/server";

const A: ProjectRef = { project: "alpha", universeId: 1, placeId: 2 };
const B: ProjectRef = { project: "beta", universeId: 3, placeId: 4 };
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe("host device store", () => {
	test("a code works once, ignores case and dashes, and expires; tokens are kept hashed and survive a restart", () => {
		const dir = temp("tt-dev-");
		let now = 1_000_000;
		try {
			const store = new DeviceStore(dir, () => now);
			expect(() => store.pair("ABCD", "x")).toThrow("no pairing code is active");
			const { code } = store.newCode({ grant: [A] });
			expect(code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
			const paired = store.pair(`${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`, "asset guy");
			expect(paired.grant).toEqual([A]);
			expect(store.check(paired.token)?.name).toBe("asset guy");
			expect(() => store.pair(code, "again")).toThrow("no pairing code is active");
			const saved = readFileSync(join(dir, DEVICES_FILE), "utf8");
			expect(saved).not.toContain(paired.token);
			if (process.platform !== "win32") expect(statSync(join(dir, DEVICES_FILE)).mode & 0o077).toBe(0);
			expect(new DeviceStore(dir, () => now).check(paired.token)?.grant).toEqual([A]);
			const late = store.newCode({ grant: "all" });
			now += 16 * 60_000;
			expect(() => store.pair(late.code, "late")).toThrow("no pairing code is active");
			now += 31 * 86_400_000;
			expect(store.check(paired.token)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("several codes wait at once, each with its own grant and Claude user", () => {
		const dir = temp("tt-dev-");
		try {
			const store = new DeviceStore(dir);
			const forA = store.newCode({ grant: [A], userId: 7 });
			const forAll = store.newCode({ grant: "all" });
			const forB = store.newCode({ grant: [B], userId: 8 });
			expect(store.pendingCodes()).toBe(3);
			const b = store.pair(forB.code, "laptop", 8);
			const all = store.pair(forAll.code, "desktop", 99);
			const a = store.pair(forA.code, "mac", 7);
			expect(store.check(a.token)).toMatchObject({ grant: [A], userId: 7 });
			expect(store.check(b.token)).toMatchObject({ grant: [B], userId: 8 });
			// an unbound code: whatever the device claims, it gets no Claude user
			expect(store.check(all.token)?.grant).toBe("all");
			expect(store.check(all.token)?.userId).toBeUndefined();
			for (let i = 0; i < MAX_CODES; i++) store.newCode({ grant: "all" });
			expect(() => store.newCode({ grant: "all" })).toThrow("already waiting");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("wrong codes in a row drop every waiting code; a bound code refuses another user and is spent (audit C-1)", () => {
		const dir = temp("tt-dev-");
		try {
			const store = new DeviceStore(dir);
			const one = store.newCode({ grant: "all" });
			const two = store.newCode({ grant: "all" });
			for (let i = 0; i < MAX_BAD_CODES; i++) expect(() => store.pair("WRONGWRO", "x")).toThrow();
			expect(() => store.pair(one.code, "x")).toThrow("too many wrong codes");
			expect(() => store.pair(two.code, "x")).toThrow("too many wrong codes");
			const bound = store.newCode({ grant: "all", userId: 222 });
			expect(() => store.pair(bound.code, "helper", 111)).toThrow("another Roblox user");
			expect(() => store.pair(bound.code, "helper", 222)).toThrow("no pairing code is active");
			expect(store.check(store.pair(store.newCode({ grant: "all", userId: 222 }).code, "helper", 222).token)?.userId).toBe(222);
			expect(() => store.newCode({ grant: "all", userId: -1 })).toThrow("userId");
			expect(() => store.newCode({ grant: [] as unknown as Grant })).toThrow("grant");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("with a tunnel URL a code comes as one link; the URL is remembered, the hub's live one wins", () => {
		const dir = temp("tt-dev-");
		try {
			const store = new DeviceStore(dir);
			expect(store.newCode({ grant: "all" }).link).toBeUndefined();
			const first = store.newCode({ grant: "all", url: "serve.example.com/" });
			expect(first.link).toBe(`https://serve.example.com#${first.code}`);
			const later = new DeviceStore(dir).newCode({ grant: "all" });
			expect(later.link).toBe(`https://serve.example.com#${later.code}`);
			const live = store.newCode({ grant: "all", liveUrl: "https://a-b.trycloudflare.com" });
			expect(live.link).toBe(`https://a-b.trycloudflare.com#${live.code}`);
			expect(normalizeUrl("http://127.0.0.1:34890/")).toBe("http://127.0.0.1:34890");
			expect(() => normalizeUrl("https://x.example?a=1")).toThrow("just the tunnel");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("grants are edited and devices revoked by id or unique name", () => {
		const dir = temp("tt-dev-");
		try {
			const store = new DeviceStore(dir);
			const one = store.pair(store.newCode({ grant: [A] }).code, "twin");
			const two = store.pair(store.newCode({ grant: [A] }).code, "twin");
			const [d1, d2] = store.list();
			expect(d1.id).toBe(hashOf(one.token).slice(0, 6));
			expect(d1.label).toBe(deviceLabel("twin", hashOf(one.token)));
			expect(JSON.stringify(store.list())).not.toContain(hashOf(one.token));
			expect(() => store.setGrant("twin", "all")).toThrow("2 devices are called");
			expect(store.setGrant(d2.id, [A, B]).grant).toEqual([A, B]);
			expect(store.setGrant(`twin#${d1.id}`, "all").grant).toBe("all");
			expect(store.check(two.token)?.grant).toEqual([A, B]);
			expect(() => store.setGrant("nobody", "all")).toThrow("no paired device");
			expect(store.revoke(d1.id)).toBe(1);
			expect(store.check(one.token)).toBeUndefined();
			expect(store.revoke()).toBe(1);
			expect(store.list()).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("old per-project devices move in once: their tokens keep working, granted that project", () => {
		const dir = temp("tt-dev-");
		try {
			const store = new DeviceStore(dir);
			const token = "t".repeat(43);
			const legacy = {
				url: "https://serve.example.com",
				devices: [
					{ name: "old studio", userId: 8, hash: hashOf(token), createdAt: "2026-11-30T00:00:00.000Z", expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
					{ name: "expired", hash: hashOf("e".repeat(43)), createdAt: "2026-10-01T00:00:00.000Z", expiresAt: "2026-10-31T00:00:00.000Z" },
				],
			};
			expect(store.migrate(A, legacy)).toBe(1);
			expect(store.check(token)).toMatchObject({ name: "old studio", userId: 8, grant: [A] });
			expect(store.check("e".repeat(43))).toBeUndefined();
			expect(store.url).toBe("https://serve.example.com");
			// the same device paired in another project too: one device, both projects
			expect(store.migrate(B, legacy)).toBe(0);
			expect(store.check(token)?.grant).toEqual([A, B]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("paths and places", () => {
		expect(newCode(() => Buffer.from([0, 1, 30, 31, 62, 200, 255, 7]))).toHaveLength(8);
		expect(normalizeCode(" ab-cd ef ")).toBe("ABCDEF");
		const t = "abcdefghijklmnopqrstuvwxyz";
		expect(rojoPath(`/r/${t}/api/read/1,2`)).toEqual({ token: t, path: "/api/read/1,2", route: "read" });
		expect(rojoPath(`/r/${t}/p/1-2/api/socket/0`)).toEqual({ token: t, place: { universeId: 1, placeId: 2 }, path: "/api/socket/0", route: "socket" });
		expect(rojoPath("/r/short/api/read")).toBeUndefined();
		expect(rojoPath(`/r/${t}/p/1/api/rojo`)).toBeUndefined();
		expect(parsePlace(undefined)).toBeUndefined();
		expect(parsePlace("1/2")).toEqual({ universeId: 1, placeId: 2 });
		expect(parsePlace("1-2")).toBe("bad");
		expect(parsePlace("0/2")).toBe("bad");
	});
});

describe("routing (resolveTarget)", () => {
	const serve = (ref: ProjectRef, id = ref.project): HubServe => ({ ...ref, id, root: `/games/${ref.project}`, controlPort: 1, rojoPort: 0, pid: 1, forwardSecret: "s", seenAt: 0 });
	const A2: ProjectRef = { project: "alpha-lobby", universeId: 1, placeId: 5 };
	const ok = (r: ReturnType<typeof resolveTarget>) => ("serve" in r ? r.serve.project : r.status);

	test("the exact place first, then the experience's only serve", () => {
		expect(ok(resolveTarget([serve(A), serve(B)], "all", { universeId: 1, placeId: 2 }))).toBe("alpha");
		expect(ok(resolveTarget([serve(A), serve(B)], "all", { universeId: 1, placeId: 99 }))).toBe("alpha");
		expect(ok(resolveTarget([serve(A), serve(A2)], "all", { universeId: 1, placeId: 5 }))).toBe("alpha-lobby");
		expect(ok(resolveTarget([serve(A), serve(A2)], "all", { universeId: 1, placeId: 99 }))).toBe(404);
		expect(ok(resolveTarget([serve(B)], "all", { universeId: 1, placeId: 2 }))).toBe(404);
	});

	test("an ungranted project is 403 whether or not it runs; a granted one that isn't running is 404", () => {
		expect(ok(resolveTarget([serve(A), serve(B)], [A], { universeId: 3, placeId: 4 }))).toBe(403);
		expect(ok(resolveTarget([serve(A)], [A], { universeId: 3, placeId: 4 }))).toBe(403);
		expect(ok(resolveTarget([], [A], { universeId: 3, placeId: 4 }))).toBe(403);
		expect(ok(resolveTarget([], [A], { universeId: 1, placeId: 2 }))).toBe(404);
		// granted the lobby only: the experience's other place is still refused, running or not
		expect(ok(resolveTarget([serve(A)], [A2], { universeId: 1, placeId: 2 }))).toBe(403);
		expect(ok(resolveTarget([], [A2], { universeId: 1, placeId: 2 }))).toBe(403);
		expect(ok(resolveTarget([serve(A2)], [A2], { universeId: 1, placeId: 2 }))).toBe("alpha-lobby");
		// granted 1/2 only, while the experience's only running serve is the lobby: nothing it may use runs
		expect(ok(resolveTarget([serve(A2)], [A], { universeId: 1, placeId: 2 }))).toBe(404);
	});

	test("an old plugin (no place) gets the one running serve its grant allows", () => {
		expect(ok(resolveTarget([serve(A), serve(B)], [B]))).toBe("beta");
		expect(ok(resolveTarget([serve(A)], [B]))).toBe(404);
		expect(ok(resolveTarget([serve(A), serve(B)], "all"))).toBe(409);
		expect(ok(resolveTarget([], "all"))).toBe(404);
	});
});

const hello = (ref: ProjectRef, rojoPort = 0) => (): Hello => ({
	app: "typetorch-serve",
	api: 1,
	project: ref.project,
	universeId: ref.universeId,
	placeId: ref.placeId,
	rojoPort,
	projectFile: "studio.project.json",
	pid: process.pid,
	startedAt: "2026-12-06T00:00:00.000Z",
});

describe("serve hub", () => {
	const dir = temp("tt-hub-");
	const hub = new Hub({ dir, port: 0, tunnel: { url: "https://serve.example.com" }, idleMinutes: 0, log: () => {} });
	const secretA = "a".repeat(43);
	const secretB = "b".repeat(43);
	const status = (ref: ProjectRef) => () => ({
		hello: hello(ref)(),
		children: [],
		compile: { state: "idle" as const, errors: [] },
		remote: { port: 1, tunnel: "own" as const, url: "https://serve.example.com", link: "https://serve.example.com#ABCDEFGH", linkExpiresAt: "2026-12-07T00:00:00.000Z" },
	});
	const controlA = new ControlServer({ hello: hello(A), status: status(A), stop: () => {}, restart: async () => false, hubSecret: () => secretA });
	const controlB = new ControlServer({ hello: hello(B), status: status(B), stop: () => {}, restart: async () => false, hubSecret: () => secretB });
	const rojoHits: string[] = [];
	// A stand-in for alpha's rojo serve: answers HTTP, and echoes on an upgraded socket.
	const rojo: Server = createHttpServer((req, res) => {
		rojoHits.push(`${req.method} ${req.url} host=${req.headers.host} auth=${req.headers.authorization ?? ""}`);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ rojo: req.url }));
	});
	rojo.on("upgrade", (req, socket) => {
		rojoHits.push(`UPGRADE ${req.url}`);
		// like Rojo for a request it doesn't upgrade: plain HTTP, the connection kept open for more requests
		if (req.url === "/api/socket/plain") {
			socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
			return void socket.on("data", (data) => rojoHits.push(`SMUGGLED ${data}`));
		}
		socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
		socket.on("data", (data) => socket.write(data));
	});
	let base = "";
	let admin: HubHandle;
	let portA = 0;
	let portB = 0;
	let rojoPort = 0;
	let onlyA = "";
	let everything = "";
	const register = (ref: ProjectRef, id: string, controlPort: number, forwardSecret: string, rojo = 0) =>
		hubCall(admin, "POST", "/hub/register", { ...ref, id, root: `/games/${ref.project}`, controlPort, rojoPort: rojo, pid: process.pid, forwardSecret });

	beforeAll(async () => {
		await hub.start();
		base = `http://127.0.0.1:${hub.port}`;
		admin = { info: hub.info(), secret: hostSecret(dir) };
		portA = await controlA.listen([46890, 46891, 46892]);
		portB = await controlB.listen([46893, 46894, 46895]);
		await new Promise<void>((done) => rojo.listen(0, "127.0.0.1", done));
		rojoPort = (rojo.address() as { port: number }).port;
		await register(A, "serve-alpha", portA, secretA, rojoPort);
		await register(B, "serve-beta", portB, secretB);
	});
	afterAll(async () => {
		await hub.stop();
		await controlA.close();
		await controlB.close();
		rojo.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const remote = (path: string, init: RequestInit & { place?: ProjectRef } = {}, bearer?: string) =>
		fetch(base + path, {
			...init,
			headers: {
				"x-typetorch": "1",
				"content-type": "application/json",
				...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
				...(init.place ? { "x-typetorch-place": `${init.place.universeId}/${init.place.placeId}` } : {}),
				...((init.headers as Record<string, string>) ?? {}),
			},
		});
	const pairWith = async (body: Record<string, unknown>, name: string) => {
		const { code } = await hubCall<{ code: string; link?: string }>(admin, "POST", "/hub/code", body);
		const res = await remote("/tt/pair", { method: "POST", body: JSON.stringify({ code, name }) });
		expect(res.status).toBe(200);
		return ((await res.json()) as { token: string }).token;
	};

	test("the hub file names the admin port; the secret is 0600; findHub checks pid and protocol", async () => {
		const file = JSON.parse(readFileSync(join(dir, HUB_FILE), "utf8"));
		expect(file).toMatchObject({ app: "typetorch-hub", v: 1, pid: process.pid, port: hub.port, adminPort: hub.adminPort, tunnel: "own", url: "https://serve.example.com" });
		if (process.platform !== "win32") expect(statSync(join(dir, "serve-hub.secret")).mode & 0o077).toBe(0);
		expect((await findHub(dir))?.status.serves.map((s) => s.project)).toEqual(["alpha", "beta"]);
		expect(hubMismatch(hub.info(), hub.port, { url: "serve.example.com/" })).toBeUndefined();
		expect(hubMismatch(hub.info(), hub.port, "quick")).toContain("is ignored");
	});

	test("the admin API needs the host secret and a loopback Host; the public port has none of it", async () => {
		const adminUrl = `http://127.0.0.1:${hub.adminPort}/hub/status`;
		expect((await fetch(adminUrl)).status).toBe(401);
		expect((await fetch(adminUrl, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
		expect((await fetch(adminUrl, { headers: { authorization: `Bearer ${admin.secret}`, host: "evil.example" } })).status).toBe(403);
		expect((await fetch(adminUrl, { headers: { authorization: `Bearer ${admin.secret}`, origin: "https://evil.example" } })).status).toBe(403);
		expect((await fetch(`${base}/hub/status`, { headers: { authorization: `Bearer ${admin.secret}` } })).status).toBe(404);
		expect((await fetch(`${base}/hub/code`, { method: "POST", headers: { authorization: `Bearer ${admin.secret}` }, body: "{}" })).status).toBe(404);
	});

	test("a second serve for the same place is refused, unless the first one's process is gone", async () => {
		await expect(register(A, "serve-alpha-2", portA, secretA)).rejects.toThrow("another serve already runs for alpha");
		const dead = { project: "gamma", universeId: 5, placeId: 6 };
		await hubCall(admin, "POST", "/hub/register", { ...dead, id: "serve-gamma-1", root: "/g", controlPort: portB, pid: 2 ** 22 + 12345, forwardSecret: secretB });
		await hubCall(admin, "POST", "/hub/register", { ...dead, id: "serve-gamma-2", root: "/g", controlPort: portB, pid: process.pid, forwardSecret: secretB });
		expect(hub.live().filter((s) => s.project === "gamma").map((s) => s.id)).toEqual(["serve-gamma-2"]);
		await hubCall(admin, "POST", "/hub/unregister", { id: "serve-gamma-2" });
	});

	test("/tt/ping answers without a token; nothing else does", async () => {
		const res = await fetch(`${base}/tt/ping`);
		expect(await res.json()).toEqual({ app: "typetorch-remote" });
		expect((await remote("/tt/hello")).status).toBe(401);
		expect((await remote("/tt/hello", {}, "x".repeat(43))).status).toBe(401);
		expect((await remote("/tt/hub", {}, "x".repeat(43))).status).toBe(401);
		expect((await remote("/tt/pair", { method: "POST", body: JSON.stringify({ code: "NOPE", name: "x" }) })).status).toBe(403);
		expect((await remote("/tt/hello", { headers: { origin: "https://evil.example" } }, "x".repeat(43))).status).toBe(403);
	});

	test("a device granted one project reaches it, by place or (old plugin) without one; never the other", async () => {
		onlyA = await pairWith({ grant: [A] }, "asset guy");
		expect(((await (await remote("/tt/hello", { place: A }, onlyA)).json()) as Hello).project).toBe("alpha");
		expect(((await (await remote("/tt/hello", {}, onlyA)).json()) as Hello).project).toBe("alpha");
		const refused = await remote("/tt/hello", { place: B }, onlyA);
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toContain("isn't allowed");
		expect((await remote("/tt/hello", { place: { project: "x", universeId: 9, placeId: 9 } }, onlyA)).status).toBe(403);
		expect((await remote("/tt/hello", { headers: { "x-typetorch-place": "nope" } }, onlyA)).status).toBe(400);
		expect(await (await remote("/tt/hub", {}, onlyA)).json()).toEqual({ app: "typetorch-hub", device: { name: "asset guy", label: expect.stringMatching(/^asset guy#[0-9a-f]{6}$/) }, projects: [A] });
	});

	test("a device granted all picks by place; without one it's told to update its plugin", async () => {
		everything = await pairWith({ grant: "all" }, "lead");
		expect(((await (await remote("/tt/hello", { place: B }, everything)).json()) as Hello).project).toBe("beta");
		// another place of beta's experience: its only serve
		expect(((await (await remote("/tt/hello", { place: { ...B, placeId: 77 } }, everything)).json()) as Hello).project).toBe("beta");
		const old = await remote("/tt/hello", {}, everything);
		expect(old.status).toBe(409);
		expect(((await old.json()) as { error: string }).error).toContain("update the TypeTorch Studio plugin");
		expect((((await (await remote("/tt/hub", {}, everything)).json()) as { projects: ProjectRef[] }).projects)).toEqual([A, B]);
		const none = await remote("/tt/hello", { place: { project: "x", universeId: 9, placeId: 9 } }, everything);
		expect(none.status).toBe(404);
		expect(((await none.json()) as { error: string }).error).toBe("no serve running for experience 9 place 9: start `typetorch serve --remote` in that game's repo on the owner's PC");
	});

	test("several devices at once, each in its own project", async () => {
		const onlyB = await pairWith({ grant: [B] }, "artist");
		const results = await Promise.all([
			...Array.from({ length: 5 }, () => remote("/tt/hello", { place: A }, onlyA)),
			...Array.from({ length: 5 }, () => remote("/tt/hello", { place: B }, onlyB)),
			...Array.from({ length: 5 }, () => remote("/tt/hello", { place: B }, everything)),
		]);
		const projects = await Promise.all(results.map(async (r) => ((await r.json()) as Hello).project));
		expect(projects).toEqual([...Array(5).fill("alpha"), ...Array(10).fill("beta")]);
	});

	test("a remote Studio can sync and report, not stop serve or drive Studios; its ids are its own; spoofed hub headers don't help", async () => {
		for (const [method, path] of [["POST", "/tt/stop"], ["POST", "/tt/restart"], ["POST", "/tt/command"], ["GET", "/tt/logs"], ["POST", "/tt/remote/code"]]) {
			expect((await remote(path, { method, place: A, body: method === "POST" ? "{}" : undefined }, onlyA)).status).toBe(403);
		}
		const studio = { id: "local-1", mode: "edit", placeId: 2, gameId: 1, placeName: "Game" };
		const spoof = { "x-typetorch-hub": secretA, "x-typetorch-device": "owner#000000", "x-typetorch-user": "1" };
		expect((await remote("/tt/plugin/hello", { method: "POST", place: A, body: JSON.stringify(studio), headers: spoof }, onlyA)).status).toBe(200);
		const studios = controlA.studioList();
		expect(studios).toHaveLength(1);
		expect(studios[0].id).toMatch(/^remote\/asset guy#[0-9a-f]{6}\/local-1$/);
		expect(controlB.studioList()).toHaveLength(0);
		expect((await remote("/tt/plugin/state", { method: "POST", place: A, body: JSON.stringify({ id: "local-1", status: "connected" }) }, onlyA)).status).toBe(200);
		expect(controlA.studioList()[0].sync.status).toBe("connected");
		await expect(controlA.command("play")).rejects.toBeInstanceOf(HttpError);
	});

	test("the control port refuses a wrong or unexpected hub header instead of treating it as local", async () => {
		const direct = (port: number, headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/tt/logs`, { headers: { "x-typetorch": "1", ...headers } });
		expect((await direct(portA, {})).status).toBe(200);
		expect((await direct(portA, { "x-typetorch-hub": secretB, "x-typetorch-device": "x#000000" })).status).toBe(403);
		expect((await direct(portA, { "x-typetorch-hub": secretA, "x-typetorch-device": "x#000000" })).status).toBe(403); // remote: no /tt/logs
		expect((await direct(portA, { "x-typetorch-hub": secretA })).status).toBe(403); // no device label
		const noHub = new ControlServer({ hello: hello(A), status: status(A), stop: () => {}, restart: async () => false });
		const port = await noHub.listen([46896, 46897]);
		try {
			expect((await direct(port, { "x-typetorch-hub": "", "x-typetorch-device": "x#000000" })).status).toBe(403);
		} finally {
			await noHub.close();
		}
	});

	test("the pairing link in serve's status is for the owner only", async () => {
		const seen = (await (await remote("/tt/status", { place: A }, onlyA)).json()) as { remote: { url?: string; link?: string; linkExpiresAt?: string } };
		expect(seen.remote.url).toBe("https://serve.example.com");
		expect(seen.remote.link).toBeUndefined();
		expect(seen.remote.linkExpiresAt).toBeUndefined();
	});

	test("Rojo is proxied read-only, by place in the path or (old plugin) without; grants apply", async () => {
		const ok = await fetch(`${base}/r/${onlyA}/p/1-2/api/rojo`, { headers: { authorization: "Bearer leak" } });
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ rojo: "/api/rojo" });
		expect(rojoHits.at(-1)).toBe(`GET /api/rojo host=localhost:${rojoPort} auth=`);
		expect((await fetch(`${base}/r/${onlyA}/api/read/1,2`)).status).toBe(200);
		expect((await fetch(`${base}/r/${onlyA}/p/3-4/api/rojo`)).status).toBe(403);
		// beta runs no Rojo
		expect((await fetch(`${base}/r/${everything}/p/3-4/api/rojo`)).status).toBe(503);
		expect((await fetch(`${base}/r/${onlyA}/p/1-2/api/write`, { method: "POST", body: "{}" })).status).toBe(403);
		expect((await fetch(`${base}/r/${onlyA}/api/open/1`, { method: "POST" })).status).toBe(403);
		expect((await fetch(`${base}/r/${"y".repeat(43)}/api/rojo`)).status).toBe(401);
	});

	test("Rojo's WebSocket is joined through, and refused without a token or a grant", async () => {
		const exchange = (path: string) =>
			new Promise<string>((done) => {
				const socket = connect(hub.port, "127.0.0.1", () => {
					socket.write(`GET ${path} HTTP/1.1\r\nHost: tunnel.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
				});
				let text = "";
				socket.on("data", (data) => {
					text += data.toString();
					if (text.includes("\r\n\r\n") && !text.includes("ping") && text.startsWith("HTTP/1.1 101")) socket.write("ping");
					if (text.includes("ping") || !text.startsWith("HTTP/1.1 101")) {
						socket.destroy();
						done(text);
					}
				});
				socket.on("close", () => done(text));
			});
		const answer = await exchange(`/r/${onlyA}/p/1-2/api/socket/0`);
		expect(answer.startsWith("HTTP/1.1 101")).toBe(true);
		expect(answer).toContain("ping");
		expect(rojoHits).toContain("UPGRADE /api/socket/0");
		expect((await exchange(`/r/${"z".repeat(43)}/api/socket/0`)).startsWith("HTTP/1.1 401")).toBe(true);
		expect((await exchange(`/r/${onlyA}/p/3-4/api/socket/0`)).startsWith("HTTP/1.1 403")).toBe(true);
		expect((await exchange(`/r/${onlyA}/api/write`)).startsWith("HTTP/1.1 403")).toBe(true);
		expect((await exchange(`/tt/claude/stream`)).startsWith("HTTP/1.1 401")).toBe(true);
	});

	/** Opens a raw upgrade; resolves with the socket once the first bytes are back. */
	const raw = (first: string) =>
		new Promise<{ text: string; socket: ReturnType<typeof connect>; closed: Promise<void> }>((done) => {
			const socket = connect(hub.port, "127.0.0.1", () => socket.write(`${first}\r\nHost: tunnel.example\r\nConnection: Upgrade\r\n\r\n`));
			const closed = new Promise<void>((end) => socket.on("close", () => end()));
			socket.on("error", () => {});
			socket.once("data", (data) => done({ text: data.toString(), socket, closed }));
		});

	test("only a WebSocket upgrade Rojo accepts is joined: never a plain connection to Rojo's port", async () => {
		const path = `/r/${onlyA}/p/1-2/api/socket`;
		expect((await raw(`POST ${path}/0 HTTP/1.1\r\nUpgrade: websocket`)).text).toStartWith("HTTP/1.1 400");
		expect((await raw(`GET ${path}/0 HTTP/1.1\r\nUpgrade: h2c`)).text).toStartWith("HTTP/1.1 400");
		const plain = await raw(`GET ${path}/plain HTTP/1.1\r\nUpgrade: websocket`);
		expect(plain.text).toStartWith("HTTP/1.1 502");
		plain.socket.write("POST /api/write HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
		await plain.closed;
		expect(rojoHits.filter((hit) => hit.startsWith("SMUGGLED") || hit.startsWith("POST /api/write"))).toEqual([]);
	}, 5000);

	test("a narrower grant or a revoke ends the device's open sockets, not another device's", async () => {
		const pair = async (name: string) => {
			const { code } = await hubCall<{ code: string }>(admin, "POST", "/hub/code", { grant: "all" });
			return ((await (await fetch(`${base}/tt/pair`, { method: "POST", body: JSON.stringify({ code, name }) })).json()) as { token: string }).token;
		};
		const open = async (token: string) => {
			const answer = await raw(`GET /r/${token}/p/1-2/api/socket/0 HTTP/1.1\r\nUpgrade: websocket`);
			expect(answer.text).toStartWith("HTTP/1.1 101");
			return answer;
		};
		const narrowed = await open(await pair("narrowed"));
		const revoked = await open(await pair("revoked"));
		const kept = await open(onlyA);
		await hubCall(admin, "POST", "/hub/grant", { device: "narrowed", grant: [B] });
		await narrowed.closed;
		expect(revoked.socket.destroyed).toBe(false);
		await hubCall(admin, "POST", "/hub/revoke", { device: "revoked" });
		await revoked.closed;
		await hubCall(admin, "POST", "/hub/revoke", { device: "narrowed" });
		expect(kept.socket.destroyed).toBe(false);
		kept.socket.destroy();
	}, 5000);

	test("devices and grants through the admin API; a new grant applies at once", async () => {
		const { devices } = await hubCall<{ devices: { id: string; name: string; grant: Grant }[] }>(admin, "GET", "/hub/devices");
		const guy = devices.find((d) => d.name === "asset guy")!;
		expect(guy.grant).toEqual([A]);
		await hubCall(admin, "POST", "/hub/grant", { device: guy.id, grant: [B] });
		expect((await remote("/tt/hello", { place: A }, onlyA)).status).toBe(403);
		expect(((await (await remote("/tt/hello", {}, onlyA)).json()) as Hello).project).toBe("beta");
		expect(await hubCall<{ revoked: number }>(admin, "POST", "/hub/revoke", { device: guy.id })).toEqual({ revoked: 1 });
		expect((await remote("/tt/hello", {}, onlyA)).status).toBe(401);
	});

	test("a serve that leaves is gone for its devices", async () => {
		await hubCall(admin, "POST", "/hub/unregister", { id: "serve-beta" });
		expect((await remote("/tt/hello", { place: B }, everything)).status).toBe(404);
		expect(((await (await remote("/tt/hello", {}, everything)).json()) as Hello).project).toBe("alpha");
		await register(B, "serve-beta", portB, secretB);
	});
});

describe("a serve's registration (HubLink)", () => {
	test("registers, moves the old per-project devices in once, follows a restarted hub, and leaves on stop", async () => {
		const dir = temp("tt-link-hub-");
		const root = temp("tt-link-game-");
		const token = "k".repeat(43);
		mkdirSync(join(root, ".typetorch"), { recursive: true });
		writeFileSync(
			join(root, PAIRING_FILE),
			JSON.stringify({ v: 1, url: "https://old.example.com", devices: [{ name: "old studio", hash: hashOf(token), createdAt: "2026-12-01T00:00:00.000Z", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }] }),
		);
		let hub = new Hub({ dir, port: 0, tunnel: "none", idleMinutes: 0, log: () => {} });
		await hub.start();
		const control = new ControlServer({ hello: hello(A), status: () => ({ hello: hello(A)(), children: [], compile: { state: "idle", errors: [] } }), stop: () => {}, restart: async () => false, hubSecret: () => link.forwardSecret });
		const controlPort = await control.listen([46898, 46899]);
		const seen: string[] = [];
		const link: HubLink = new HubLink({
			ensure: async () => ({ info: hub.info(), secret: hostSecret(dir) }),
			registration: () => ({ ...A, root, controlPort, rojoPort: 0, pid: process.pid }),
			log: (_, text) => seen.push(text),
			onHub: () => {},
			intervalMs: 50,
		});
		try {
			await link.start();
			expect(existsSync(join(root, PAIRING_FILE))).toBe(false);
			expect(existsSync(join(root, `${PAIRING_FILE}.migrated`))).toBe(true);
			expect(hub.store.check(token)).toMatchObject({ name: "old studio", grant: [A] });
			expect(hub.store.url).toBe("https://old.example.com");
			const res = await fetch(`http://127.0.0.1:${hub.port}/tt/hello`, { headers: { "x-typetorch": "1", authorization: `Bearer ${token}` } });
			expect(((await res.json()) as Hello).project).toBe("alpha");
			// the hub restarts (a new process): the next heartbeat finds the new one and registers again
			await hub.stop();
			hub = new Hub({ dir, port: 0, tunnel: "none", idleMinutes: 0, log: () => {} });
			await hub.start();
			for (let i = 0; i < 60 && hub.live().length === 0; i++) await new Promise((done) => setTimeout(done, 50));
			expect(hub.live().map((s) => s.project)).toEqual(["alpha"]);
			expect(hub.store.check(token)?.grant).toEqual([A]);
			await link.stop();
			expect(hub.live()).toEqual([]);
		} finally {
			await link.stop();
			await hub.stop();
			await control.close();
			rmSync(dir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an idle hub stops by itself", async () => {
		const dir = temp("tt-idle-hub-");
		let now = 0;
		const hub = new Hub({ dir, port: 0, tunnel: "none", idleMinutes: 0.001, log: () => {}, now: () => now });
		try {
			await hub.start();
			now = 10_000;
			await Promise.race([hub.stopped, new Promise((_, fail) => setTimeout(() => fail(new Error("still running")), 3000))]);
			expect(existsSync(join(dir, HUB_FILE))).toBe(false);
		} finally {
			await hub.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
