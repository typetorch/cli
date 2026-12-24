/**
 * Infrastructure as code (`typetorch infra plan / apply`): typetorch.json "infra" declares the experience's developer
 * products, game passes, badges, localization entries and notification strings; `plan` diffs that against Roblox's live
 * state (read-only), `apply` creates and updates, and `--prune` retires what the lockfile manages but the config no
 * longer has. The ids live in typetorch.infra.lock.json (commit it: the game and every teammate share them).
 *
 * Endpoints (Roblox's openapi.json, December 2026; checked against the live API on the TypeTorch test universe):
 *   products  GET  /developer-products/v2/universes/{u}/developer-products/creator      developer-product:read
 *             POST /developer-products/v2/universes/{u}/developer-products              developer-product:write (multipart)
 *             PATCH /developer-products/v2/universes/{u}/developer-products/{id}        developer-product:write (multipart)
 *   passes    GET  /game-passes/v1/universes/{u}/game-passes/creator                    game-pass:read
 *             POST /game-passes/v1/universes/{u}/game-passes                            game-pass:write (multipart)
 *             PATCH /game-passes/v1/universes/{u}/game-passes/{id}                      game-pass:write (multipart)
 *   badges    GET  badges.roblox.com/v1/universes/{u}/badges, /free-badges-quota        public (no key)
 *             POST /legacy-badges/v1/universes/{u}/badges                               legacy-universe.badge:manage-and-spend-robux
 *             PATCH /legacy-badges/v1/badges/{id}                                       legacy-universe.badge:write
 *   localization  POST /legacy-localization-tables/v1/autolocalization/games/{u}/autolocalizationtable (get or create; apply only)
 *             GET  /legacy-localization-tables/v1/localization-table/tables/{t}/entries legacy-universe:manage
 *             PATCH /legacy-localization-tables/v1/localization-table/tables/{t}        legacy-universe:manage
 *   notification strings  GET /notifications/v1/developer-configuration/experience-notifications-list,
 *             POST .../create-notification, .../update-notification, .../archive-notification
 *             (universe.notification-string:read/write; Experimental, marked first-party OAuth only in the spec, but
 *             list and create both work with an API key: proven on the test universe 2026-12-24)
 *
 * What no API does, so infra never claims it: delete a developer product or game pass (prune takes it off sale), delete
 * a badge (prune disables it), configure matchmaking (every config route is first-party OAuth only). A badge past the
 * universe's free daily quota costs Robux: apply refuses it (expectedCost is always 0) and says to create it by hand.
 *
 * Branches: Roblox's products are universe-wide, so a branch can't change the price players on another branch pay. A
 * per-branch override ("branches": { "dev": { "price": 5 } }) is a separate product or pass, created when you plan or
 * apply with --branch dev and recorded in the lockfile as "<key>@dev"; the game reads its id from the lockfile.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./json.ts";
import { branchNameError } from "./naming.ts";
import { ApiError, type OpenCloud } from "./opencloud.ts";

export const INFRA_LOCK_FILE = "typetorch.infra.lock.json";
/** A resource key in typetorch.json (also the lockfile's key, with "@<branch>" for a branch variant). */
export const INFRA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
export const NOTIFICATION_TEXT_MAX = 99;

// Config ---------------------------------------------------------------------------------------------------------------

export interface SaleOverride {
	name?: string;
	description?: string;
	price?: number;
	forSale?: boolean;
}

export interface SaleSpec {
	name: string;
	description?: string;
	/** Robux; unset: left as it is (a new item has no price). */
	price?: number;
	/** Default: true when a price is set, else false. */
	forSale?: boolean;
	branches?: Record<string, SaleOverride>;
}

export interface BadgeSpec {
	name: string;
	description?: string;
	/** Default true. */
	enabled?: boolean;
}

export interface LocalizationEntrySpec {
	source: string;
	context?: string;
	/** locale (e.g. "tr", "es-es") -> text. */
	translations?: Record<string, string>;
}

export interface InfraConfig {
	products?: Record<string, SaleSpec>;
	passes?: Record<string, SaleSpec>;
	badges?: Record<string, BadgeSpec>;
	localization?: { tableId?: string; entries: Record<string, LocalizationEntrySpec> };
	/** Notification strings (the templates `notifications.kinds.*.template` names by id). */
	notifications?: Record<string, { name?: string; content: string }>;
}

