/**
 * A fake of the game's DataStore "TypeTorch" behind Open Cloud, for tests: the v2 entry reads (`heads`, `deployments`,
 * `seq`; seqstore.ts), the v2 `seq:increment` (the shared counter), and the v1 read-merge-write (`durablehead.ts`,
 * `settings.ts`) with `roblox-entry-version`, `matchVersion` and `exclusiveCreate`. No network: it answers the paths it
 * knows and hands everything else to `next`.
 */
export interface FakeDataStore {
	/** The stored values by key (edit them between calls to play a server or another deployer). */
	values: Record<string, unknown>;
	/** Versions by key (bumped on every write). */
	versions: Record<string, number>;
	/** Writes that went through, in order. */
	writes: { key: string; value: unknown }[];
	/** Status for every request to a key (403: a key without the DataStore scopes; 500: an outage). */
	fail?: Record<string, number>;
	/** Runs before a v1 write is applied (play a concurrent writer: change `values` here). */
	beforeWrite?: (key: string) => void;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export function fakeDataStore(values: Record<string, unknown> = {}, universeId = 42): FakeDataStore & { handle: (url: URL, method: string, body: string | undefined) => Response | undefined } {
	const store: FakeDataStore = { values: { ...values }, versions: {}, writes: [] };
	const v2 = `/cloud/v2/universes/${universeId}/data-stores/TypeTorch/entries/`;
	const v1 = `/datastores/v1/universes/${universeId}/standard-datastores/datastore/entries/entry`;
	const handle = (url: URL, method: string, body: string | undefined): Response | undefined => {
		if (url.pathname.startsWith(v2)) {
			const rest = decodeURIComponent(url.pathname.slice(v2.length));
			const key = rest.replace(/:increment$/, "");
			if (store.fail?.[key]) return json(store.fail[key], { message: "fake failure" });
			if (method === "POST" && rest.endsWith(":increment")) {
				const amount = Number(JSON.parse(body ?? "{}").amount ?? 1);
				const next = (typeof store.values[key] === "number" ? (store.values[key] as number) : 0) + amount;
				store.values[key] = next;
				store.versions[key] = (store.versions[key] ?? 0) + 1;
				return json(200, { id: key, value: next });
			}
			if (method === "GET") return key in store.values ? json(200, { id: key, value: store.values[key] }) : json(404, { code: 5, message: "NOT_FOUND" });
			return undefined;
		}
		if (url.pathname === v1) {
			const key = url.searchParams.get("entryKey") ?? "";
			if (store.fail?.[key]) return json(store.fail[key], { message: "fake failure" });
			if (method === "GET") {
				if (!(key in store.values)) return json(404, { error: "NOT_FOUND" });
				return json(200, store.values[key], { "roblox-entry-version": String(store.versions[key] ?? 1) });
			}
			if (method === "POST") {
				store.beforeWrite?.(key);
				const exists = key in store.values;
				if (url.searchParams.get("exclusiveCreate") === "true" && exists) return json(409, { error: "exists" });
				const match = url.searchParams.get("matchVersion");
				if (match !== null && (!exists || String(store.versions[key] ?? 1) !== match)) return json(412, { error: "version mismatch" });
				const value = JSON.parse(body ?? "null");
				store.values[key] = value;
				store.versions[key] = (store.versions[key] ?? 1) + 1;
				store.writes.push({ key, value });
				return json(200, { version: String(store.versions[key]) });
			}
		}
		return undefined;
	};
	return Object.assign(store, { handle });
}
