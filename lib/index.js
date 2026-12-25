import { homedir } from "node:os";
import { join } from "node:path";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { LlmError, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { WebError } from "@deepseek-ai/dsh-web";
import { randomUUID } from "node:crypto";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { createModels } from "@earendil-works/pi-ai";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
//#region src/account-channel.js
/**
* Open the account channel as a Connection route owned by this plugin.
*
* `connection.rpc.handle(channel, handler)` is `register(owner, channel,
* handler)` with the reading context as `owner`, and `register` reads
* `owner.webServer`. Cordis resolves that read on Connection's own fiber, and
* the official connection row has not injected webServer since DSH 0.1.5.
* Versions 1.3.6 to 1.5.0 wrote the running server onto that fiber through
* private Cordis fields. Cordis 4.1.0 (DSH 0.2.2) no longer reads them, so the
* channel never opened there, and on earlier hosts the write made Connection
* restart whenever the web server restarted.
*
* Pass this plugin's web context as the owner instead. It injects webServer,
* so the read resolves on this plugin's fiber and the route is disposed with
* that context. The request handler is still Connection's own, behind its
* Host/Origin check and authentication. No Connection or Cordis state is
* modified. Every Connection release from 0.1.2-alpha.2 to 0.2.2-rc.1
* implements `rpc.handle` this way; the 0.1.1 releases also read the authority
* option, which later releases ignore. DSH 0.2.3-alpha.2 uses owner.get()
* and requires authentication at the WebServer boundary. Keeping the same
* owner still ties the route to the lifetime of this plugin's web context.
*
* @param webCtx - this plugin's context while the DSH web server runs.
* @param channel - the channel path.
* @param handler - the endpoint handler Connection calls for each request.
* @returns the disposer of the route registration.
*/
function openAccountChannel(webCtx, channel, handler) {
	const connection = webCtx.connection;
	const options = { authority: "loopback" };
	if (typeof connection.register !== "function") return connection.rpc.handle(channel, handler, options);
	return connection.register(webCtx, channel, handler, options);
}
//#endregion
//#region src/constants.js
const PROVIDER = "kimi-subscription";
const DISPLAY_NAME = "Kimi subscription";
const CHANNEL = "/kimi-subscription";
const CREDENTIAL_NAME = "KIMI_CODE_SUBSCRIPTION_CREDENTIAL";
//#endregion
//#region src/kimi-region.js
/**
* Kimi Code runs two sites, and a membership belongs to one of them: the
* mainland-China site on kimi.com and the international site on kimi.ai. Each
* has its own API host and its own authorization server; the OAuth client is
* shared. Like the official Kimi Code client, this plugin keeps the region
* with the credential: an API key or a sign-in records the region it was
* connected to, and every request made with it goes to that region's hosts.
*
* https://www.kimi.com/code/docs/kimi-code/models.html lists both API hosts;
* MoonshotAI/kimi-code packages/oauth/src/region.ts lists both authorization
* servers and sites. The region IDs are the official client's.
*
* The path of the model API depends on the protocol the installed pi-ai speaks
* to Kimi Code, so a region names only its API origin and the model base URL
* comes from pi-ai's catalog (`kimiRegionBaseUrl`).
*/
const KIMI_REGION_MAINLAND_CN = "mainland-cn";
const KIMI_REGION_GLOBAL = "global";
/** A credential stored before regions existed was always a mainland-China one. */
const DEFAULT_KIMI_REGION = KIMI_REGION_MAINLAND_CN;
const KIMI_REGION_SITES = Object.freeze({
	[KIMI_REGION_MAINLAND_CN]: Object.freeze({
		region: KIMI_REGION_MAINLAND_CN,
		apiOrigin: "https://api.kimi.com",
		usageUrl: "https://api.kimi.com/coding/v1/usages",
		searchUrl: "https://api.kimi.com/coding/v1/search",
		oauthHost: "https://auth.kimi.com",
		authOrigins: Object.freeze([
			"https://auth.kimi.com",
			"https://www.kimi.com",
			"https://kimi.com"
		])
	}),
	[KIMI_REGION_GLOBAL]: Object.freeze({
		region: KIMI_REGION_GLOBAL,
		apiOrigin: "https://api.kimi.ai",
		usageUrl: "https://api.kimi.ai/coding/v1/usages",
		searchUrl: "https://api.kimi.ai/coding/v1/search",
		oauthHost: "https://auth.kimi.ai",
		authOrigins: Object.freeze([
			"https://auth.kimi.ai",
			"https://www.kimi.ai",
			"https://kimi.ai"
		])
	})
});
const KIMI_REGIONS = Object.freeze(Object.keys(KIMI_REGION_SITES));
/**
* Validate a region ID.
* @param value - a stored or requested region; undefined is the default.
* @returns the region ID.
*/
function kimiRegionOf(value) {
	if (value === void 0) return DEFAULT_KIMI_REGION;
	if (typeof value !== "string" || !Object.hasOwn(KIMI_REGION_SITES, value)) throw new Error("Kimi Code subscription region is invalid");
	return value;
}
/** The fixed hosts of one region. */
function kimiRegionSite(region) {
	return KIMI_REGION_SITES[kimiRegionOf(region)];
}
const KIMI_CODE_API_PATHS = Object.freeze(["/coding", "/coding/v1"]);
/**
* The model base URL of a region for the protocol the installed pi-ai speaks:
* the catalog's base URL, which names the mainland-China site, moved to the
* region's API origin. A catalog base URL outside that site or those paths is
* refused, so a credential never goes to a path this module does not know.
* @param region - a stored or requested region; undefined is the default.
* @param catalogBaseUrl - the base URL of pi-ai's Kimi Code provider.
* @returns the base URL requests with this region's credential go to.
*/
function kimiRegionBaseUrl(region, catalogBaseUrl) {
	const site = kimiRegionSite(region);
	const mainland = KIMI_REGION_SITES[DEFAULT_KIMI_REGION].apiOrigin;
	const path = typeof catalogBaseUrl === "string" && catalogBaseUrl.startsWith(mainland) ? catalogBaseUrl.slice(mainland.length) : void 0;
	if (path === void 0 || !KIMI_CODE_API_PATHS.includes(path)) throw new Error("The installed pi-ai Kimi provider names an unexpected Kimi Code base URL");
	return `${site.apiOrigin}${path}`;
}
/**
* The region an auth resolution sends requests to, read from the base URL the
* provider put in it. Usage and search follow the model requests this way,
* from the same credential read. A base URL outside the table is refused, so
* a credential never goes to a host this table does not name.
* @param auth - `resolution.auth` from pi-ai's `getAuth`.
* @returns the region's fixed hosts.
*/
function kimiRegionSiteOfAuth(auth) {
	const baseUrl = auth?.baseUrl;
	if (baseUrl === void 0) return KIMI_REGION_SITES[DEFAULT_KIMI_REGION];
	const site = Object.values(KIMI_REGION_SITES).find((entry) => KIMI_CODE_API_PATHS.some((path) => `${entry.apiOrigin}${path}` === baseUrl));
	if (site === void 0) throw new Error("Kimi Code subscription region is not recognized");
	return site;
}
/** Every origin a device sign-in of either region may send the browser to. */
const KIMI_AUTH_ORIGINS = Object.freeze(Object.values(KIMI_REGION_SITES).flatMap((site) => site.authOrigins));
//#endregion
//#region src/credential-store.js
const abortIfNeeded = (options) => options?.signal?.throwIfAborted();
const clone$2 = (value) => value === void 0 ? void 0 : structuredClone(value);
const LEGAL_API_KEY = /^[\x21-\x7E]+$/u;
/**
* Kimi Code OAuth access tokens live only ~15 minutes and the upstream may
* reject a token shortly before its nominal expiry (processing delay, clock
* skew, or rotation). Report expiry this much earlier so pi-ai refreshes
* before the request enters the danger window instead of after a 401.
*/
const OAUTH_EXPIRY_LEEWAY_MS = 180 * 1e3;
function assertProvider(providerId) {
	if (providerId !== "kimi-subscription") throw new Error(`Kimi credential store does not own provider ${JSON.stringify(providerId)}`);
}
function assertCredential(value) {
	if (value === void 0) return void 0;
	if (value === null || typeof value !== "object") throw new Error("Kimi credential store received a malformed credential");
	if (value.region !== void 0 && !KIMI_REGIONS.includes(value.region)) throw new Error("Kimi credential store received an unknown Kimi Code region");
	if (value.type === "api_key") {
		if (typeof value.key !== "string" || value.key.length === 0 || !LEGAL_API_KEY.test(value.key)) throw new Error("Kimi credential store received a malformed API key");
		return {
			type: "api_key",
			key: value.key,
			...value.region === void 0 ? {} : { region: value.region }
		};
	}
	if (value.type === "oauth") {
		if (typeof value.access !== "string" || value.access.length === 0 || typeof value.refresh !== "string" || value.refresh.length === 0 || typeof value.expires !== "number" || !Number.isFinite(value.expires)) throw new Error("Kimi credential store received a malformed OAuth credential");
		return clone$2(value);
	}
	throw new Error("Kimi credential store received an unsupported credential type");
}
function parseCredential(value) {
	try {
		return assertCredential(JSON.parse(value));
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Kimi credential store received")) throw error;
		throw new Error("Kimi credential store contains malformed credential JSON", { cause: error });
	}
}
/** Adapt DSH's managed string credential service to pi-ai's typed store. */
var DshKimiCredentialStore = class {
	#chains = /* @__PURE__ */ new Map();
	#rejectedAccess;
	#rejectedDirty = false;
	constructor(credentials, ref) {
		if (credentials === void 0 || credentials === null) throw new Error("Kimi subscription authentication requires the DSH credentials service");
		this.credentials = credentials;
		this.ref = ref;
	}
	/**
	* Mark the current OAuth access token as rejected by the upstream (HTTP
	* 401). Synchronous on purpose: the next read reports the token as expired,
	* so pi-ai's double-checked refresh produces a fresh token for the retry.
	*/
	markAccessRejected() {
		this.#rejectedDirty = true;
	}
	#enqueue(providerId, operation, options) {
		assertProvider(providerId);
		const current = (this.#chains.get(providerId) ?? Promise.resolve()).catch(() => void 0).then(async () => {
			abortIfNeeded(options);
			return operation();
		});
		const tail = current.catch(() => void 0);
		this.#chains.set(providerId, tail);
		tail.finally(() => {
			if (this.#chains.get(providerId) === tail) this.#chains.delete(providerId);
		});
		return current;
	}
	async #read(providerId, options) {
		assertProvider(providerId);
		abortIfNeeded(options);
		const hit = await this.credentials.resolve(this.ref);
		abortIfNeeded(options);
		if (hit?.value === void 0 || hit.value === "") return void 0;
		const credential = parseCredential(hit.value);
		if (credential?.type !== "oauth") return credential;
		if (this.#rejectedDirty) {
			this.#rejectedDirty = false;
			this.#rejectedAccess = credential.access;
		}
		const expires = credential.access === this.#rejectedAccess ? 0 : credential.expires - OAUTH_EXPIRY_LEEWAY_MS;
		return {
			...credential,
			expires
		};
	}
	read(providerId, options) {
		return this.#enqueue(providerId, () => this.#read(providerId, options), options);
	}
	async list(options) {
		abortIfNeeded(options);
		const current = await this.read(PROVIDER, options);
		return current === void 0 ? [] : [{
			providerId: PROVIDER,
			type: current.type
		}];
	}
	modify(providerId, update, options) {
		return this.#enqueue(providerId, async () => {
			const current = await this.#read(providerId, options);
			const next = await update(clone$2(current));
			abortIfNeeded(options);
			if (next === void 0) return current;
			const validated = assertCredential(next);
			await this.credentials.set(this.ref, JSON.stringify(validated));
			abortIfNeeded(options);
			return clone$2(validated);
		}, options);
	}
	delete(providerId, options) {
		return this.#enqueue(providerId, async () => {
			await this.credentials.unset(this.ref);
			abortIfNeeded(options);
		}, options);
	}
};
/** Return only safe account state and bounded credential operations. */
function createKimiAuthService(models, store) {
	return Object.freeze({
		async status(options) {
			const current = await store.read(PROVIDER, options);
			if (current === void 0) return {
				authenticated: false,
				provider: PROVIDER
			};
			return {
				authenticated: true,
				provider: PROVIDER,
				method: current.type === "oauth" ? "oauth" : "api-key",
				region: kimiRegionOf(current.region),
				...current.type === "oauth" ? { expiresAt: current.expires } : {}
			};
		},
		login(interaction) {
			return models.login(PROVIDER, "oauth", interaction);
		},
		/** Store a key for the region it was created in; requests with it go there. */
		async setApiKey(apiKey, options) {
			abortIfNeeded(options);
			const value = typeof apiKey === "string" ? apiKey.trim() : "";
			if (value.length === 0 || !LEGAL_API_KEY.test(value)) throw new Error("Kimi Code subscription API key is invalid");
			const region = kimiRegionOf(options?.region);
			await store.modify(PROVIDER, async () => ({
				type: "api_key",
				key: value,
				region
			}), options);
			return this.status(options);
		},
		logout(options) {
			return models.logout(PROVIDER, options);
		}
	});
}
//#endregion
//#region src/shared-request.js
/**
* Resolve the ambient fetch at call time, never at plugin load. A sibling
* plugin in the same host may temporarily replace `globalThis.fetch` with a
* scoped proxy wrapper and dismantle that wrapper afterwards; a binding
* captured during `apply()` would otherwise freeze the stale wrapper (whose
* internal fallback is nulled on teardown) for the process lifetime, failing
* every request. Live lookup follows the restore and stays fetch-compatible
* even while such a wrapper is installed.
*/
function ambientFetch(input, init) {
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : void 0));
	if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
	return globalThis.fetch(input, {
		...init,
		headers
	});
}
/**
* Wait for a shared operation while keeping one caller's cancellation local to
* that caller. The shared promise continues for other subscribers and may still
* populate its cache.
*/
function waitForSharedRequest(promise, signal) {
	if (signal === void 0) return promise;
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then((value) => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		});
	});
}
//#endregion
//#region src/quota-window.js
const WINDOW_SECONDS = Object.freeze({
	minute: 60,
	hour: 3600,
	day: 86400,
	week: 604800
});
/** Match the same plan windows in the Host and the composer. A month is a calendar unit. */
function quotaWindowKey(window) {
	const duration = window?.duration;
	if (!Number.isFinite(duration) || duration <= 0) return void 0;
	if (window.unit === "month") return duration === 1 ? "monthly" : void 0;
	const factor = WINDOW_SECONDS[window.unit];
	if (!Number.isFinite(factor)) return void 0;
	switch (duration * factor) {
		case 5 * 3600: return "fiveHour";
		case 7 * 86400: return "sevenDay";
		default: return;
	}
}
//#endregion
//#region src/usage.js
/** The mainland-China endpoint; a credential's region picks the one it reads. */
const KIMI_USAGE_URL = kimiRegionSite(DEFAULT_KIMI_REGION).usageUrl;
const DEFAULT_USAGE_TTL_MS = 6e4;
const DEFAULT_USAGE_TIMEOUT_MS = 15e3;
const record$1 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const clone$1 = (value) => structuredClone(value);
function integer(value) {
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return Math.trunc(parsed);
	}
}
function nameFrom(value) {
	return record$1(value) && typeof value.name === "string" && value.name.length > 0 ? value.name : void 0;
}
function resetAtFrom(value) {
	return record$1(value) && typeof value.resetTime === "string" && value.resetTime.length > 0 ? value.resetTime : void 0;
}
function normalizeUnit(value) {
	switch (value) {
		case "TIME_UNIT_MINUTE": return "minute";
		case "TIME_UNIT_HOUR": return "hour";
		case "TIME_UNIT_DAY": return "day";
		case "TIME_UNIT_WEEK": return "week";
		case "TIME_UNIT_MONTH": return "month";
		default: return;
	}
}
function windowFrom(value) {
	if (!record$1(value)) return void 0;
	const duration = integer(value.duration);
	const unit = normalizeUnit(value.timeUnit);
	if (duration === void 0 || duration <= 0 || unit === void 0) return void 0;
	if (unit === "minute" && duration >= 60 && duration % 60 === 0) return {
		duration: duration / 60,
		unit: "hour"
	};
	return {
		duration,
		unit
	};
}
function usageRow(value, extra = {}) {
	if (!record$1(value)) return null;
	const used = integer(value.used);
	const limit = integer(value.limit);
	if (used === void 0 && limit === void 0) return null;
	const normalizedUsed = Math.max(0, used ?? 0);
	const normalizedLimit = Math.max(0, limit ?? 0);
	const remaining = Math.max(0, normalizedLimit - normalizedUsed);
	const remainingPercent = normalizedLimit > 0 ? Math.max(0, Math.min(100, remaining / normalizedLimit * 100)) : 0;
	return {
		...extra.name ?? nameFrom(value) ? { name: extra.name ?? nameFrom(value) } : {},
		...extra.window ? { window: extra.window } : {},
		used: normalizedUsed,
		limit: normalizedLimit,
		remaining,
		remainingPercent,
		...resetAtFrom(value) ? { resetAt: resetAtFrom(value) } : {}
	};
}
const FIXED_POINT_CENTS = 1e6;
function fixedPointToCents(value) {
	const cents = value / FIXED_POINT_CENTS;
	if (cents > 0 && cents < 1) return 1;
	return Math.round(cents);
}
function money(value) {
	if (!record$1(value)) return null;
	const cents = integer(value.priceInCents);
	if (cents === void 0) return null;
	return {
		cents,
		currency: typeof value.currency === "string" && value.currency.length > 0 ? value.currency : ""
	};
}
function boosterWallet(value) {
	if (!record$1(value) || !record$1(value.balance) || value.balance.type !== "BOOSTER") return null;
	const amount = integer(value.balance.amount);
	if (amount === void 0 || amount <= 0) return null;
	const amountLeft = integer(value.balance.amountLeft);
	const monthlyLimit = money(value.monthlyChargeLimit);
	const monthlyUsed = money(value.monthlyUsed);
	return {
		balanceCents: amountLeft === void 0 ? 0 : fixedPointToCents(amountLeft),
		totalCents: fixedPointToCents(amount),
		monthlyChargeLimitEnabled: value.monthlyChargeLimitEnabled === true,
		monthlyChargeLimitCents: monthlyLimit?.cents ?? 0,
		monthlyUsedCents: monthlyUsed?.cents ?? 0,
		currency: monthlyLimit?.currency || monthlyUsed?.currency || "USD"
	};
}
/** Round once in basis points so used and remaining always add up to 100%. */
function ratioUsageRow(value, window) {
	if (!record$1(value) || !Number.isFinite(value.used_ratio)) return null;
	const usedPoints = Math.round(Math.max(0, Math.min(1, value.used_ratio)) * 1e4);
	const usedPercent = usedPoints / 100;
	const remainingPercent = (1e4 - usedPoints) / 100;
	const reset = value.reset_time;
	return {
		window,
		used: usedPercent,
		limit: 100,
		remaining: remainingPercent,
		remainingPercent,
		usedPercent,
		...typeof reset === "string" && Number.isFinite(Date.parse(reset)) ? { resetAt: reset } : {}
	};
}
function addMonthlyBreakdown(row, total, code) {
	if (!record$1(code) || !Number.isFinite(code.used_ratio)) return;
	if (total.used_ratio < 0 || total.used_ratio > 1 || code.used_ratio < 0 || code.used_ratio > total.used_ratio) return;
	const totalPoints = Math.round(total.used_ratio * 1e4);
	if (row.limit <= 0 || Math.round(row.used / row.limit * 1e4) !== totalPoints) return;
	const resets = [
		row.resetAt,
		total.reset_time,
		code.reset_time
	].filter(Boolean);
	if (resets.some((reset) => typeof reset !== "string" || Date.parse(reset) !== Date.parse(resets[0]))) return;
	const codePoints = Math.round(code.used_ratio * 1e4);
	row.codeUsedPercent = codePoints / 100;
	row.kimiUsedPercent = (totalPoints - codePoints) / 100;
}
function mergeRatioWindows(summary, limits, usages) {
	const legacy = [summary, ...limits].filter(Boolean);
	const merge = (value, window) => {
		const incoming = ratioUsageRow(value, window);
		if (incoming === null) return null;
		const key = quotaWindowKey(window);
		const existing = legacy.find((row) => quotaWindowKey(row.window) === key);
		if (existing) {
			if (existing.resetAt === void 0 && incoming.resetAt) existing.resetAt = incoming.resetAt;
			return existing;
		}
		if (key === "fiveHour") limits.unshift(incoming);
		else limits.push(incoming);
		return incoming;
	};
	merge(usages.limit_5h, {
		duration: 5,
		unit: "hour"
	});
	merge(usages.limit_7d, {
		duration: 7,
		unit: "day"
	});
	const monthly = merge(usages.limit_month_total, {
		duration: 1,
		unit: "month"
	});
	if (monthly) addMonthlyBreakdown(monthly, usages.limit_month_total, usages.limit_month_code);
}
/** Normalize the official /usages payload into small client-owned JSON. */
function parseKimiUsage(payload) {
	if (!record$1(payload)) return {
		summary: null,
		limits: [],
		extraUsage: null
	};
	let summary = usageRow(payload.usage);
	if (summary !== null && summary.window === void 0) summary = {
		...summary,
		window: {
			duration: 1,
			unit: "week"
		}
	};
	const limits = [];
	if (Array.isArray(payload.limits)) for (const item of payload.limits) {
		if (!record$1(item)) continue;
		const row = usageRow(item.detail, {
			name: nameFrom(item),
			window: windowFrom(item.window)
		});
		if (row !== null) limits.push(row);
	}
	if (record$1(payload.usages)) mergeRatioWindows(summary, limits, payload.usages);
	return {
		summary,
		limits,
		extraUsage: boosterWallet(payload.boosterWallet)
	};
}
/** Derive a host-side Bearer header from an auth-models resolution. Never logged. */
function authorizationHeader(resolution) {
	const auth = resolution?.auth;
	if (!record$1(auth)) return void 0;
	if (typeof auth.apiKey === "string" && auth.apiKey.length > 0) return `Bearer ${auth.apiKey}`;
	if (!record$1(auth.headers)) return void 0;
	for (const [name, value] of Object.entries(auth.headers)) if (name.toLowerCase() === "authorization" && typeof value === "string" && value.length > 0) return value;
}
function statusError(status) {
	if (status === 401) return /* @__PURE__ */ new Error("Kimi Code subscription sign-in needs to be renewed");
	if (status === 402 || status === 403) return /* @__PURE__ */ new Error("Kimi Code subscription quota is currently unavailable");
	return /* @__PURE__ */ new Error("Could not read Kimi Code subscription usage");
}
/**
* Cached, single-flight usage reader. Credentials and response bodies stay
* host-only. Usage is read from the region the credential belongs to.
*/
function createKimiUsageReader({ getAuth, fetchImpl = ambientFetch, now = Date.now, ttlMs = DEFAULT_USAGE_TTL_MS, timeoutMs = DEFAULT_USAGE_TIMEOUT_MS } = {}) {
	if (typeof getAuth !== "function") throw new Error("Kimi usage reader requires getAuth");
	if (typeof fetchImpl !== "function") throw new Error("Kimi usage reader requires fetch");
	let cached;
	let inFlight;
	let generation = 0;
	const load = async (signal) => {
		signal?.throwIfAborted();
		const resolution = await getAuth();
		const authorization = authorizationHeader(resolution);
		if (authorization === void 0) throw new Error("Kimi Code subscription is not connected");
		const { usageUrl } = kimiRegionSiteOfAuth(resolution.auth);
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const requestSignal = signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
		const response = await fetchImpl(usageUrl, {
			headers: {
				Authorization: authorization,
				Accept: "application/json"
			},
			redirect: "error",
			signal: requestSignal
		});
		if (!response.ok) throw statusError(response.status);
		return {
			...parseKimiUsage(await response.json()),
			fetchedAt: now()
		};
	};
	return Object.freeze({
		async read({ force = false, signal } = {}) {
			signal?.throwIfAborted();
			if (!force && cached !== void 0 && now() - cached.fetchedAt < ttlMs) return clone$1(cached);
			const createPending = (requestSignal) => {
				const observedGeneration = generation;
				return load(requestSignal).then((value) => {
					if (generation === observedGeneration) cached = value;
					return value;
				});
			};
			if (force) return clone$1(await createPending(signal));
			const pending = inFlight ?? createPending();
			if (inFlight === void 0) {
				inFlight = pending;
				const clear = () => {
					if (inFlight === pending) inFlight = void 0;
				};
				pending.then(clear, clear);
			}
			return clone$1(await waitForSharedRequest(pending, signal));
		},
		invalidate() {
			generation += 1;
			cached = void 0;
		}
	});
}
//#endregion
//#region src/kimi-search.js
/** The mainland-China endpoint; a credential's region picks the one it searches. */
const KIMI_SEARCH_URL = kimiRegionSite(DEFAULT_KIMI_REGION).searchUrl;
const KIMI_SEARCH_PROVIDER_ID = "kimi-subscription";
const KIMI_AUTO_SEARCH_PROVIDER_ID = "kimi-subscription-auto";
const CODEX_AUTO_SEARCH_PROVIDER_ID = "codex-subscription-auto";
const DEFAULT_SEARCH_TIMEOUT_MS = 15e3;
const MAX_SOURCE_DATE = 64;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.length > 0 ? value : void 0;
const displayText = (value) => {
	const text = nonEmpty(value)?.replace(/\s+/gu, " ").trim();
	return text === void 0 || text.length === 0 ? void 0 : text;
};
const boundedDisplayText = (value, maximum) => {
	const text = displayText(value);
	if (text === void 0 || text.length <= maximum) return text;
	return `${text.slice(0, maximum - 1)}…`;
};
function sourceOf(value) {
	if (!record(value)) return void 0;
	const url = nonEmpty(value.url);
	if (url === void 0) return void 0;
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return void 0;
	const title = displayText(value.title) ?? displayText(value.site_name) ?? parsed.hostname;
	const snippet = displayText(value.snippet) ?? displayText(value.content);
	const publishedAt = boundedDisplayText(value.date, MAX_SOURCE_DATE);
	return {
		url,
		title,
		...snippet === void 0 ? {} : { snippet },
		...publishedAt === void 0 ? {} : { publishedAt }
	};
}
/** Normalize the official /search payload into the DSH citation shape. */
function parseKimiSearchResponse(value) {
	if (!record(value) || !Array.isArray(value.search_results)) throw new Error("Kimi returned a malformed search response");
	const seen = /* @__PURE__ */ new Set();
	const sources = [];
	for (const result of value.search_results) {
		const source = sourceOf(result);
		if (source === void 0 || seen.has(source.url)) continue;
		seen.add(source.url);
		sources.push(source);
	}
	return {
		sources,
		truncated: false
	};
}
/**
* Create the DSH web search provider backed only by the Kimi Code
* subscription /search endpoint of the credential's region. Credentials stay
* host-side.
*/
function createKimiSearchProvider({ getAuth, fetchImpl = ambientFetch, timeoutMs = DEFAULT_SEARCH_TIMEOUT_MS } = {}) {
	if (typeof getAuth !== "function") throw new Error("Kimi search provider requires getAuth");
	if (typeof fetchImpl !== "function") throw new Error("Kimi search provider requires fetch");
	return Object.freeze({
		id: KIMI_SEARCH_PROVIDER_ID,
		available: () => true,
		async search(request, signal) {
			signal?.throwIfAborted();
			const resolution = await getAuth();
			const authorization = authorizationHeader(resolution);
			if (authorization === void 0) throw new WebError("Kimi Code subscription is not connected", "WEB_PROVIDER_CREDENTIAL_MISSING");
			let site;
			try {
				site = kimiRegionSiteOfAuth(resolution.auth);
			} catch (error) {
				throw new WebError("Kimi Code subscription region is not recognized", "WEB_PROVIDER_ERROR", { cause: error });
			}
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const requestSignal = signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
			let response;
			try {
				response = await fetchImpl(site.searchUrl, {
					method: "POST",
					redirect: "error",
					headers: {
						Authorization: authorization,
						Accept: "application/json",
						"Content-Type": "application/json"
					},
					body: JSON.stringify({ text_query: request.query }),
					signal: requestSignal
				});
			} catch (error) {
				if (signal?.aborted || error?.name === "AbortError") throw new WebError("Kimi search aborted", "WEB_ABORTED", { cause: error });
				throw new WebError("Kimi search request failed", "WEB_PROVIDER_ERROR", { cause: error });
			}
			if (!response.ok) throw response.status === 401 || response.status === 403 ? new WebError("Kimi Code subscription sign-in needs to be renewed", "WEB_PROVIDER_CREDENTIAL_MISSING") : new WebError(`Kimi search request failed (HTTP ${response.status})`, "WEB_PROVIDER_ERROR");
			let value;
			try {
				value = await response.json();
			} catch (error) {
				throw new WebError("Kimi returned an unreadable search response", "WEB_PROVIDER_ERROR", { cause: error });
			}
			try {
				return parseKimiSearchResponse(value);
			} catch (error) {
				throw new WebError("Kimi returned a malformed search response", "WEB_PROVIDER_ERROR", { cause: error });
			}
		}
	});
}
/**
* Route each request by its initiating model without changing the user's
* explicit overrides: Kimi models use the Kimi subscription search, Codex
* models delegate to the Codex subscription auto provider when it is
* registered, and every other model falls back to the DSH default provider.
*/
function createKimiAutoSearchProvider(options) {
	return Object.freeze({
		id: KIMI_AUTO_SEARCH_PROVIDER_ID,
		available: () => true,
		async search(request, signal) {
			if (options.resolveModelProvider?.() === "kimi-subscription") return options.kimi.search(request, signal);
			const modelProvider = options.resolveModelProvider?.();
			const codex = options.resolveCodexProvider?.();
			if (modelProvider === "openai-codex" && codex !== void 0 && codex.available() === true) return codex.search(request, signal);
			const provider = options.resolveDshProvider?.();
			if (provider === void 0 || provider.id === "kimi-subscription-auto" || provider.id === "kimi-subscription" || provider.available() !== true) throw new WebError("DSH default search is unavailable", "WEB_PROVIDER_UNAVAILABLE");
			return provider.search(request, signal);
		}
	});
}
const WEB_ENTRY_ID$1 = "web";
const DSH_SEARCH_PROVIDER_FALLBACK$1 = "deepseek-official";
/**
* Resolve the fallback provider id for non-Kimi/non-Codex models. When a
* profile patch points the DSH base configuration at one of this plugin's own
* providers, fall through to the built-in DeepSeek search instead of
* delegating to ourselves.
*/
function resolveDshSearchProviderId(baseId) {
	return baseId === "kimi-subscription" || baseId === "kimi-subscription-auto" ? DSH_SEARCH_PROVIDER_FALLBACK$1 : baseId;
}
/**
* Mirror the Codex subscription's search-provider switcher: write the chosen
* provider id into the DSH web runtime's single search slot. Two safeguards
* keep this plugin from fighting another subscription plugin for the slot:
*
* - `isForeignManaged` (e.g. the Codex subscription plugin's providers are
*   registered) makes every selection a no-op. That plugin re-writes its own
*   choice whenever the web runtime restarts, so contesting the slot would
*   restart-cycle the web runtime indefinitely.
* - The `default` selection is deliberately passive and only restores a
*   provider this switcher previously took over from.
*/
function createKimiSearchProviderSwitcher(loader, { isForeignManaged, logger } = {}) {
	const webEntry = () => [...loader.entries()].find((entry) => entry.options?.id === WEB_ENTRY_ID$1);
	let captured;
	let warned = false;
	const update = async (provider) => {
		const entry = webEntry();
		const fiber = entry?.fiber;
		if (entry === void 0 || fiber === void 0 || typeof fiber.update !== "function") throw new Error("DSH web runtime is unavailable");
		const currentConfig = fiber.config ?? entry.options?.config ?? {};
		if (currentConfig.searchProvider === provider) return;
		await fiber.update({
			...currentConfig,
			searchProvider: provider
		}, true);
	};
	return Object.freeze({ async select(selection) {
		if (isForeignManaged?.() === true) {
			if (!warned && selection !== "default") {
				warned = true;
				logger?.warn?.("another subscription plugin manages the DSH web search provider; the Kimi search provider selection is inactive");
			}
			return;
		}
		const entry = webEntry();
		if (entry === void 0) throw new Error("DSH web runtime is unavailable");
		const currentConfig = entry.fiber?.config ?? entry.options?.config ?? {};
		const ours = currentConfig.searchProvider === "kimi-subscription" || currentConfig.searchProvider === "kimi-subscription-auto";
		if (selection === "kimi" || selection === "auto") {
			if (!ours && currentConfig.searchProvider !== void 0) captured = currentConfig.searchProvider;
			await update(selection === "kimi" ? KIMI_SEARCH_PROVIDER_ID : KIMI_AUTO_SEARCH_PROVIDER_ID);
			return;
		}
		if (ours && captured !== void 0) {
			const restore = captured;
			captured = void 0;
			await update(restore);
		}
	} });
}
kimiRegionSite(DEFAULT_KIMI_REGION).oauthHost;
const KIMI_OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const REQUEST_TIMEOUT_MS = 3e4;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_IN_SECONDS = 900;
const EXCHANGE_MAX_RETRIES = 3;
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const ZSTD_MAGIC = Buffer.from([
	40,
	181,
	47,
	253
]);
/** One typed failure so the UI can name the step without seeing provider text. */
var KimiOAuthError = class extends Error {
	constructor(code, message, options) {
		super(message, options);
		this.name = "KimiOAuthError";
		this.code = code;
	}
};
/** Public failure reasons the browser is allowed to see; never provider text. */
const LOGIN_REASON_BY_CODE = Object.freeze({
	"oauth/denied": "denied",
	"oauth/expired": "expired",
	"oauth/unreachable": "unreachable",
	"oauth/exchange": "exchange",
	"oauth/response": "response",
	"oauth/network": "network",
	"oauth/aborted": "aborted"
});
/**
* Name the failing step of a login without exposing provider output.
* pi-ai wraps our errors in `ModelsError`, so the cause chain is walked.
* @param error - whatever the login rejected with.
* @returns a public reason token, or undefined when nothing is recognized.
*/
function classifyKimiOAuthFailure(error) {
	let current = error;
	for (let depth = 0; depth < 6 && current !== null && typeof current === "object"; depth += 1) {
		const reason = LOGIN_REASON_BY_CODE[current.code];
		if (reason !== void 0) return reason;
		current = current.cause;
	}
}
const formUrlEncode = (fields) => new URLSearchParams(fields).toString();
const tryJson = (text) => {
	try {
		const value = JSON.parse(text);
		return value !== null && typeof value === "object" ? value : void 0;
	} catch {
		return;
	}
};
const inflate = (buffer, kind) => {
	const options = { maxOutputLength: MAX_DECODED_BYTES };
	if (kind === "gzip") return gunzipSync(buffer, options);
	if (kind === "deflate") return inflateSync(buffer, options);
	if (kind === "br") return brotliDecompressSync(buffer, options);
	if (kind === "zstd" && typeof zstdDecompressSync === "function") return zstdDecompressSync(buffer, options);
};
/**
* Parse a response body that may still be compressed.
*
* The declared encoding is only a hint: a body is decoded by its magic number
* first (gzip, zstd) and by its header second, so a proxy that forwards
* compressed bytes while dropping the header cannot break a token exchange.
* @param buffer - raw response body.
* @param headerEncoding - `Content-Encoding` as the response reported it.
* @returns the parsed object, or undefined when nothing readable came back.
*/
function decodeJsonBody(buffer, headerEncoding) {
	const direct = tryJson(buffer.toString("utf8"));
	if (direct !== void 0) return direct;
	const declared = String(headerEncoding ?? "").trim().toLowerCase();
	const kinds = [];
	if (buffer.length >= 2 && buffer[0] === 31 && buffer[1] === 139) kinds.push("gzip");
	else if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ZSTD_MAGIC)) kinds.push("zstd");
	else if (declared === "gzip" || declared === "x-gzip") kinds.push("gzip");
	else if (declared === "deflate") kinds.push("deflate");
	else if (declared === "br") kinds.push("br");
	else if (declared === "zstd") kinds.push("zstd");
	for (const kind of kinds) {
		let decoded;
		try {
			decoded = inflate(buffer, kind);
		} catch {
			continue;
		}
		if (decoded === void 0) continue;
		const parsed = tryJson(decoded.toString("utf8"));
		if (parsed !== void 0) return parsed;
	}
}
const abortError = (cause) => new KimiOAuthError("oauth/aborted", "Kimi Code authorization was cancelled", { cause });
/** Abort-aware sleep used between device-code polls. */
const sleep = (ms, signal) => new Promise((resolve, reject) => {
	if (signal?.aborted) {
		reject(abortError(signal.reason));
		return;
	}
	const onAbort = () => {
		clearTimeout(timer);
		reject(abortError(signal.reason));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
});
const requestSignal = (signal) => signal === void 0 ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
/**
* Perform one OAuth request and read its JSON body.
* @param fetchImpl - transport, resolved per call so a host wrapper swap is followed.
* @param url - absolute endpoint.
* @param init - fetch init; headers are completed with the identity request.
* @param signal - caller cancellation.
* @returns the response and its parsed body (undefined when unreadable).
*/
async function requestJson(fetchImpl, url, init, signal) {
	let response;
	try {
		response = await fetchImpl(url, {
			...init,
			redirect: "error",
			headers: {
				Accept: "application/json",
				"accept-encoding": "identity",
				...init?.headers
			},
			signal: requestSignal(signal)
		});
	} catch (error) {
		if (signal?.aborted) throw abortError(error);
		throw new KimiOAuthError("oauth/network", "Kimi Code authorization could not reach the Kimi authorization server", { cause: error });
	}
	const buffer = Buffer.from(await response.arrayBuffer());
	return {
		response,
		payload: decodeJsonBody(buffer, response.headers.get("content-encoding"))
	};
}
const describeOauthError = (payload) => {
	const description = typeof payload?.error_description === "string" ? payload.error_description : "";
	return description === "" ? "" : `: ${description}`;
};
function readDeviceAuthorization(payload) {
	const deviceCode = payload?.device_code;
	const userCode = payload?.user_code;
	const verificationUri = payload?.verification_uri;
	const verificationUriComplete = payload?.verification_uri_complete;
	if (typeof deviceCode !== "string" || deviceCode === "" || typeof userCode !== "string" || userCode === "" || typeof verificationUri !== "string" || verificationUri === "" || typeof verificationUriComplete !== "string" || verificationUriComplete === "") throw new KimiOAuthError("oauth/response", "Kimi Code device authorization response is missing fields");
	const interval = Number(payload.interval);
	const expiresIn = Number(payload.expires_in);
	return {
		deviceCode,
		userCode,
		verificationUri,
		verificationUriComplete,
		intervalSeconds: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_SECONDS,
		expiresInSeconds: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS
	};
}
/** Read a token response, reusing the previous refresh token when none is rotated in. */
function readToken(payload, operation, previousRefresh, region) {
	const access = payload?.access_token;
	const refresh = typeof payload?.refresh_token === "string" && payload.refresh_token !== "" ? payload.refresh_token : previousRefresh;
	const expiresIn = Number(payload?.expires_in);
	if (typeof access !== "string" || access === "" || typeof refresh !== "string" || refresh === "" || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new KimiOAuthError("oauth/response", `Kimi Code token ${operation} response is missing fields`);
	return {
		type: "oauth",
		access,
		refresh,
		expires: Date.now() + expiresIn * 1e3,
		region
	};
}
/**
* Build the OAuth methods pi-ai's `Models` drives: `login`, `refresh`, `toAuth`.
* @param options - `catalogBaseUrl`, the base URL of the installed pi-ai Kimi
*   Code provider, which `toAuth` moves to the token's region; and transport,
*   clock, and sleep overrides for tests.
* @returns frozen OAuth provider methods.
*/
function createKimiOAuth({ catalogBaseUrl, fetchImpl = (...args) => globalThis.fetch(...args), now = Date.now, pause = sleep } = {}) {
	if (typeof fetchImpl !== "function") throw new Error("Kimi OAuth requires fetch");
	kimiRegionBaseUrl(DEFAULT_KIMI_REGION, catalogBaseUrl);
	const exchange = async (host, region, device, signal) => {
		const { response, payload } = await requestJson(fetchImpl, `${host}/api/oauth/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: formUrlEncode({
				client_id: KIMI_OAUTH_CLIENT_ID,
				device_code: device.deviceCode,
				grant_type: DEVICE_CODE_GRANT
			})
		}, signal);
		if (response.ok) {
			if (typeof payload?.access_token === "string") return {
				kind: "token",
				credential: readToken(payload, "poll", void 0, region)
			};
			throw new KimiOAuthError("oauth/response", `Kimi Code device token response could not be read (status ${response.status})`);
		}
		const error = payload?.error;
		if (error === "authorization_pending") return { kind: "pending" };
		if (error === "slow_down") return { kind: "slow_down" };
		if (error === "expired_token") throw new KimiOAuthError("oauth/expired", "Kimi Code device authorization expired. Please restart login.");
		if (error === "access_denied") throw new KimiOAuthError("oauth/denied", "Kimi Code login was denied");
		if (payload === void 0) throw new KimiOAuthError("oauth/response", `Kimi Code device token response could not be read (status ${response.status})`);
		const failure = new KimiOAuthError("oauth/exchange", `Kimi Code device token request failed (status ${response.status})${describeOauthError(payload)}`);
		failure.retryable = response.status === 429 || response.status >= 500;
		throw failure;
	};
	const pollForToken = async (host, region, device, signal) => {
		const deadline = now() + device.expiresInSeconds * 1e3;
		let intervalMs = Math.max(1, device.intervalSeconds) * 1e3;
		let failures = 0;
		await pause(intervalMs, signal);
		for (;;) {
			if (signal?.aborted) throw abortError(signal.reason);
			if (now() >= deadline) throw new KimiOAuthError("oauth/expired", "Kimi Code device authorization expired. Please restart login.");
			let outcome;
			try {
				outcome = await exchange(host, region, device, signal);
			} catch (error) {
				if (!(error instanceof KimiOAuthError && error.retryable === true) || failures >= EXCHANGE_MAX_RETRIES) throw error;
				failures += 1;
				await pause(1e3 * 2 ** (failures - 1), signal);
				continue;
			}
			if (outcome.kind === "token") return outcome.credential;
			if (outcome.kind === "slow_down") intervalMs += 5e3;
			await pause(intervalMs, signal);
		}
	};
	return Object.freeze({
		name: "Kimi Code (subscription)",
		isSubscription: true,
		loginLabel: "Sign in with Kimi Code",
		async login(interaction) {
			const signal = interaction?.signal;
			const region = kimiRegionOf(interaction?.region);
			const host = kimiRegionSite(region).oauthHost;
			const { response, payload } = await requestJson(fetchImpl, `${host}/api/oauth/device_authorization`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: formUrlEncode({ client_id: KIMI_OAUTH_CLIENT_ID })
			}, signal);
			if (!response.ok) throw new KimiOAuthError("oauth/unreachable", `Kimi Code device authorization failed (status ${response.status})${describeOauthError(payload)}`);
			if (payload === void 0) throw new KimiOAuthError("oauth/response", "Kimi Code device authorization response could not be read");
			const device = readDeviceAuthorization(payload);
			interaction?.notify?.({
				type: "device_code",
				userCode: device.userCode,
				verificationUri: device.verificationUriComplete,
				intervalSeconds: device.intervalSeconds,
				expiresInSeconds: device.expiresInSeconds
			});
			return await pollForToken(host, region, device, signal);
		},
		async refresh(credential, signal) {
			const region = kimiRegionOf(credential.region);
			const host = kimiRegionSite(region).oauthHost;
			let lastError;
			for (let attempt = 0; attempt <= EXCHANGE_MAX_RETRIES; attempt += 1) {
				if (attempt > 0) await pause(1e3 * 2 ** (attempt - 1), signal);
				if (signal?.aborted) throw abortError(signal.reason);
				const { response, payload } = await requestJson(fetchImpl, `${host}/api/oauth/token`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: formUrlEncode({
						client_id: KIMI_OAUTH_CLIENT_ID,
						grant_type: "refresh_token",
						refresh_token: credential.refresh
					})
				}, signal);
				if (response.ok && typeof payload?.access_token === "string") return readToken(payload, "refresh", credential.refresh, region);
				if (response.status === 401 || response.status === 403 || payload?.error === "invalid_grant") throw new KimiOAuthError("oauth/refresh-rejected", `Kimi Code token refresh unauthorized (status ${response.status})${describeOauthError(payload)}`);
				if ((response.status === 429 || response.status >= 500) && attempt < EXCHANGE_MAX_RETRIES) {
					lastError = new KimiOAuthError("oauth/exchange", `Kimi Code token refresh failed with status ${response.status}`);
					continue;
				}
				throw new KimiOAuthError("oauth/exchange", `Kimi Code token refresh failed with status ${response.status}${describeOauthError(payload)}`);
			}
			throw lastError ?? new KimiOAuthError("oauth/exchange", "Kimi Code token refresh failed");
		},
		async toAuth(credential) {
			return {
				headers: { Authorization: `Bearer ${credential.access}` },
				baseUrl: kimiRegionBaseUrl(credential.region, catalogBaseUrl)
			};
		}
	});
}
//#endregion
//#region src/login-coordinator.js
const TERMINAL_PHASES = /* @__PURE__ */ new Set([
	"authenticated",
	"failed",
	"cancelled"
]);
const ALLOWED_AUTH_ORIGINS = new Set(KIMI_AUTH_ORIGINS);
const publicClone = (value) => structuredClone(value);
const asObject = (value) => value !== null && typeof value === "object" ? value : {};
const ok = (value) => ({
	ok: true,
	value
});
const badRequest = (message) => ({
	ok: false,
	error: {
		code: "bad-request",
		message,
		details: { issues: [] }
	}
});
const deferred = () => {
	let resolve;
	let reject;
	return {
		promise: new Promise((onResolve, onReject) => {
			resolve = onResolve;
			reject = onReject;
		}),
		resolve,
		reject
	};
};
/** Restrict browser-visible login links to official Kimi HTTPS origins. */
function assertKimiAuthUrl(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Kimi auth URL is invalid");
	}
	if (url.protocol !== "https:" || !ALLOWED_AUTH_ORIGINS.has(url.origin) || url.username !== "" || url.password !== "") throw new Error("Kimi auth URL must use an official Kimi HTTPS origin");
	return url.href;
}
/** Own one host-side device-code login without exposing tokens to the client. */
var KimiLoginCoordinator = class {
	#sessions = /* @__PURE__ */ new Map();
	#activeId;
	constructor(auth, options = {}) {
		this.auth = auth;
		this.createId = options.createId ?? randomUUID;
	}
	async accountStatus(options) {
		return publicClone(await this.auth.status(options));
	}
	/** Start a device sign-in on one region's authorization server, or return the one in progress. */
	async start({ region } = {}) {
		const loginRegion = kimiRegionOf(region);
		const active = this.#activeId === void 0 ? void 0 : this.#sessions.get(this.#activeId);
		if (active !== void 0 && !TERMINAL_PHASES.has(active.view.phase)) return this.read(active.view.id);
		if (active !== void 0) this.#sessions.delete(active.view.id);
		const id = this.createId();
		const ready = deferred();
		const controller = new AbortController();
		const session = {
			controller,
			ready,
			view: {
				id,
				provider: PROVIDER,
				phase: "starting",
				authenticated: false
			}
		};
		this.#sessions.set(id, session);
		this.#activeId = id;
		const publishReady = () => ready.resolve(publicClone(session.view));
		const interaction = {
			region: loginRegion,
			signal: controller.signal,
			prompt: async () => {
				throw new Error("Kimi device login unexpectedly requested interactive input");
			},
			notify: (event) => {
				if (controller.signal.aborted) return;
				if (event.type === "device_code") {
					const userCode = typeof event.userCode === "string" ? event.userCode : "";
					if (userCode.length === 0) throw new Error("Kimi device login returned no user code");
					session.view = {
						...session.view,
						phase: "waiting_device",
						deviceCode: {
							userCode,
							verificationUri: assertKimiAuthUrl(event.verificationUri),
							...typeof event.intervalSeconds === "number" ? { intervalSeconds: event.intervalSeconds } : {},
							...typeof event.expiresInSeconds === "number" ? { expiresInSeconds: event.expiresInSeconds } : {}
						}
					};
				} else session.view = {
					...session.view,
					message: String(event.message ?? "")
				};
				publishReady();
			}
		};
		session.run = Promise.resolve().then(() => this.auth.login(interaction)).then(async () => {
			if (controller.signal.aborted) return;
			const status = await this.auth.status();
			session.view = {
				id,
				provider: PROVIDER,
				phase: "authenticated",
				authenticated: status.authenticated === true
			};
		}).catch((error) => {
			if (controller.signal.aborted) {
				session.view = {
					id,
					provider: PROVIDER,
					phase: "cancelled",
					authenticated: false
				};
				return;
			}
			const failureReason = classifyKimiOAuthFailure(error);
			session.view = {
				id,
				provider: PROVIDER,
				phase: "failed",
				authenticated: false,
				error: "Kimi login failed",
				...failureReason === void 0 ? {} : { reason: failureReason }
			};
			session.hostError = error;
		}).finally(publishReady);
		return ready.promise;
	}
	read(id) {
		const session = this.#sessions.get(id);
		if (session === void 0) throw new Error("unknown Kimi login");
		return publicClone(session.view);
	}
	async cancel(id) {
		const session = this.#sessions.get(id);
		if (session === void 0) throw new Error("unknown Kimi login");
		if (!TERMINAL_PHASES.has(session.view.phase)) {
			session.view = {
				id,
				provider: PROVIDER,
				phase: "cancelled",
				authenticated: false
			};
			session.controller.abort(/* @__PURE__ */ new Error("Kimi login cancelled"));
		}
		return this.read(id);
	}
	async setApiKey(value, options) {
		if (this.#activeId !== void 0) {
			const active = this.#sessions.get(this.#activeId);
			if (active !== void 0 && !TERMINAL_PHASES.has(active.view.phase)) await this.cancel(active.view.id);
		}
		return this.auth.setApiKey(value, options);
	}
	async logout(options) {
		if (this.#activeId !== void 0) {
			const active = this.#sessions.get(this.#activeId);
			if (active !== void 0 && !TERMINAL_PHASES.has(active.view.phase)) await this.cancel(active.view.id);
		}
		await this.auth.logout(options);
		return this.accountStatus(options);
	}
};
/** Map the loopback-only DSH Connection channel onto account, usage, and plugin services. */
function createKimiRpcHandler(coordinator, { usageReader, pluginManager, searchPreference } = {}) {
	const preferenceStatus = () => ({
		searchProvider: searchPreference?.get() ?? "default",
		writable: searchPreference?.writable() === true,
		codexDetected: searchPreference?.codexDetected?.() === true
	});
	return async (endpoint, payload, signal) => {
		try {
			signal.throwIfAborted();
			const input = asObject(payload);
			if (endpoint === "status") return ok(await coordinator.accountStatus({ signal }));
			if (endpoint === "login/start") return ok(await coordinator.start({ region: input.region }));
			if (endpoint === "login/status") return ok(coordinator.read(input.id));
			if (endpoint === "login/cancel") return ok(await coordinator.cancel(input.id));
			if (endpoint === "usage") {
				if (usageReader === void 0) throw new Error("Kimi usage is unavailable");
				return ok(await usageReader.read({
					force: input.force === true,
					signal
				}));
			}
			if (endpoint === "plugin/version") {
				if (pluginManager === void 0) throw new Error("Kimi plugin version is unavailable");
				return ok(await pluginManager.read({
					force: input.force === true,
					signal
				}));
			}
			if (endpoint === "plugin/update") {
				if (pluginManager === void 0) throw new Error("Kimi plugin update is unavailable");
				return ok(await pluginManager.update({ signal }));
			}
			if (endpoint === "preferences/status") return ok(preferenceStatus());
			if (endpoint === "preferences/update") {
				if (searchPreference === void 0 || searchPreference.writable() !== true) throw new Error("Kimi search preference is unavailable");
				await searchPreference.set(input.searchProvider);
				return ok(preferenceStatus());
			}
			if (endpoint === "api-key/set") {
				const status = await coordinator.setApiKey(input.apiKey, {
					signal,
					region: input.region
				});
				usageReader?.invalidate();
				return ok(status);
			}
			if (endpoint === "logout") {
				const status = await coordinator.logout({ signal });
				usageReader?.invalidate();
				return ok(status);
			}
			return badRequest(`unknown Kimi auth endpoint: ${endpoint}`);
		} catch (error) {
			if (signal.aborted) throw error;
			const message = error instanceof Error && /^(unknown Kimi|Kimi login|Kimi usage|Kimi plugin|Kimi search preference|Kimi Code subscription|Invalid search provider|Could not read Kimi Code subscription usage)/u.test(error.message) ? error.message : "Kimi request failed";
			return badRequest(message);
		}
	};
}
//#endregion
//#region src/pi-ai-runtime.js
const AUTH_REJECTION = /\b401\b|invalid_authentication/iu;
const isAuthRejection = (error) => AUTH_REJECTION.test(String(error?.message ?? error));
const MODEL_ACCESS_REJECTION = /does not have access to\s+["'“]?([A-Za-z0-9][A-Za-z0-9._-]*)/iu;
const TIER_REJECTION = /higher-tier Kimi Code plans|kimi\.(?:com|ai)\/code\?from=/iu;
const FALLBACK_MODEL = "kimi-for-coding";
/**
* Explain a Kimi plan rejection for a model this subscription cannot call.
*
* The replacement sentence must not read as any other failure the host knows:
* it deliberately carries no HTTP status and none of the words the classifier
* matches for quota, rate limits, timeouts, or transport faults. That keeps the
* failure out of the authentication category — and out of its retry policy,
* which cannot help here — so the sentence reaches the user verbatim.
* @param message - provider failure text, as the host would classify it.
* @returns the replacement sentence, or undefined when this is a different failure.
*/
function explainKimiModelEntitlement(message) {
	const text = typeof message === "string" ? message : "";
	if (text === "") return void 0;
	const match = MODEL_ACCESS_REJECTION.exec(text);
	const model = match === null ? void 0 : match[1].replace(/[.\-_]+$/u, "");
	if (model === void 0 && !TIER_REJECTION.test(text)) return void 0;
	const subject = model === void 0 ? "当前 Kimi Code 订阅档位不包含本次请求的模型" : `当前 Kimi Code 订阅档位不包含模型「${model}」`;
	const named = model === void 0 ? "this model" : `"${model}"`;
	return `${subject}，请改用 ${FALLBACK_MODEL}（K2.8 Preview），或升级 Kimi Code 档位。这不是密钥或登录问题。 / Your Kimi Code plan does not include ${named}; select ${FALLBACK_MODEL} (K2.8 Preview) or upgrade your plan. This is a plan limit, not a credential problem.`;
}
const TERMINAL_EVENTS = /* @__PURE__ */ new Set(["error", "done"]);
/**
* Replace a plan rejection inside a terminal pi-ai event.
*
* pi-ai reports failures as terminal events carrying the assistant message that
* holds `errorMessage`; the host reads that field to classify the failure, so
* rewriting it here is what changes both the wording and the category.
* @param event - one event yielded by a pi-ai stream.
* @returns the same event, or a copy whose carrier explains the plan limit.
*/
function explainEntitlementEvent(event) {
	if (event === null || typeof event !== "object" || !TERMINAL_EVENTS.has(event.type)) return event;
	for (const key of ["error", "message"]) {
		const carrier = event[key];
		if (carrier === null || typeof carrier !== "object") continue;
		const explained = explainKimiModelEntitlement(carrier.errorMessage);
		if (explained === void 0) continue;
		return {
			...event,
			[key]: {
				...carrier,
				errorMessage: explained
			}
		};
	}
	return event;
}
const LOW_HIGH_MAX_THINKING_LEVEL_MAP = Object.freeze({
	off: null,
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max"
});
const K28_PREVIEW_MODEL_PATCH = Object.freeze({
	name: "Kimi K2.8 Preview",
	contextWindow: 1048576,
	thinkingLevelMap: LOW_HIGH_MAX_THINKING_LEVEL_MAP
});
const K27_CODE_HIGHSPEED_MODEL_PATCH = Object.freeze({
	name: "Kimi K2.7 Code Highspeed",
	reasoning: false,
	thinkingLevelMap: Object.freeze({
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: null
	})
});
const KIMI_CODE_MODEL_PATCHES = /* @__PURE__ */ new Map([["kimi-for-coding", K28_PREVIEW_MODEL_PATCH], ["kimi-for-coding-highspeed", K27_CODE_HIGHSPEED_MODEL_PATCH]]);
const withKimiCodeMetadata = (model) => {
	const patch = KIMI_CODE_MODEL_PATCHES.get(model.id);
	return patch === void 0 ? model : Object.freeze({
		...model,
		...patch
	});
};
const ADDITIONAL_K3_MODELS = /* @__PURE__ */ new Map([
	["k3.2-flash", "Kimi K3.2 Flash"],
	["k3.1-pro", "Kimi K3.1 Pro"],
	["k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed"]
]);
const ADDITIONAL_K3_MODEL_PATCH = Object.freeze({
	contextWindow: 1048576,
	thinkingLevelMap: LOW_HIGH_MAX_THINKING_LEVEL_MAP,
	cost: Object.freeze({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0
	})
});
/**
* Keep pi-ai's own entries when available and fill gaps in Kimi Code order.
* @param catalog - pi-ai's Kimi Code models, in catalog order.
* @returns the expanded catalog, or the original if it lacks a `k3` template.
*/
function withAdditionalK3Models(catalog) {
	const k3 = catalog.find((model) => model.id === "k3");
	if (k3 === void 0) return catalog;
	const additions = Array.from(ADDITIONAL_K3_MODELS, ([id, name]) => catalog.find((model) => model.id === id) ?? {
		...k3,
		...ADDITIONAL_K3_MODEL_PATCH,
		id,
		name
	});
	const models = catalog.filter((model) => !ADDITIONAL_K3_MODELS.has(model.id));
	models.splice(models.indexOf(k3), 0, ...additions);
	return models;
}
/**
* Observe a pi-ai event stream and report an upstream authentication
* rejection (HTTP 401) that occurs before any chunk was produced. Mid-stream
* failures do not mark the token: the request had already been accepted.
* All other stream behavior, including `.result()`, passes through untouched.
*/
function guardKimiStreamAuthRejection(stream, onAuthRejected) {
	if (stream === null || typeof stream !== "object") return stream;
	let observed = false;
	return new Proxy(stream, { get(target, prop, receiver) {
		if (prop === Symbol.asyncIterator) return () => {
			const iterator = Reflect.get(target, Symbol.asyncIterator).call(target);
			return {
				next: async (...args) => {
					try {
						const item = await iterator.next(...args);
						observed = true;
						if (item === null || typeof item !== "object" || item.done === true) return item;
						const value = explainEntitlementEvent(item.value);
						return value === item.value ? item : {
							...item,
							value
						};
					} catch (error) {
						if (!observed && isAuthRejection(error)) onAuthRejected?.();
						throw error;
					}
				},
				...typeof iterator.return === "function" ? { return: (...args) => iterator.return(...args) } : {},
				...typeof iterator.throw === "function" ? { throw: (...args) => iterator.throw(...args) } : {}
			};
		};
		const value = Reflect.get(target, prop, receiver);
		return typeof value === "function" ? value.bind(target) : value;
	} });
}
/**
* Add the region's base URL to an API-key resolution. pi-ai sends a request to
* the base URL its auth resolution names instead of the catalog's, so a stored
* key reaches the region it was connected to, as an OAuth token does through
* `toAuth`.
* @param apiKey - pi-ai's API-key auth for Kimi Code.
* @param catalogBaseUrl - the base URL of pi-ai's Kimi Code provider.
* @returns the same auth, with each resolution naming its region's base URL.
*/
function withKimiRegionBaseUrl(apiKey, catalogBaseUrl) {
	return Object.freeze({
		...apiKey,
		async resolve(input) {
			const resolution = await apiKey.resolve(input);
			if (resolution === void 0) return void 0;
			const baseUrl = kimiRegionBaseUrl(input?.credential?.region, catalogBaseUrl);
			return {
				...resolution,
				auth: {
					...resolution.auth,
					baseUrl
				}
			};
		}
	});
}
/**
* Reuse pi-ai's Kimi Code protocol, catalog, and API-key resolution while
* giving the DSH subscription route an identity distinct from the generic
* kimi-coding route. API-key and OAuth auth are both subscription
* credentials; ambient Kimi platform credentials are disabled by the plugin's
* auth context.
*
* OAuth is this plugin's own implementation (`./kimi-oauth.js`): pi-ai's uses
* the ambient transport, which cannot be relied on to deliver an unencoded
* body while no credential exists yet.
*
* The catalog keeps pi-ai's mainland-China base URL. Both auth methods name
* the base URL of the credential's region, and pi-ai sends the request there.
* That URL keeps the catalog's path, which follows the protocol: pi-ai 1.1.0
* (DSH 0.2.1) speaks Anthropic Messages under /coding, and pi-ai 1.3.0 (DSH
* 0.2.2) speaks OpenAI Chat Completions under /coding/v1. The plugin loads the
* host's pi-ai, so it always matches the host adapter.
*/
function createKimiSubscriptionProvider({ onAuthRejected, oauth, fetchImpl } = {}) {
	const base = kimiCodingProvider();
	if (base.auth?.oauth === void 0 || base.auth?.apiKey === void 0) throw new Error("The installed pi-ai Kimi provider does not expose the required subscription authentication methods");
	const subscriptionOAuth = oauth ?? createKimiOAuth({
		catalogBaseUrl: base.baseUrl,
		...fetchImpl === void 0 ? {} : { fetchImpl }
	});
	const models = Object.freeze(withAdditionalK3Models(base.getModels()).map((model) => Object.freeze({
		...withKimiCodeMetadata(model),
		provider: PROVIDER
	})));
	return Object.freeze({
		id: PROVIDER,
		name: DISPLAY_NAME,
		baseUrl: base.baseUrl,
		headers: base.headers,
		auth: Object.freeze({
			apiKey: withKimiRegionBaseUrl(base.auth.apiKey, base.baseUrl),
			oauth: subscriptionOAuth
		}),
		getModels: () => models,
		stream: (model, context, options) => guardKimiStreamAuthRejection(base.stream(model, context, options), onAuthRejected),
		streamSimple: (model, context, options) => guardKimiStreamAuthRejection(base.streamSimple(model, context, options), onAuthRejected)
	});
}
//#endregion
//#region src/plugin-version.js
const PACKAGE_NAME = "dsh-kimi-subscription";
const NPM_REGISTRY_LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
const DEFAULT_VERSION_TTL_MS = 5 * 6e4;
const DEFAULT_VERSION_TIMEOUT_MS = 1e4;
const DEFAULT_UPDATE_TIMEOUT_MS = 18e4;
const clone = (value) => structuredClone(value);
const RELEASE_AGE_ERROR = /ERR_PNPM_(?:NO_MATURE_MATCHING_VERSION|MINIMUM_RELEASE_AGE_VIOLATION)/u;
const RELEASE_AGE_ENTRY = /(\S+@\S+) was published at (\S+?), within the minimumReleaseAge cutoff \((\S+?)\)/gu;
/**
* Recognize pnpm refusing a version younger than its `minimumReleaseAge` in an
* install's stdout and stderr, whether the version was requested or already
* sits in the profile's lockfile. Each refused entry reads `<name>@<version>
* was published at <time>, within the minimumReleaseAge cutoff (<time>)`, and
* pnpm drew that cutoff when the install ended (`finishedAt`). Any other
* output is undefined; a refusal is `{ availableAt }`, when the youngest
* refused entry clears, or `{}` when pnpm did not say.
*/
function releaseAgeRefusal(output, finishedAt) {
	const text = String(output ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
	if (!RELEASE_AGE_ERROR.test(text)) return void 0;
	let availableAt;
	for (const [, , published, cutoff] of text.matchAll(RELEASE_AGE_ENTRY)) {
		const clears = Date.parse(published) + (finishedAt - Date.parse(cutoff));
		if (Number.isFinite(clears) && (availableAt === void 0 || clears > availableAt)) availableAt = clears;
	}
	return availableAt === void 0 ? {} : { availableAt };
}
/** Parse a strict `x.y.z[-pre][+build]` version; anything else is undefined. */
function parseSemver(value) {
	if (typeof value !== "string") return void 0;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value.trim());
	if (match === null) return void 0;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		pre: match[4]
	};
}
/** Compare two versions: -1/0/1, or undefined when either side is not semver. */
function compareSemver(a, b) {
	const left = parseSemver(a);
	const right = parseSemver(b);
	if (left === void 0 || right === void 0) return void 0;
	for (const key of [
		"major",
		"minor",
		"patch"
	]) if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
	if (left.pre === right.pre) return 0;
	if (left.pre === void 0) return 1;
	if (right.pre === void 0) return -1;
	return left.pre < right.pre ? -1 : 1;
}
/**
* Classify how the running package reached the profile. Only registry specs
* may be updated in place by installing the exact published version into the
* profile; local checkouts (`link:`/`file:`) belong to the owner's iteration
* workflow.
*/
function classifySpec(spec) {
	if (typeof spec !== "string" || spec === "") return "unknown";
	if (/^(?:link|file):/u.test(spec)) return "link";
	if (/^(?:\d|[~^*])/u.test(spec)) return "npm";
	return "unknown";
}
const readManifest = async (path) => {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		return parsed !== null && typeof parsed === "object" ? parsed : void 0;
	} catch {
		return;
	}
};
/**
* Confirm the version that actually landed in the profile before reporting
* success. A zero exit only proves the command ran: a launcher that starts
* something else entirely also exits zero. Reading the manifest back is what
* makes the answer true.
*/
async function confirmInstalled({ profileDir, expected, settleDelayMs, attempts = 3 }) {
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if ((await readManifest(join(profileDir, "node_modules", "dsh-kimi-subscription", "package.json")))?.version === expected) return;
		if (attempt < attempts) await new Promise((resolve) => {
			setTimeout(resolve, settleDelayMs);
		});
	}
	throw new Error("Kimi plugin update did not install the requested version");
}
/**
* Find the profile that owns this running installation by matching the
* realpath of each profile's installed package against our own package.json
* (pnpm symlinks resolve identically on both sides). When no realpath matches,
* fall back to the only profile that declares the dependency at all.
*/
async function findInstall({ dshHome, ownPackageJsonUrl }) {
	let ownReal;
	try {
		ownReal = await realpath(fileURLToPath(ownPackageJsonUrl));
	} catch {
		ownReal = void 0;
	}
	let entries = [];
	try {
		entries = await readdir(join(dshHome, "profiles"), { withFileTypes: true });
	} catch {
		entries = [];
	}
	const declared = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const profileDir = join(dshHome, "profiles", entry.name);
		const spec = (await readManifest(join(profileDir, "package.json")))?.dependencies?.[PACKAGE_NAME];
		if (typeof spec !== "string") continue;
		declared.push({
			profile: entry.name,
			spec
		});
		if (ownReal === void 0) continue;
		try {
			if (await realpath(join(profileDir, "node_modules", "dsh-kimi-subscription", "package.json")) === ownReal) return {
				kind: classifySpec(spec),
				profile: entry.name
			};
		} catch {}
	}
	if (declared.length === 1) return {
		kind: classifySpec(declared[0].spec),
		profile: declared[0].profile
	};
	return { kind: "unknown" };
}
/** Whether a value is a path that exists; a flag is never a launcher. */
const isExistingPath = (value) => typeof value === "string" && value !== "" && existsSync(value);
/**
* Anything that mentions `pnpm` as a program, e.g. `…/runtime/pnpm/bin/pnpm.mjs`.
* The match is anchored to the file name so no profile or plugin directory
* that merely contains the word can be mistaken for the package manager.
*/
const PNPM_SCRIPT = /[\\/]pnpm\.(?:mjs|cjs|js)$/u;
/** The runtime root of a DSH install, recognised by the `dsh` package it carries. */
const dshRuntimeRoot = (value) => isExistingPath(value) && existsSync(join(value, "node_modules", "@deepseek-ai", "dsh", "package.json")) ? value : void 0;
/**
* Locate the package manager that owns this profile.
*
* The update installs into the profile with pnpm directly rather than through
* `dsh plugin --profile desktop`, because that CLI command refuses the desktop
* profile outright ("managed exclusively by the Electron application"). The
* desktop app hands the bundled pnpm to its host process in the host's own
* arguments, so pnpm is found by inspecting those arguments — entry names
* first, and otherwise the runtime directory that carries the `dsh` package —
* which keeps `PATH` from deciding which package manager runs. Nothing is
* guessed from the entry script, so this stays correct whether the host is the
* CLI or the desktop runtime.
*/
function resolvePnpm({ argv } = {}) {
	const entries = Array.isArray(argv) ? argv : [];
	for (const entry of entries) if (isExistingPath(entry) && PNPM_SCRIPT.test(entry)) return entry;
	for (const entry of entries) {
		const root = dshRuntimeRoot(entry);
		if (root === void 0) continue;
		const script = join(root, "..", "pnpm", "bin", "pnpm.mjs");
		if (existsSync(script)) return script;
	}
}
/**
* How to install: the host's own Node executable running the resolved pnpm
* entry, which keeps the command independent of `PATH` and of the `pnpm` shim
* that `spawn` cannot start on Windows without a shell. Without a bundled
* entry the `pnpm` name is the last resort.
*/
function resolveLauncher({ argv, execPath }) {
	const pnpm = resolvePnpm({ argv });
	if (pnpm === void 0) return {
		command: "pnpm",
		prefix: []
	};
	return {
		command: execPath,
		prefix: [pnpm]
	};
}
/** Run pnpm host-side; output stays host-side and is never returned. */
function spawnRunCommand({ command, args, cwd }, { signal, timeoutMs }) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("Kimi plugin update aborted"));
			return;
		}
		const controller = new AbortController();
		const onAbort = () => controller.abort(signal.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(/* @__PURE__ */ new Error("Kimi plugin update timed out")), timeoutMs);
		let settled = false;
		const settle = (callback, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			callback(value);
		};
		let child;
		try {
			child = spawn(command, args, {
				stdio: [
					"ignore",
					"pipe",
					"pipe"
				],
				signal: controller.signal,
				...cwd === void 0 ? {} : { cwd }
			});
		} catch (error) {
			settle(reject, error);
			return;
		}
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout = (stdout + chunk).slice(-8192);
		});
		child.stderr?.on("data", (chunk) => {
			stderr = (stderr + chunk).slice(-8192);
		});
		child.on("error", (error) => settle(reject, error));
		child.on("close", (code) => {
			if (controller.signal.aborted) {
				const reason = controller.signal.reason;
				settle(reject, reason instanceof Error ? reason : /* @__PURE__ */ new Error("Kimi plugin update aborted"));
				return;
			}
			settle(resolve, {
				code: code ?? 1,
				stdout,
				stderr
			});
		});
	});
}
/**
* Owns the plugin's version self-knowledge: the running version from its own
* package.json, the latest npm registry version, which DSH profile installed
* it, and registry-spec updates executed against that profile. Registry
* responses and package-manager output stay host-only; only the small owned
* projection crosses RPC.
*/
function createKimiPluginManager({ fetchImpl = ambientFetch, runCommand = spawnRunCommand, execPath = process.execPath, argv = process.argv, env = process.env, ownPackageJsonUrl = new URL("../package.json", import.meta.url), registryUrl = NPM_REGISTRY_LATEST_URL, now = Date.now, ttlMs = DEFAULT_VERSION_TTL_MS, timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, updateTimeoutMs = DEFAULT_UPDATE_TIMEOUT_MS, settleDelayMs = 250 } = {}) {
	if (typeof fetchImpl !== "function") throw new Error("Kimi plugin manager requires fetch");
	if (typeof runCommand !== "function") throw new Error("Kimi plugin manager requires runCommand");
	const dshHome = typeof env.DSH_HOME === "string" && env.DSH_HOME !== "" ? env.DSH_HOME : join(homedir(), ".dsh");
	const launcher = resolveLauncher({
		argv,
		execPath
	});
	let cached;
	let inFlight;
	let generation = 0;
	let updating = false;
	const fetchLatest = async (signal) => {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const requestSignal = signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
		let response;
		try {
			response = await fetchImpl(registryUrl, {
				headers: { Accept: "application/json" },
				redirect: "error",
				signal: requestSignal
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new Error("Kimi plugin version check failed");
		}
		if (!response.ok) throw new Error("Kimi plugin version check failed");
		let version;
		try {
			version = (await response.json())?.version;
		} catch {
			version = void 0;
		}
		if (parseSemver(version) === void 0) throw new Error("Kimi plugin version check failed");
		return version;
	};
	const readOwnVersion = async () => {
		const version = (await readManifest(fileURLToPath(ownPackageJsonUrl)))?.version;
		if (parseSemver(version) === void 0) throw new Error("Kimi plugin version is unavailable");
		return version;
	};
	const load = async (signal) => {
		signal?.throwIfAborted();
		const [current, install, latest] = await Promise.all([
			readOwnVersion(),
			findInstall({
				dshHome,
				ownPackageJsonUrl
			}),
			fetchLatest(signal)
		]);
		return {
			current,
			latest,
			updateAvailable: compareSemver(latest, current) === 1,
			install,
			fetchedAt: now()
		};
	};
	return Object.freeze({
		async read({ force = false, signal } = {}) {
			signal?.throwIfAborted();
			if (!force && cached !== void 0 && now() - cached.fetchedAt < ttlMs) return clone(cached);
			const createPending = (requestSignal) => {
				const observedGeneration = generation;
				return load(requestSignal).then((value) => {
					if (generation === observedGeneration) cached = value;
					return value;
				});
			};
			if (force) return clone(await createPending(signal));
			const pending = inFlight ?? createPending();
			if (inFlight === void 0) {
				inFlight = pending;
				const clear = () => {
					if (inFlight === pending) inFlight = void 0;
				};
				pending.then(clear, clear);
			}
			return clone(await waitForSharedRequest(pending, signal));
		},
		async update({ signal } = {}) {
			signal?.throwIfAborted();
			if (updating) throw new Error("Kimi plugin update is already running");
			updating = true;
			try {
				const install = await findInstall({
					dshHome,
					ownPackageJsonUrl
				});
				if (install.kind === "link") throw new Error("Kimi plugin is installed from a local checkout");
				if (install.kind !== "npm" || install.profile === void 0) throw new Error("Kimi plugin update could not find the owning profile");
				const latest = await fetchLatest(signal);
				const profileDir = join(dshHome, "profiles", install.profile);
				let result;
				try {
					result = await runCommand({
						command: launcher.command,
						args: [
							...launcher.prefix,
							"add",
							"--save-exact",
							`${PACKAGE_NAME}@${latest}`
						],
						cwd: profileDir
					}, {
						signal,
						timeoutMs: updateTimeoutMs
					});
				} catch (error) {
					if (signal?.aborted) throw error;
					throw new Error("Kimi plugin update failed");
				}
				if (result.code !== 0) {
					const refusal = releaseAgeRefusal(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, now());
					if (refusal !== void 0) return {
						version: latest,
						profile: install.profile,
						pending: true,
						...refusal
					};
					throw new Error("Kimi plugin update failed");
				}
				await confirmInstalled({
					profileDir,
					expected: latest,
					settleDelayMs
				});
				generation += 1;
				cached = void 0;
				return {
					version: latest,
					profile: install.profile
				};
			} finally {
				updating = false;
			}
		},
		invalidate() {
			generation += 1;
			cached = void 0;
		}
	});
}
//#endregion
//#region src/search-composition.js
const SEARCH_PATCH_FILE = "cordis.patch.yml";
const BLOCK_BEGIN = "# >>> dsh-kimi-subscription: web search provider";
const BLOCK_END = "# <<< dsh-kimi-subscription: web search provider";
const EMPTY_LIST = /^\[\]\s*$/u;
const LIST_ITEM = /^- /u;
const hasEntries = (content) => content.split("\n").some((line) => LIST_ITEM.test(line));
/** Remove this plugin's marked patch block; idempotent. */
function stripSearchPatchBlock(content) {
	const lines = content.split("\n");
	const out = [];
	let inside = false;
	for (const line of lines) {
		if (line.includes(BLOCK_BEGIN)) {
			inside = true;
			continue;
		}
		if (line.includes(BLOCK_END)) {
			inside = false;
			continue;
		}
		if (!inside) out.push(line);
	}
	return out.join("\n");
}
function yamlScalar(value) {
	if (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") throw new Error("Kimi search composition only supports scalar web config values");
	return /^[A-Za-z0-9._-]+$/u.test(value) ? value : JSON.stringify(value);
}
function patchBlock(searchProvider, baseConfig) {
	const config = {};
	for (const [key, value] of Object.entries(baseConfig)) {
		if (key === "searchProvider") continue;
		if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") config[key] = value;
	}
	config.searchProvider = searchProvider;
	const lines = Object.entries(config).map(([key, value]) => `    ${key}: ${yamlScalar(value)}`);
	return `${BLOCK_BEGIN}\n- id: web\n  config:\n${lines.join("\n")}\n${BLOCK_END}\n`;
}
/**
* Maintain this plugin's marked `- id: web` block inside the owning profile's
* `cordis.patch.yml`. The DSH boot layer watches that file and hot-applies
* edits transactionally, so writing the block changes the web row's base
* `searchProvider` without a restart and without contesting the runtime slot
* another subscription plugin's switcher keeps re-writing. Only the marked
* block is ever touched; every other patch entry is preserved verbatim.
*/
function createKimiSearchComposition({ findProfile, readBaseConfig, dshHome, fs = {
	readFile,
	writeFile,
	rename
} } = {}) {
	if (typeof findProfile !== "function") throw new Error("Kimi search composition requires findProfile");
	if (typeof readBaseConfig !== "function") throw new Error("Kimi search composition requires readBaseConfig");
	if (typeof dshHome !== "string" || dshHome === "") throw new Error("Kimi search composition requires dshHome");
	const patchPath = async () => {
		const profile = await findProfile();
		if (typeof profile !== "string" || profile === "") throw new Error("Kimi search composition could not find the owning profile");
		return join(dshHome, "profiles", profile, SEARCH_PATCH_FILE);
	};
	const readPatch = async (file) => {
		try {
			return await fs.readFile(file, "utf8");
		} catch (error) {
			if (error?.code === "ENOENT") return "";
			throw error;
		}
	};
	const writePatch = async (file, content, previous) => {
		if (content === previous) return false;
		const temporary = `${file}.tmp`;
		await fs.writeFile(temporary, content);
		await fs.rename(temporary, file);
		return true;
	};
	return Object.freeze({
		/** Write (or refresh) the marked block so the web base config selects the provider. */
		async apply(searchProvider) {
			const file = await patchPath();
			const existing = await readPatch(file);
			const stripped = stripSearchPatchBlock(existing);
			const head = (hasEntries(stripped) ? stripped : stripped.split("\n").filter((line) => !EMPTY_LIST.test(line)).join("\n")).trimEnd();
			const block = patchBlock(searchProvider, readBaseConfig());
			const body = head === "" ? block : `${head}\n${block}`;
			return writePatch(file, body, existing);
		},
		/** Remove the marked block, restoring an empty patch list when nothing else remains. */
		async remove() {
			const file = await patchPath();
			const existing = await readPatch(file);
			if (existing === "") return false;
			const stripped = stripSearchPatchBlock(existing);
			if (stripped === existing) return false;
			const head = stripped.trimEnd();
			const body = hasEntries(stripped) ? `${head}\n` : head === "" ? "[]\n" : `${head}\n[]\n`;
			return writePatch(file, body, existing);
		}
	});
}
//#endregion
//#region src/search-settings.js
const SETTINGS_NAMESPACE = "kimi-subscription";
const SEARCH_PROVIDER_FIELD = "searchProvider";
const SEARCH_PROVIDER_DEFAULT = "default";
const SEARCH_PROVIDER_AUTO = "auto";
const SEARCH_PROVIDER_KIMI = "kimi";
const SEARCH_PROVIDER_CHOICES$1 = Object.freeze([
	SEARCH_PROVIDER_DEFAULT,
	SEARCH_PROVIDER_AUTO,
	SEARCH_PROVIDER_KIMI
]);
const choice = () => z.union(SEARCH_PROVIDER_CHOICES$1).default(SEARCH_PROVIDER_DEFAULT);
/**
* DSH 0.1.7 stores plugin preferences as volatile Config fields. Older hosts
* still expose `settings.register`, which rejects a volatile schema, so the
* legacy registration keeps a plain field.
*/
const Config = z.object({ [SEARCH_PROVIDER_FIELD]: typeof choice().volatile === "function" ? choice().volatile() : choice() });
const readChoice = (value) => SEARCH_PROVIDER_CHOICES$1.includes(value) ? value : SEARCH_PROVIDER_DEFAULT;
const currentChoice = (config) => {
	const field = config?.[SEARCH_PROVIDER_FIELD];
	const value = field !== null && typeof field === "object" && typeof field.get === "function" ? field.get() : field;
	return readChoice(value);
};
/**
* Search-provider preference for both settings implementations.
* @param ctx Host plugin context. `settings.register` selects the legacy store.
* @param config Resolved plugin Config on hosts that pass it to `apply`.
*/
function createSearchSettings(ctx, config) {
	if (typeof ctx.settings?.register === "function") return ctx.settings.register(SETTINGS_NAMESPACE, z.object({ [SEARCH_PROVIDER_FIELD]: choice() }));
	const watchers = /* @__PURE__ */ new Set();
	const notify = () => {
		const value = { [SEARCH_PROVIDER_FIELD]: currentChoice(config) };
		for (const watcher of watchers) watcher(value);
	};
	if (typeof ctx.settings?.configure === "function") ctx.effect?.(() => ctx.settings.configure({ auto: false }, ctx.fiber));
	ctx.on?.("loader/volatile-update", () => notify());
	return {
		get: () => ({ [SEARCH_PROVIDER_FIELD]: currentChoice(config) }),
		watch: (callback) => {
			watchers.add(callback);
			return () => watchers.delete(callback);
		},
		update: async (patch) => {
			const value = readChoice(patch?.[SEARCH_PROVIDER_FIELD]);
			if (value !== patch?.["searchProvider"]) throw new Error("Invalid search provider preference");
			const entryId = ctx.fiber?.entry?.options?.id ?? "kimi-subscription";
			if (typeof ctx.settings?.update !== "function") throw new Error("Kimi search preference is unavailable");
			await ctx.settings.update(entryId, { [SEARCH_PROVIDER_FIELD]: value });
			notify();
		}
	};
}
//#endregion
//#region src/index.js
const name = "kimi-subscription";
const inject = [
	"llm",
	"credentials",
	"connection",
	"attachments",
	"web",
	"settings",
	"loader"
];
const CREDENTIAL_REF = credentialRef(CREDENTIAL_NAME);
const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;
const REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048;
const REQUEST_IMAGE_MAX_BYTES = 1024 * 1024;
const SEARCH_PROVIDER_CHOICES = [
	SEARCH_PROVIDER_DEFAULT,
	SEARCH_PROVIDER_AUTO,
	SEARCH_PROVIDER_KIMI
];
const DSH_SEARCH_PROVIDER_FALLBACK = "deepseek-official";
const WEB_ENTRY_ID = "web";
function apply(ctx, config) {
	const store = new DshKimiCredentialStore(ctx.credentials, CREDENTIAL_REF);
	const provider = createKimiSubscriptionProvider({ onAuthRejected: () => store.markAccessRejected() });
	const authContext = Object.freeze({
		env: async () => void 0,
		fileExists: async () => false
	});
	const authModels = createModels({
		credentials: store,
		authContext
	});
	authModels.setProvider(provider);
	const profile = Object.freeze({
		provider: PROVIDER,
		displayName: DISPLAY_NAME,
		piProvider: provider,
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		streamIdleTimeoutMs: 600 * 1e3,
		maxRequestImageBytes: MAX_REQUEST_IMAGE_BYTES,
		maxRequestImages: 50,
		imageOffloadCountQuantum: 10,
		requestImageBudgetCount: 20,
		requestImagePixelBudget: REQUEST_IMAGE_PIXEL_BUDGET,
		requestImageMaxBytes: REQUEST_IMAGE_MAX_BYTES,
		maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
		cacheRetention: "short",
		retryPolicy: resolveRetryPolicy({
			mode: "normal",
			maxRetries: 5,
			retryableCodes: [
				"EMPTY_RESPONSE",
				"RATE_LIMIT",
				"SERVER",
				"TIMEOUT",
				"TRANSPORT",
				"AUTH"
			]
		}, "kimi-subscription.retryPolicy")
	});
	const profiles = /* @__PURE__ */ new Map([[PROVIDER, profile]]);
	const adapter = new PiAiAdapter({
		profiles: () => profiles,
		resolveApiKey: async () => {
			let credential;
			try {
				credential = await store.read(PROVIDER);
			} catch (error) {
				throw new LlmError("Kimi Code subscription authorization failed", "AUTH_FAILED", { cause: error });
			}
			if (credential === void 0) throw new LlmError("Kimi Code subscription is not connected", "MISSING_CREDENTIAL");
		},
		auth: Object.freeze({
			credentials: store,
			authContext
		}),
		resolveAttachments: () => ctx.get?.("attachments") ?? ctx.attachments
	});
	ctx.llm.registerAdapter([PROVIDER], adapter);
	const auth = createKimiAuthService(authModels, store);
	const usageReader = createKimiUsageReader({ getAuth: () => authModels.getAuth(PROVIDER) });
	const pluginManager = createKimiPluginManager();
	const coordinator = new KimiLoginCoordinator(auth);
	const settings = createSearchSettings(ctx, config);
	const currentAgent = () => ctx.get?.("agents")?.currentInitiator?.();
	const kimiSearch = createKimiSearchProvider({ getAuth: () => authModels.getAuth(PROVIDER) });
	ctx.web.registerSearchProvider(kimiSearch);
	const webEntry = () => [...ctx.loader.entries()].find((entry) => entry.options?.id === WEB_ENTRY_ID);
	const dshSearchProviderId = () => {
		const baseConfig = webEntry()?.options?.config ?? {};
		return typeof baseConfig.searchProvider === "string" && baseConfig.searchProvider.length > 0 ? baseConfig.searchProvider : DSH_SEARCH_PROVIDER_FALLBACK;
	};
	ctx.web.registerSearchProvider(createKimiAutoSearchProvider({
		kimi: kimiSearch,
		resolveModelProvider: () => currentAgent()?.session.requestContext?.()?.provider,
		resolveCodexProvider: () => ctx.web.searchProviders?.get(CODEX_AUTO_SEARCH_PROVIDER_ID),
		resolveDshProvider: () => ctx.web.searchProviders?.get(resolveDshSearchProviderId(dshSearchProviderId()))
	}));
	const codexManagesSearch = () => ctx.web.searchProviders?.has(CODEX_AUTO_SEARCH_PROVIDER_ID) === true;
	const searchSwitcher = createKimiSearchProviderSwitcher(ctx.loader, {
		isForeignManaged: codexManagesSearch,
		logger: ctx.logger
	});
	const dshHome = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh");
	const ownPackageJsonUrl = new URL("../package.json", import.meta.url);
	const searchComposition = createKimiSearchComposition({
		dshHome,
		findProfile: async () => (await findInstall({
			dshHome,
			ownPackageJsonUrl
		})).profile,
		readBaseConfig: () => webEntry()?.options?.config ?? {}
	});
	const searchPreference = Object.freeze({
		get: () => settings.get()[SEARCH_PROVIDER_FIELD],
		writable: () => ctx.settings.writable !== false,
		codexDetected: codexManagesSearch,
		set: async (value) => {
			if (!SEARCH_PROVIDER_CHOICES.includes(value)) throw new Error("Invalid search provider preference");
			await settings.update({ [SEARCH_PROVIDER_FIELD]: value });
		}
	});
	ctx.effect(() => {
		const select = (value) => {
			const selection = value[SEARCH_PROVIDER_FIELD];
			let task;
			if (codexManagesSearch()) task = selection === "default" ? searchComposition.remove() : searchComposition.apply(selection === "kimi" ? KIMI_SEARCH_PROVIDER_ID : KIMI_AUTO_SEARCH_PROVIDER_ID);
			else task = searchComposition.remove().finally(() => searchSwitcher.select(selection));
			Promise.resolve(task).catch((error) => {
				ctx.logger?.warn?.("could not apply the configured web search provider: %s", error.message);
			});
		};
		select(settings.get());
		return settings.watch(select);
	}, "kimi-subscription: search provider selection");
	const handler = createKimiRpcHandler(coordinator, {
		usageReader,
		pluginManager,
		searchPreference
	});
	ctx.inject(["webServer"], (webCtx) => {
		webCtx.effect(() => openAccountChannel(webCtx, CHANNEL, handler), "kimi-subscription: loopback account RPC");
	});
}
//#endregion
export { CHANNEL, Config, DISPLAY_NAME, DshKimiCredentialStore, KIMI_AUTO_SEARCH_PROVIDER_ID, KIMI_SEARCH_PROVIDER_ID, KIMI_SEARCH_URL, KIMI_USAGE_URL, KimiLoginCoordinator, PROVIDER, SEARCH_PROVIDER_AUTO, SEARCH_PROVIDER_DEFAULT, SEARCH_PROVIDER_FIELD, SEARCH_PROVIDER_KIMI, SETTINGS_NAMESPACE, apply, createKimiAuthService, createKimiAutoSearchProvider, createKimiPluginManager, createKimiRpcHandler, createKimiSearchProvider, createKimiSearchProviderSwitcher, createKimiSubscriptionProvider, createKimiUsageReader, inject, name, parseKimiSearchResponse, parseKimiUsage };