const TOP_KEYS = ["products", "passes", "badges", "localization", "notifications"];
const SALE_KEYS = ["name", "description", "price", "forSale", "branches"];
const OVERRIDE_KEYS = ["name", "description", "price", "forSale"];
const BADGE_KEYS = ["name", "description", "enabled"];
const ENTRY_KEYS = ["source", "context", "translations"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates typetorch.json "infra" like the rest of config.ts: every problem, unknown fields refused. */
export function validateInfra(raw: unknown): { infra?: InfraConfig; errors: string[] } {
	const errors: string[] = [];
	const at = (path: string) => `"infra${path}"`;
	if (!isRecord(raw)) return { errors: [`${at("")} must be an object like { "products": { "coins_100": { "name": "100 Coins", "price": 25 } } }`] };
	for (const key of Object.keys(raw)) {
		if (key === "matchmaking") errors.push(`${at(".matchmaking")}: Roblox's matchmaking configuration API is first-party OAuth only (no API key or third-party app can use it); set it in Creator Hub`);
		else if (!TOP_KEYS.includes(key)) errors.push(`${at(`.${key}`)} is not a setting (${TOP_KEYS.join(", ")})`);
	}
	const unknown = (value: Record<string, unknown>, allowed: string[], path: string) => {
		for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${at(`${path}.${key}`)} is not a setting (${allowed.join(", ")})`);
	};
	const text = (value: unknown, path: string, required: boolean, max = 1000) => {
		if (value === undefined && !required) return;
		if (typeof value !== "string" || (required && value.trim() === "") || value.length > max) errors.push(`${at(path)} must be ${required ? "a non-empty" : "a"} string of at most ${max} characters`);
	};
	const price = (value: unknown, path: string) => {
		if (value !== undefined && !(Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000_000)) errors.push(`${at(path)} must be a whole number of Robux (0 or more)`);
	};
	const bool = (value: unknown, path: string) => {
		if (value !== undefined && typeof value !== "boolean") errors.push(`${at(path)} must be true or false`);
	};
	const keyed = (value: unknown, path: string, check: (key: string, item: Record<string, unknown>, path: string) => void) => {
		if (value === undefined) return;
		if (!isRecord(value)) {
			errors.push(`${at(path)} must map keys to items`);
			return;
		}
		for (const [key, item] of Object.entries(value)) {
			const itemPath = `${path}.${key}`;
			if (!INFRA_KEY.test(key)) errors.push(`${at(itemPath)}: a key is 1-64 characters of A-Z a-z 0-9 _ . -`);
			if (!isRecord(item)) errors.push(`${at(itemPath)} must be an object`);
			else check(key, item, itemPath);
		}
	};
	const sale = (_key: string, item: Record<string, unknown>, path: string) => {
		unknown(item, SALE_KEYS, path);
		text(item.name, `${path}.name`, true, 50);
		text(item.description, `${path}.description`, false);
		price(item.price, `${path}.price`);
		bool(item.forSale, `${path}.forSale`);
		if (item.forSale === true && item.price === undefined) errors.push(`${at(`${path}.forSale`)}: an item on sale needs a "price"`);
		if (item.branches !== undefined) {
			if (!isRecord(item.branches)) errors.push(`${at(`${path}.branches`)} must map branch names to overrides like { "price": 5 }`);
			else
				for (const [branch, override] of Object.entries(item.branches)) {
					const overridePath = `${path}.branches.${branch}`;
					const problem = branchNameError(branch);
					if (problem) errors.push(`${at(overridePath)}: ${problem}`);
					if (!isRecord(override)) {
						errors.push(`${at(overridePath)} must be an object like { "price": 5 }`);
						continue;
					}
					unknown(override, OVERRIDE_KEYS, overridePath);
					text(override.name, `${overridePath}.name`, false, 50);
					if (typeof override.name === "string" && override.name.trim() === "") errors.push(`${at(`${overridePath}.name`)} can't be empty`);
					if (override.forSale === true && override.price === undefined && item.price === undefined) errors.push(`${at(`${overridePath}.forSale`)}: an item on sale needs a "price"`);
					text(override.description, `${overridePath}.description`, false);
					price(override.price, `${overridePath}.price`);
					bool(override.forSale, `${overridePath}.forSale`);
				}
		}
	};
	keyed(raw.products, ".products", sale);
	keyed(raw.passes, ".passes", sale);
	keyed(raw.badges, ".badges", (_key, item, path) => {
		unknown(item, BADGE_KEYS, path);
		text(item.name, `${path}.name`, true, 50);
		text(item.description, `${path}.description`, false);
		bool(item.enabled, `${path}.enabled`);
	});
	if (raw.localization !== undefined) {
		const loc = raw.localization;
		if (!isRecord(loc)) errors.push(`${at(".localization")} must be { "entries": { "<key>": { "source": "...", "translations": { "tr": "..." } } } }`);
		else {
			unknown(loc, ["tableId", "entries"], ".localization");
			if (loc.tableId !== undefined && !(typeof loc.tableId === "string" && UUID.test(loc.tableId))) errors.push(`${at(".localization.tableId")} must be the table's id (a UUID)`);
			if (!isRecord(loc.entries)) errors.push(`${at(".localization.entries")} must map keys to { "source": "...", "translations": { ... } }`);
			else
				keyed(loc.entries, ".localization.entries", (_key, item, path) => {
					unknown(item, ENTRY_KEYS, path);
					text(item.source, `${path}.source`, true);
					text(item.context, `${path}.context`, false);
					if (item.translations !== undefined) {
						if (!isRecord(item.translations)) errors.push(`${at(`${path}.translations`)} must map locales to text`);
						else
							for (const [locale, value] of Object.entries(item.translations)) {
								if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(locale)) errors.push(`${at(`${path}.translations.${locale}`)}: "${locale}" is not a locale code (e.g. "tr", "es-es")`);
								text(value, `${path}.translations.${locale}`, true);
							}
					}
				});
		}
	}
	keyed(raw.notifications, ".notifications", (_key, item, path) => {
		unknown(item, ["name", "content"], path);
		text(item.name, `${path}.name`, false, 100);
		if (typeof item.name === "string" && item.name.trim() === "") errors.push(`${at(`${path}.name`)} can't be empty`);
		text(item.content, `${path}.content`, true, NOTIFICATION_TEXT_MAX);
	});
	if (errors.length) return { errors };
	return { infra: raw as unknown as InfraConfig, errors };
}

// The lockfile ---------------------------------------------------------------------------------------------------------

export interface InfraLock {
	v: 1;
	universeId: number;
	products: Record<string, number>;
	passes: Record<string, number>;
	badges: Record<string, number>;
	notifications: Record<string, string>;
	localization: { tableId?: string; entries: string[] };
}

export function emptyLock(universeId: number): InfraLock {
	return { v: 1, universeId, products: {}, passes: {}, badges: {}, notifications: {}, localization: { entries: [] } };
}

export function readInfraLock(root: string, universeId: number): InfraLock {
	const file = join(root, INFRA_LOCK_FILE);
	if (!existsSync(file)) return emptyLock(universeId);
	const raw = JSON.parse(readFileSync(file, "utf8"));
	if (!isRecord(raw) || raw.v !== 1) throw new Error(`${INFRA_LOCK_FILE}: not a version 1 lockfile`);
	if (raw.universeId !== universeId) throw new Error(`${INFRA_LOCK_FILE} is for universe ${raw.universeId}, typetorch.json for ${universeId}: its ids belong to another experience (move it aside to start fresh)`);
	const lock = emptyLock(universeId);
	for (const kind of ["products", "passes", "badges"] as const) if (isRecord(raw[kind])) for (const [k, id] of Object.entries(raw[kind])) if (Number.isSafeInteger(id)) lock[kind][k] = id as number;
	if (isRecord(raw.notifications)) for (const [k, id] of Object.entries(raw.notifications)) if (typeof id === "string") lock.notifications[k] = id;
	if (isRecord(raw.localization)) {
		if (typeof raw.localization.tableId === "string") lock.localization.tableId = raw.localization.tableId;
		if (Array.isArray(raw.localization.entries)) lock.localization.entries = raw.localization.entries.filter((e): e is string => typeof e === "string");
	}
	return lock;
}

export function writeInfraLock(root: string, lock: InfraLock): void {
	const sorted = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
	const out = {
		v: 1,
		universeId: lock.universeId,
		products: sorted(lock.products),
		passes: sorted(lock.passes),
		badges: sorted(lock.badges),
		notifications: sorted(lock.notifications),
		localization: { ...(lock.localization.tableId ? { tableId: lock.localization.tableId } : {}), entries: [...new Set(lock.localization.entries)].sort() },
	};
	writeFileSync(join(root, INFRA_LOCK_FILE), JSON.stringify(out, null, "\t") + "\n");
}

// Live state -------------------------------------------------------------------------------------------------------------

export interface LiveSale {
	id: number;
	name: string;
	description: string;
	price: number | null;
	forSale: boolean;
	immutable: boolean;
}

export interface LiveBadge {
	id: number;
	name: string;
	description: string;
	enabled: boolean;
}

export interface LiveEntry {
	key: string;
	context: string;
	source: string;
	translations: Record<string, string>;
}

export interface LiveNotification {
	id: string;
	name: string;
	content: string;
}

export type SaleKind = "products" | "passes";

/** The Roblox calls infra makes. The key only goes to apis.roblox.com (OpenCloud enforces it); badge reads are public. */
export class InfraApi {
	constructor(
		private readonly oc: Pick<OpenCloud, "call">,
		readonly universeId: number,
	) {}

	private saleBase(kind: SaleKind): string {
		return kind === "products" ? `/developer-products/v2/universes/${this.universeId}/developer-products` : `/game-passes/v1/universes/${this.universeId}/game-passes`;
	}

	async listSale(kind: SaleKind): Promise<LiveSale[]> {
		const out: LiveSale[] = [];
		let token: string | undefined;
		for (let page = 0; page < 50; page++) {
			const query = `?pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
			const body = await this.oc.call("GET", `${this.saleBase(kind)}/creator${query}`, { label: `list ${kind}` });
			const items = (kind === "products" ? body?.developerProducts : body?.gamePasses) ?? [];
			for (const item of items) out.push(liveSale(kind, item));
			token = body?.nextPageToken || undefined;
			if (!token) break;
		}
		if (token) throw new Error("more pages than infra reads: refusing a partial list (a partial list would make items look gone)");
		return out;
	}

	async createSale(kind: SaleKind, fields: SaleFields): Promise<LiveSale> {
		const body = await this.oc.call("POST", this.saleBase(kind), { body: saleForm(fields), retry: false, label: `create ${kind === "products" ? "product" : "pass"}` });
		return liveSale(kind, body);
	}

	async updateSale(kind: SaleKind, id: number, fields: SaleFields): Promise<void> {
		await this.oc.call("PATCH", `${this.saleBase(kind)}/${id}`, { body: saleForm(fields), label: `update ${kind === "products" ? "product" : "pass"}` });
	}

	private async publicJson(url: string): Promise<any> {
		const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
		const text = await response.text();
		if (!response.ok) throw new Error(`GET ${url} answered ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
		return text ? JSON.parse(text) : undefined;
	}

	async listBadges(): Promise<LiveBadge[]> {
		const out: LiveBadge[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 50; page++) {
			const body = await this.publicJson(`https://badges.roblox.com/v1/universes/${this.universeId}/badges?limit=100&sortOrder=Asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
			for (const b of body?.data ?? []) out.push({ id: Number(b.id), name: String(b.name ?? ""), description: String(b.description ?? ""), enabled: b.enabled === true });
			cursor = body?.nextPageCursor || undefined;
			if (!cursor) break;
		}
		if (cursor) throw new Error("more pages than infra reads: refusing a partial list (a partial list would make items look gone)");
		return out;
	}

	async freeBadgeQuota(): Promise<number> {
		const body = await this.publicJson(`https://badges.roblox.com/v1/universes/${this.universeId}/free-badges-quota`);
		const n = Number(body);
		return Number.isFinite(n) ? n : 0;
	}

	/** Creates a badge only for free: expectedCost 0 (Roblox refuses when it would cost Robux). */
	async createFreeBadge(spec: { name: string; description?: string; enabled: boolean }, paymentSourceType: 1 | 2): Promise<number> {
		const form = new FormData();
		form.set("name", spec.name);
		if (spec.description !== undefined) form.set("description", spec.description);
		form.set("paymentSourceType", String(paymentSourceType));
		form.set("expectedCost", "0");
		form.set("isActive", String(spec.enabled));
		form.set("idempotencyKey", crypto.randomUUID());
		const body = await this.oc.call("POST", `/legacy-badges/v1/universes/${this.universeId}/badges`, { body: form, retry: false, label: "create badge" });
		const id = Number(body?.id);
		if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Roblox created a badge but answered without its id: ${JSON.stringify(body).slice(0, 200)}`);
		return id;
	}

	async updateBadge(id: number, fields: { name?: string; description?: string; enabled?: boolean }): Promise<void> {
		await this.oc.call("PATCH", `/legacy-badges/v1/badges/${id}`, { json: fields, label: "update badge" });
	}

	/** Gets the game's auto-localization table, creating it when it has none (so apply only, never plan). */
	async localizationTable(): Promise<string> {
		const body = await this.oc.call("POST", `/legacy-localization-tables/v1/autolocalization/games/${this.universeId}/autolocalizationtable`, { label: "localization table" });
		const id = String(body?.autoLocalizationTableId ?? "");
		if (!UUID.test(id)) throw new Error(`Roblox answered without the localization table's id: ${JSON.stringify(body).slice(0, 200)}`);
		return id;
	}

	async listEntries(tableId: string): Promise<LiveEntry[]> {
		const out: LiveEntry[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 200; page++) {
			const query = `?gameId=${this.universeId}&entryFormat=Legacy${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const body = await this.oc.call("GET", `/legacy-localization-tables/v1/localization-table/tables/${tableId}/entries${query}`, { label: "localization entries" });
			for (const e of body?.data ?? []) {
				const translations: Record<string, string> = {};
				for (const t of e.translations ?? []) if (typeof t.locale === "string") translations[t.locale] = String(t.translationText ?? "");
				out.push({ key: String(e.identifier?.key ?? ""), context: String(e.identifier?.context ?? ""), source: String(e.identifier?.source ?? ""), translations });
			}
			cursor = body?.nextPageCursor || undefined;
			if (!cursor) break;
		}
		if (cursor) throw new Error("more pages than infra reads: refusing a partial list (a partial list would make items look gone)");
		return out;
	}

	async patchEntries(tableId: string, entries: unknown[]): Promise<{ failed: unknown[] }> {
		const body = await this.oc.call("PATCH", `/legacy-localization-tables/v1/localization-table/tables/${tableId}?gameId=${this.universeId}`, { json: { entries }, label: "localization entries" });
		return { failed: Array.isArray(body?.failedEntriesAndTranslations) ? body.failedEntriesAndTranslations : [] };
	}

	async listNotifications(): Promise<LiveNotification[]> {
		const out: LiveNotification[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 50; page++) {
			const query = `?UniverseId=${this.universeId}&Count=100${cursor ? `&Cursor=${encodeURIComponent(cursor)}` : ""}`;
			const body = await this.oc.call("GET", `/notifications/v1/developer-configuration/experience-notifications-list${query}`, { label: "notification strings" });
			for (const n of body?.notificationStringConfigs ?? []) out.push({ id: String(n.id ?? ""), name: String(n.name ?? ""), content: String(n.content ?? "") });
			cursor = body?.nextPageCursor || undefined;
			if (!cursor) break;
		}
		if (cursor) throw new Error("more pages than infra reads: refusing a partial list (a partial list would make items look gone)");
		return out;
	}

	async createNotification(name: string, content: string): Promise<string> {
		const body = await this.oc.call("POST", "/notifications/v1/developer-configuration/create-notification", { json: { name, content, universeId: this.universeId }, retry: false, label: "create notification string" });
		const id = String(body?.id ?? "");
		if (!id) throw new Error(`Roblox created a notification string but answered without its id: ${JSON.stringify(body).slice(0, 200)}`);
		return id;
	}

	async updateNotification(id: string, name: string, content: string): Promise<void> {
		await this.oc.call("POST", "/notifications/v1/developer-configuration/update-notification", { json: { id, name, content }, label: "update notification string" });
	}

	async archiveNotification(id: string): Promise<void> {
		await this.oc.call("POST", "/notifications/v1/developer-configuration/archive-notification", { json: { id }, label: "archive notification string" });
	}
}

function liveSale(kind: SaleKind, item: any): LiveSale {
	const id = Number(kind === "products" ? item?.productId : item?.gamePassId);
	if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Roblox answered a ${kind === "products" ? "product" : "pass"} without its id: ${JSON.stringify(item).slice(0, 200)}`);
	const price = item?.priceInformation?.defaultPriceInRobux;
	return {
		id,
		name: String(item?.name ?? ""),
		description: String(item?.description ?? ""),
		price: typeof price === "number" ? price : null,
		forSale: item?.isForSale === true,
		immutable: item?.isImmutable === true,
	};
}

export interface SaleFields {
	name?: string;
	description?: string;
	price?: number;
	isForSale?: boolean;
}

function saleForm(fields: SaleFields): FormData {
	const form = new FormData();
	if (fields.name !== undefined) form.set("name", fields.name);
	if (fields.description !== undefined) form.set("description", fields.description);
	if (fields.price !== undefined) form.set("price", String(fields.price));
	if (fields.isForSale !== undefined) form.set("isForSale", String(fields.isForSale));
	return form;
}

// The plan ---------------------------------------------------------------------------------------------------------------

export type InfraKind = SaleKind | "badges" | "localization" | "notifications";
export type ChangeAction = "create" | "update" | "adopt" | "noop" | "prune" | "blocked" | "unknown";

export interface FieldChange {
	field: string;
	from: unknown;
	to: unknown;
}

export interface Change {
	kind: InfraKind;
	/** The lockfile key ("coins_100", "coins_100@dev", a localization entry's key). */
	key: string;
	action: ChangeAction;
	id?: number | string;
	fields: FieldChange[];
	note?: string;
	/** What apply sends (internal). */
	desired?: Record<string, unknown>;
}

export interface LiveState {
	products?: LiveSale[];
	passes?: LiveSale[];
	badges?: LiveBadge[];
	badgeQuota?: number;
	tableId?: string;
	entries?: LiveEntry[];
	notifications?: LiveNotification[];
	/** A kind whose read failed (a missing scope): planned as unknown, never applied. */
	errors: Partial<Record<InfraKind, string>>;
}

/** The items a branch sees: base items, and a branch variant (its own lock key) where the item overrides that branch. */
export function resolveSale(specs: Record<string, SaleSpec> | undefined, branch: string): { key: string; spec: Required<Pick<SaleSpec, "name">> & SaleOverride }[] {
	const out: { key: string; spec: Required<Pick<SaleSpec, "name">> & SaleOverride }[] = [];
	for (const [key, spec] of Object.entries(specs ?? {})) {
		const override = spec.branches?.[branch];
		const base = { name: spec.name, description: spec.description, price: spec.price, forSale: spec.forSale };
		if (!override) out.push({ key, spec: base });
		else out.push({ key: `${key}@${branch}`, spec: { name: override.name ?? `${spec.name} (${branch})`, description: override.description ?? spec.description, price: override.price ?? spec.price, forSale: override.forSale ?? spec.forSale } });
	}
	return out;
}

/** Every lock key the config can produce on any branch (what prune must keep). */
export function configuredSaleKeys(specs: Record<string, SaleSpec> | undefined): Set<string> {
	const keys = new Set<string>();
	for (const [key, spec] of Object.entries(specs ?? {})) {
		keys.add(key);
		for (const branch of Object.keys(spec.branches ?? {})) keys.add(`${key}@${branch}`);
	}
	return keys;
}

export function entryId(key: string, context: string): string {
	return `${key}\u0000${context}`;
}

/** Live entries by (key, context); several when one key holds entries with different sources. */
export function groupEntries(entries: LiveEntry[]): Map<string, LiveEntry[]> {
	const out = new Map<string, LiveEntry[]>();
	for (const e of entries) {
		const id = entryId(e.key, e.context);
		out.set(id, [...(out.get(id) ?? []), e]);
	}
	return out;
}

/** The diff between the config and the live state; pure (tests drive it with fixtures). */
export function planInfra(input: { infra: InfraConfig; lock: InfraLock; live: LiveState; branch: string; prune: boolean }): Change[] {
	const { infra, lock, live, branch, prune } = input;
	const changes: Change[] = [];

	for (const kind of ["products", "passes"] as const) {
		if (!infra[kind] && Object.keys(lock[kind]).length === 0) continue;
		if (live.errors[kind] || !live[kind]) {
			for (const key of new Set([...resolveSale(infra[kind], branch).map((r) => r.key), ...Object.keys(lock[kind])])) changes.push({ kind, key, action: "unknown", fields: [], note: live.errors[kind] });
			continue;
		}
		const items = live[kind]!;
		const claimed = new Set(Object.values(lock[kind]));
		for (const { key, spec } of resolveSale(infra[kind], branch)) {
			const desiredForSale = spec.forSale ?? spec.price !== undefined;
			const desired: SaleFields = { name: spec.name, ...(spec.description !== undefined ? { description: spec.description } : {}), ...(spec.price !== undefined ? { price: spec.price } : {}), isForSale: desiredForSale };
			const lockedId = lock[kind][key];
			let item = lockedId !== undefined ? items.find((i) => i.id === lockedId) : undefined;
			let action: ChangeAction = "update";
			let note: string | undefined;
			if (lockedId !== undefined && !item) note = `the locked id ${lockedId} isn't in this universe any more: a new one is created`;
			if (!item && lockedId === undefined) {
				// A branch variant never adopts by name: it could be the product another branch sells.
				const sameName = key.includes("@") ? [] : items.filter((i) => i.name === spec.name && !claimed.has(i.id));
				if (sameName.length === 1) {
					item = sameName[0];
					claimed.add(item.id);
					action = "adopt";
					note = `adopts the existing "${spec.name}" (${item.id}) into the lockfile`;
				} else if (sameName.length > 1) note = `${sameName.length} existing items are named "${spec.name}": a new one is created; put the right id in ${INFRA_LOCK_FILE} to adopt one`;
			}
			if (!item) {
				changes.push({ kind, key, action: "create", fields: Object.entries(desired).map(([field, to]) => ({ field, from: undefined, to })), note, desired: desired as Record<string, unknown> });
				continue;
			}
			if (item.immutable) {
				changes.push({ kind, key, action: "blocked", id: item.id, fields: [], note: "Roblox marks it immutable (a commerce product): change it in Creator Hub" });
				continue;
			}
			const fields: FieldChange[] = [];
			if (desired.name !== item.name) fields.push({ field: "name", from: item.name, to: desired.name });
			if (desired.description !== undefined && desired.description !== item.description) fields.push({ field: "description", from: item.description, to: desired.description });
			if (desired.price !== undefined && desired.price !== item.price) fields.push({ field: "price", from: item.price, to: desired.price });
			if (desired.isForSale !== item.forSale) fields.push({ field: "isForSale", from: item.forSale, to: desired.isForSale });
			if (action === "adopt") changes.push({ kind, key, action, id: item.id, fields, note, desired: Object.fromEntries(fields.map((f) => [f.field, f.to])) });
			else changes.push({ kind, key, action: fields.length ? "update" : "noop", id: item.id, fields, note, desired: Object.fromEntries(fields.map((f) => [f.field, f.to])) });
		}
		const keep = configuredSaleKeys(infra[kind]);
		for (const [key, id] of Object.entries(lock[kind])) {
			if (keep.has(key)) continue;
			const item = items.find((i) => i.id === id);
			if (!item || !item.forSale) {
				if (prune) changes.push({ kind, key, action: "prune", id, fields: [], note: item ? "already off sale: dropped from the lockfile" : "gone from Roblox: dropped from the lockfile", desired: {} });
				continue;
			}
			changes.push({
				kind,
				key,
				action: prune ? "prune" : "noop",
				id,
				fields: prune ? [{ field: "isForSale", from: true, to: false }] : [],
				note: prune ? "no API deletes it: taken off sale" : "no longer in typetorch.json: --prune takes it off sale (no API deletes it)",
				desired: prune ? { isForSale: false } : undefined,
			});
		}
	}

	if (infra.badges || Object.keys(lock.badges).length) {
		if (live.errors.badges || !live.badges) for (const key of new Set([...Object.keys(infra.badges ?? {}), ...Object.keys(lock.badges)])) changes.push({ kind: "badges", key, action: "unknown", fields: [], note: live.errors.badges });
		else {
			const badges = live.badges;
			const claimed = new Set(Object.values(lock.badges));
			let quota = live.badgeQuota ?? 0;
			for (const [key, spec] of Object.entries(infra.badges ?? {})) {
				const enabled = spec.enabled ?? true;
				const lockedId = lock.badges[key];
				let badge = lockedId !== undefined ? badges.find((b) => b.id === lockedId) : undefined;
				let action: ChangeAction = "update";
				let note: string | undefined;
				if (!badge && lockedId === undefined) {
					const sameName = badges.filter((b) => b.name === spec.name && !claimed.has(b.id));
					if (sameName.length === 1) {
						badge = sameName[0];
						claimed.add(badge.id);
						action = "adopt";
						note = `adopts the existing badge "${spec.name}" (${badge.id})`;
					}
				}
				if (!badge) {
					if (quota <= 0) {
						changes.push({ kind: "badges", key, action: "blocked", fields: [], note: `no free badge left today (quota ${live.badgeQuota ?? 0}); a paid badge costs Robux and infra never spends Robux: try again tomorrow (UTC) or create it in Creator Hub and add its id to ${INFRA_LOCK_FILE}` });
						continue;
					}
					quota--;
					changes.push({ kind: "badges", key, action: "create", fields: [{ field: "name", from: undefined, to: spec.name }, { field: "enabled", from: undefined, to: enabled }], note: "free (today's quota)", desired: { name: spec.name, description: spec.description, enabled } });
					continue;
				}
				const fields: FieldChange[] = [];
				if (spec.name !== badge.name) fields.push({ field: "name", from: badge.name, to: spec.name });
				if (spec.description !== undefined && spec.description !== badge.description) fields.push({ field: "description", from: badge.description, to: spec.description });
				if (enabled !== badge.enabled) fields.push({ field: "enabled", from: badge.enabled, to: enabled });
				changes.push({ kind: "badges", key, action: action === "adopt" ? "adopt" : fields.length ? "update" : "noop", id: badge.id, fields, note, desired: Object.fromEntries(fields.map((f) => [f.field, f.to])) });
			}
			for (const [key, id] of Object.entries(lock.badges)) {
				if (infra.badges?.[key]) continue;
				const badge = badges.find((b) => b.id === id);
				if (!badge?.enabled) {
					if (prune) changes.push({ kind: "badges", key, action: "prune", id, fields: [], note: "already disabled or gone: dropped from the lockfile", desired: {} });
					continue;
				}
				changes.push({ kind: "badges", key, action: prune ? "prune" : "noop", id, fields: prune ? [{ field: "enabled", from: true, to: false }] : [], note: prune ? "no API deletes a badge: disabled" : "no longer in typetorch.json: --prune disables it", desired: prune ? { enabled: false } : undefined });
			}
		}
	}

	if (infra.localization || lock.localization.entries.length) {
		const specs = infra.localization?.entries ?? {};
		const managedIds = new Set(lock.localization.entries);
		if (live.errors.localization) {
			const keys = new Set([...Object.keys(specs), ...lock.localization.entries.map((e) => e.split("\u0000")[0])]);
			for (const key of keys) changes.push({ kind: "localization", key, action: "unknown", fields: [], note: live.errors.localization });
		} else {
			const known = live.entries !== undefined;
			// Roblox keys an entry by key, context AND source, so one (key, context) can hold several entries.
			const byId = groupEntries(live.entries ?? []);
			for (const [key, spec] of Object.entries(specs)) {
				const context = spec.context ?? "";
				const id = entryId(key, context);
				const translations = spec.translations ?? {};
				const all = byId.get(id) ?? [];
				const entry = all.find((e) => e.source === spec.source);
				const others = all.filter((e) => e.source !== spec.source);
				const managed = managedIds.has(id);
				if (others.length && !managed) {
					changes.push({ kind: "localization", key, action: "blocked", fields: [], note: `the table already has "${key}" with another source ("${others[0].source}") that infra didn't make: change or delete it in Creator Hub first` });
					continue;
				}
				if (others.length && !prune) {
					changes.push({ kind: "localization", key, action: "noop", fields: [{ field: "source", from: others[0].source, to: spec.source }], note: "source changed: Roblox keys entries by their source, so this replaces the entry; run with --prune to do it" });
					continue;
				}
				const deleteSources = others.map((e) => e.source);
				if (!entry) {
					changes.push({
						kind: "localization",
						key,
						action: deleteSources.length ? "update" : "create",
						fields: [{ field: "source", from: deleteSources[0], to: spec.source }, ...Object.entries(translations).map(([locale, to]) => ({ field: locale, from: undefined, to }))],
						note: deleteSources.length ? "source changed: the old entry is replaced" : known ? undefined : "the table isn't looked up by plan (Roblox's lookup creates one when missing): apply finds it, and records its id",
						desired: { key, context, source: spec.source, translations, deleteSources },
					});
					continue;
				}
				const fields: FieldChange[] = [];
				for (const [locale, text] of Object.entries(translations)) if (entry.translations[locale] !== text) fields.push({ field: locale, from: entry.translations[locale], to: text });
				if (deleteSources.length) fields.push({ field: "old source", from: deleteSources.join(", "), to: undefined });
				changes.push({ kind: "localization", key, action: fields.length ? "update" : "noop", fields, desired: { key, context, source: spec.source, translations, deleteSources } });
			}
			// Prune: only entries the lockfile says infra made.
			for (const managed of lock.localization.entries) {
				const [key, context = ""] = managed.split("\u0000");
				if (specs[key] && (specs[key].context ?? "") === context) continue;
				const entries = byId.get(managed) ?? [];
				if (!entries.length && known) {
					if (prune) changes.push({ kind: "localization", key, action: "prune", fields: [], note: "already gone: dropped from the lockfile", desired: { key, context, deleteSources: [] } });
					continue;
				}
				changes.push({ kind: "localization", key, action: prune ? "prune" : "noop", fields: [], note: prune ? "deleted from the table" : "no longer in typetorch.json: --prune deletes it from the table", desired: prune ? { key, context, deleteAll: true } : undefined });
			}
		}
	}

	if (infra.notifications || Object.keys(lock.notifications).length) {
		if (live.errors.notifications || !live.notifications) for (const key of new Set([...Object.keys(infra.notifications ?? {}), ...Object.keys(lock.notifications)])) changes.push({ kind: "notifications", key, action: "unknown", fields: [], note: live.errors.notifications });
		else {
			const strings = live.notifications;
			const claimed = new Set(Object.values(lock.notifications));
			for (const [key, spec] of Object.entries(infra.notifications ?? {})) {
				const name = spec.name ?? key;
				const lockedId = lock.notifications[key];
				let item = lockedId !== undefined ? strings.find((s) => s.id === lockedId) : undefined;
				let action: ChangeAction = "update";
				let note: string | undefined;
				if (!item && lockedId === undefined) {
					const sameName = strings.filter((s) => s.name === name && !claimed.has(s.id));
					if (sameName.length === 1) {
						item = sameName[0];
						claimed.add(item.id);
						action = "adopt";
						note = `adopts the existing string "${name}"`;
					}
				}
				if (!item) {
					changes.push({ kind: "notifications", key, action: "create", fields: [{ field: "name", from: undefined, to: name }, { field: "content", from: undefined, to: spec.content }], desired: { name, content: spec.content } });
					continue;
				}
				const fields: FieldChange[] = [];
				if (item.name !== name) fields.push({ field: "name", from: item.name, to: name });
				if (item.content !== spec.content) fields.push({ field: "content", from: item.content, to: spec.content });
				changes.push({ kind: "notifications", key, action: action === "adopt" ? "adopt" : fields.length ? "update" : "noop", id: item.id, fields, note, desired: { name, content: spec.content } });
			}
			for (const [key, id] of Object.entries(lock.notifications)) {
				if (infra.notifications?.[key]) continue;
				const exists = strings.some((s) => s.id === id);
				if (!exists) {
					if (prune) changes.push({ kind: "notifications", key, action: "prune", id, fields: [], note: "already archived or gone: dropped from the lockfile", desired: { gone: true } });
					continue;
				}
				changes.push({ kind: "notifications", key, action: prune ? "prune" : "noop", id, fields: [], note: prune ? "archived" : "no longer in typetorch.json: --prune archives it", desired: prune ? {} : undefined });
			}
		}
	}
	return changes;
}

/** Reads what the config touches; a kind whose read fails is reported, not fatal. Never writes (no table lookup). */
export async function readLive(api: InfraApi, infra: InfraConfig, lock: InfraLock): Promise<LiveState> {
	const live: LiveState = { errors: {} };
	const attempt = async (kind: InfraKind, run: () => Promise<void>) => {
		try {
			await run();
		} catch (error) {
			live.errors[kind] = readErrorWords(kind, error);
		}
	};
	for (const kind of ["products", "passes"] as const) {
		if (infra[kind] || Object.keys(lock[kind]).length) await attempt(kind, async () => void (live[kind] = await api.listSale(kind)));
	}
	if (infra.badges || Object.keys(lock.badges).length)
		await attempt("badges", async () => {
			live.badges = await api.listBadges();
			live.badgeQuota = await api.freeBadgeQuota();
		});
	const tableId = infra.localization?.tableId ?? lock.localization.tableId;
	if (infra.localization || lock.localization.entries.length) {
		live.tableId = tableId;
		if (tableId) await attempt("localization", async () => void (live.entries = await api.listEntries(tableId)));
	}
	if (infra.notifications || Object.keys(lock.notifications).length) await attempt("notifications", async () => void (live.notifications = await api.listNotifications()));
	return live;
}

const SCOPES: Record<InfraKind, string> = {
	products: "developer-product:read (plan) and developer-product:write (apply)",
	passes: "game-pass:read (plan) and game-pass:write (apply)",
	badges: "legacy-universe.badge:write (updates) and legacy-universe.badge:manage-and-spend-robux (free creates)",
	localization: "legacy-universe:manage",
	notifications: "universe.notification-string:read / :write (Experimental)",
};

export function readErrorWords(kind: InfraKind, error: unknown): string {
	if (error instanceof ApiError && error.isScopeError) return `Roblox refused the read (${error.status}): the key needs ${SCOPES[kind]} for this experience`;
	return (error as Error).message.slice(0, 300);
}

export function applyErrorWords(kind: InfraKind, error: unknown): string {
	if (error instanceof ApiError && error.isScopeError) return `Roblox refused (${error.status}): the key needs ${SCOPES[kind]} for this experience`;
	return (error as Error).message.slice(0, 300);
}

/** Lines for the terminal: one per change, then a summary. */
export function formatPlan(changes: Change[], branch: string): string[] {
	const lines: string[] = [];
	const sign: Record<ChangeAction, string> = { create: "+", update: "~", adopt: "=", noop: " ", prune: "-", blocked: "!", unknown: "?" };
	const show = (value: unknown) => (value === undefined ? "(unset)" : JSON.stringify(value));
	for (const change of changes) {
		if (change.action === "noop" && !change.note) continue;
		const id = change.id !== undefined ? ` (${change.id})` : "";
		lines.push(`${sign[change.action]} ${change.kind}.${change.key}${id}: ${change.action}${change.note ? ` — ${change.note}` : ""}`);
		for (const f of change.fields) lines.push(`    ${f.field}: ${show(f.from)} -> ${show(f.to)}`);
	}
	const count = (action: ChangeAction) => changes.filter((c) => c.action === action).length;
	lines.push(
		`branch ${branch}: ${count("create")} to create, ${count("update")} to update, ${count("adopt")} to adopt, ${count("prune")} to prune, ${count("noop")} unchanged` +
			(count("blocked") ? `, ${count("blocked")} blocked` : "") +
			(count("unknown") ? `, ${count("unknown")} unknown (read refused)` : ""),
	);
	return lines;
}

/** Whether apply has anything to send. */
export function hasWork(changes: Change[]): boolean {
	return changes.some((c) => c.action === "create" || c.action === "update" || c.action === "adopt" || c.action === "prune");
}

export interface ApplyResult {
	done: Change[];
	failed: { change: Change; error: string }[];
}

/**
 * Sends the plan. Each create's id goes into the lockfile right away (`save` after every change that touched it), so a
 * failure half way leaves a lockfile that knows everything already created. Creates are never retried.
 */
export async function applyInfra(input: { api: InfraApi; changes: Change[]; lock: InfraLock; paymentSourceType: 1 | 2; save: (lock: InfraLock) => void; tableId?: string }): Promise<ApplyResult> {
	const { api, changes, lock, save } = input;
	const result: ApplyResult = { done: [], failed: [] };
	const sendable = changes.filter((c) => ["create", "update", "adopt", "prune"].includes(c.action));
	const local = sendable.filter((c) => c.kind === "localization");
	for (const change of sendable) {
		if (change.kind === "localization") continue;
		try {
			await applyOne(api, change, lock, input.paymentSourceType);
			save(lock);
			result.done.push(change);
		} catch (error) {
			result.failed.push({ change, error: applyErrorWords(change.kind, error) });
		}
	}
	if (local.length) {
		let tableId: string;
		let live: Map<string, LiveEntry[]>;
		try {
			tableId = input.tableId ?? lock.localization.tableId ?? (await api.localizationTable());
			if (lock.localization.tableId !== tableId) {
				lock.localization.tableId = tableId;
				save(lock);
			}
			// Entries known only after the table lookup: an entry the plan thought new may exist already.
			live = groupEntries(await api.listEntries(tableId));
		} catch (error) {
			for (const change of local) result.failed.push({ change, error: applyErrorWords("localization", error) });
			return result;
		}
		// Two steps, so a refused translation is told apart from a refused entry: (1) deletions and the entries
		// themselves (identifier only), (2) the translations of the entries that exist.
		const structure: unknown[] = [];
		const translationsOut: { identifier: { key: string; context: string; source: string }; translations: unknown[] }[] = [];
		const touched: { change: Change; id: string; isNew: boolean }[] = [];
		for (const change of local) {
			const d = change.desired as { key: string; context: string; source?: string; translations?: Record<string, string>; deleteSources?: string[]; deleteAll?: boolean };
			const id = entryId(d.key, d.context);
			const group = live.get(id) ?? [];
			// Deletions only reach entries the plan named (managed, --prune): never an entry infra didn't make.
			const doomed = d.deleteAll ? group : group.filter((e) => e.source !== d.source && (d.deleteSources ?? []).includes(e.source));
			if (change.action === "prune") {
				for (const e of doomed) structure.push({ identifier: { key: d.key, context: d.context, source: e.source }, delete: true });
				touched.push({ change, id, isNew: false });
				continue;
			}
			// The plan may not have seen the table (no table id yet): re-check against what is really there. Another
			// source under this (key, context) that the plan didn't name is never duplicated, claimed or deleted.
			const unexpected = group.filter((e) => e.source !== d.source && !(d.deleteSources ?? []).includes(e.source));
			if (unexpected.length) {
				const managed = lock.localization.entries.includes(id);
				result.failed.push({
					change,
					error: managed
						? `the table has "${d.key}" with another source ("${unexpected[0].source}"): Roblox keys entries by source, so this replaces the entry; run with --prune to do it`
						: `the table already has "${d.key}" with another source ("${unexpected[0].source}") that infra didn't make: change or delete it in Creator Hub first`,
				});
				continue;
			}
			for (const e of doomed) structure.push({ identifier: { key: d.key, context: d.context, source: e.source }, delete: true });
			const current = group.find((e) => e.source === d.source);
			if (!current) structure.push({ identifier: { key: d.key, context: d.context, source: d.source! }, translations: [] });
			const translations = Object.entries(d.translations ?? {})
				.filter(([locale, text]) => current?.translations[locale] !== text)
				.map(([locale, translationText]) => ({ locale, translationText }));
			if (translations.length) translationsOut.push({ identifier: { key: d.key, context: d.context, source: d.source! }, translations });
			touched.push({ change, id, isNew: !current });
		}
		const failedEntry = new Map<string, string>();
		const failedTranslation = new Map<string, string>();
		const note = (map: Map<string, string>, failed: unknown[]) => {
			for (const f of failed as any[]) map.set(entryId(String(f?.identifier?.key ?? ""), String(f?.identifier?.context ?? "")), localizationErrorWords(f));
		};
		try {
			if (structure.length) note(failedEntry, (await api.patchEntries(tableId, structure)).failed);
		} catch (error) {
			for (const { change } of touched) result.failed.push({ change, error: applyErrorWords("localization", error) });
			return result;
		}
		// Step 1 went through: record what it made or removed before the translations, so a failure there loses nothing.
		// An entry that already existed is claimed only once a write to it succeeds (below).
		const claim = (id: string) => {
			if (!lock.localization.entries.includes(id)) lock.localization.entries.push(id);
		};
		for (const { change, id, isNew } of touched) {
			if (failedEntry.has(id)) continue;
			if (change.action === "prune") lock.localization.entries = lock.localization.entries.filter((e) => e !== id);
			else if (isNew) claim(id);
		}
		save(lock);
		const sendTranslations = translationsOut.filter((t) => !failedEntry.has(entryId(t.identifier.key, t.identifier.context)));
		let translationError: string | undefined;
		try {
			if (sendTranslations.length) note(failedTranslation, (await api.patchEntries(tableId, sendTranslations)).failed);
		} catch (error) {
			translationError = applyErrorWords("localization", error);
		}
		const translated = new Set(sendTranslations.map((t) => entryId(t.identifier.key, t.identifier.context)));
		for (const { change, id, isNew } of touched) {
			const failure = failedEntry.get(id) ?? failedTranslation.get(id) ?? (translationError && translated.has(id) ? translationError : undefined);
			if (!failure) {
				if (change.action !== "prune") claim(id);
				result.done.push(change);
			}
			else if (failedEntry.has(id)) result.failed.push({ change, error: failure });
			// A translation was refused: a newly created entry stays claimed (step 1), an existing one stays unclaimed.
			else result.failed.push({ change, error: `${isNew ? "the entry was added, but " : ""}${failure}` });
		}
		save(lock);
	}
	return result;
}

/** A refused localization entry or translation, in words. */
export function localizationErrorWords(failed: any): string {
	const message = String(failed?.error?.errorMessage ?? "");
	const locales = (failed?.translations ?? []).map((t: any) => t?.locale).filter(Boolean);
	if (message === "LocalizationTargetNotSupported")
		return `Roblox refused the translation${locales.length ? ` (${locales.join(", ")})` : ""}: LocalizationTargetNotSupported. The experience doesn't offer that language yet: add it in Creator Hub > Localization > Languages, then apply again`;
	return `Roblox refused it: ${message || JSON.stringify(failed).slice(0, 200)}`;
}

async function applyOne(api: InfraApi, change: Change, lock: InfraLock, paymentSourceType: 1 | 2): Promise<void> {
	const d = change.desired ?? {};
	switch (change.kind) {
		case "products":
		case "passes": {
			if (change.action === "create") {
				const created = await api.createSale(change.kind, d as SaleFields);
				lock[change.kind][change.key] = created.id;
				change.id = created.id;
				return;
			}
			const id = change.id as number;
			if (change.action === "prune" && Object.keys(d).length === 0) {
				delete lock[change.kind][change.key];
				return;
			}
			if (Object.keys(d).length) await api.updateSale(change.kind, id, d as SaleFields);
			if (change.action === "prune") delete lock[change.kind][change.key];
			else lock[change.kind][change.key] = id;
			return;
		}
		case "badges": {
			if (change.action === "create") {
				const id = await api.createFreeBadge(d as { name: string; description?: string; enabled: boolean }, paymentSourceType);
				lock.badges[change.key] = id;
				change.id = id;
				return;
			}
			const id = change.id as number;
			if (Object.keys(d).length) await api.updateBadge(id, d as { name?: string; description?: string; enabled?: boolean });
			if (change.action === "prune") delete lock.badges[change.key];
			else lock.badges[change.key] = id;
			return;
		}
		case "notifications": {
			if (change.action === "create") {
				const id = await api.createNotification(String(d.name), String(d.content));
				lock.notifications[change.key] = id;
				change.id = id;
				return;
			}
			const id = change.id as string;
			if (change.action === "prune") {
				if (!d.gone) await api.archiveNotification(id);
				delete lock.notifications[change.key];
				return;
			}
			if (change.fields.length) await api.updateNotification(id, String(d.name), String(d.content));
			lock.notifications[change.key] = id;
			return;
		}
		case "localization":
			return;
	}
}
