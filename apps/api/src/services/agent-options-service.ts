import { errorMessage } from "../utils/log-errors.js";
import { createHash } from "node:crypto";
import {
  PROVIDER_CATALOGS,
  mergeCodexModels,
  mergeLiveModels,
  resolveModelId,
  type AgentProviderId,
  type LiveModel,
  type ProviderCatalog,
  modelBelongsToAgentCatalog,
  providerForAgentType,
  type AgentType,
} from "@optio/shared";
import { getRedisClient } from "./event-bus.js";
import { codexModelsFor } from "./local-host-service.js";
import { retrieveSecretWithFallback } from "./secret-service.js";
import { guardedFetch } from "../utils/outbound-url.js";
import { logger } from "../logger.js";

/** Cache TTL for live-probed model lists. ~1h matches the task spec. */
const CACHE_TTL_SECONDS = 60 * 60;

/** Redis key prefix for cached live model lists. */
const CACHE_KEY_PREFIX = "optio:agent-options";

/**
 * How often one credential may be probed on demand. A forced refresh inside
 * this window serves the ordinary (cached) result instead. The cache and the
 * window are both keyed on the credential, not the caller, so every workspace
 * that falls back to the deployment's credential shares one budget: a refresh
 * moments after another one would fetch the same list anyway.
 */
const FORCE_REFRESH_INTERVAL_SECONDS = 30;

/**
 * What callers see when a live probe fails. The probe's own message can name
 * the gateway (`ANTHROPIC_BASE_URL` is a secret, possibly the deployment's),
 * so it goes to the API log and to `errorDetail`, which only the route's
 * deployment admins receive.
 */
const PROBE_ERROR_MESSAGE = "Couldn't reach the model provider";

/**
 * Credential used for an upstream list-models probe. `api-key` is sent in the
 * provider's native key header; `oauth` is sent as a Bearer token (Anthropic
 * OAuth tokens from `claude setup-token` additionally need the oauth beta
 * header).
 */
interface ProbeCredential {
  value: string;
  kind: "api-key" | "oauth";
}

type LiveProbe = (credential: ProbeCredential, baseUrl?: string) => Promise<LiveModel[]>;

/** Safety bound on list-models pagination — well above any real model count. */
const MAX_PROBE_PAGES = 10;

/**
 * Per-request bound on an upstream list-models call. The Optio assistant
 * resolves its model through this list on a cache miss, so a hung upstream
 * must fall back to the baseline instead of stalling the chat.
 */
const PROBE_TIMEOUT_MS = 8_000;

/** Effort levels in the order Claude Code lists them. */
const ANTHROPIC_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * The effort levels a model supports, from the Models API's
 * `capabilities.effort` (`{ supported, low: { supported }, … }`): `[]` when
 * the model takes no effort setting, undefined when the API doesn't say.
 */
export function anthropicEfforts(
  effort: (Record<string, unknown> & { supported?: boolean }) | undefined,
): string[] | undefined {
  if (!effort || typeof effort !== "object") return undefined;
  if (effort.supported === false) return [];
  const levels = Object.entries(effort)
    .filter(
      ([k, v]) =>
        k !== "supported" &&
        typeof v === "object" &&
        v !== null &&
        (v as { supported?: boolean }).supported === true,
    )
    .map(([k]) => k);
  const rank = (k: string) => {
    const i = ANTHROPIC_EFFORT_ORDER.indexOf(k);
    return i === -1 ? ANTHROPIC_EFFORT_ORDER.length : i;
  };
  return levels.sort((a, b) => rank(a) - rank(b));
}

const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/**
 * Normalize a configured gateway base URL (e.g. `ANTHROPIC_BASE_URL`): an
 * http(s) URL without credentials or trailing slashes, or undefined when unset
 * or invalid so the probe falls back to the provider's own endpoint.
 */
function normalizeBaseUrl(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    // fetch rejects credentials in a URL; treat them like any other invalid shape.
    if (url.username || url.password) return undefined;
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Anthropic: GET /v1/models → data[].{id,display_name}, paginated via after_id.
 * `baseUrl` is the `ANTHROPIC_BASE_URL` the agents use (an Anthropic-compatible
 * gateway), so the catalog lists what the agents can actually run.
 *
 * The request goes through the outbound guard: the base URL is whatever
 * somebody stored in a secret, and the request carries the credential. The
 * deployment's outbound policy applies, the connection is pinned to the vetted
 * addresses, and redirects are refused so the key never follows one.
 */
async function probeAnthropic(credential: ProbeCredential, baseUrl?: string): Promise<LiveModel[]> {
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (credential.kind === "oauth") {
    headers.Authorization = `Bearer ${credential.value}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  } else {
    headers["x-api-key"] = credential.value;
  }

  const models: LiveModel[] = [];
  let afterId: string | undefined;
  for (let page = 0; page < MAX_PROBE_PAGES; page++) {
    const url = new URL(`${baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL}/v1/models`);
    url.searchParams.set("limit", "100");
    if (afterId) url.searchParams.set("after_id", afterId);
    const res = await guardedFetch(url.toString(), {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`Anthropic /v1/models returned ${res.status}`);
    const body = (await res.json()) as {
      data?: Array<{
        id?: string;
        display_name?: string;
        capabilities?: { effort?: Record<string, unknown> & { supported?: boolean } };
      }>;
      has_more?: boolean;
      last_id?: string;
    };
    for (const m of body.data ?? []) {
      if (m.id) {
        const efforts = anthropicEfforts(m.capabilities?.effort);
        models.push({
          id: m.id,
          displayName: m.display_name,
          ...(efforts ? { efforts } : {}),
        });
      }
    }
    if (!body.has_more || !body.last_id) break;
    afterId = body.last_id;
  }
  return models;
}

/** OpenAI: GET /v1/models → data[].id (see `keep` in its PROBE_CONFIG entry). */
async function probeOpenAI(credential: ProbeCredential): Promise<LiveModel[]> {
  const res = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${credential.value}` },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenAI /v1/models returned ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ id?: string }> };
  return (body.data ?? []).flatMap((m) => (m.id ? [{ id: m.id }] : []));
}

/**
 * A model id Codex can run: GPT-5 and every generation after it (not their
 * audio / image / realtime variants) or a Codex model.
 */
function isCodexModelId(id: string): boolean {
  if (/(audio|image|realtime|transcribe|tts|search|embedding)/i.test(id)) return false;
  const generation = /^gpt-(\d{1,3})(?!\d)/i.exec(id);
  return (generation !== null && Number(generation[1]) >= 5) || /codex/i.test(id);
}

/** Gemini: GET /v1beta/models?key=... → models[].{name,displayName} (strip "models/" prefix). */
async function probeGemini(credential: ProbeCredential): Promise<LiveModel[]> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(credential.value)}`,
    { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
  );
  if (!res.ok) throw new Error(`Gemini /v1beta/models returned ${res.status}`);
  const body = (await res.json()) as {
    models?: Array<{ name?: string; displayName?: string }>;
  };
  return (body.models ?? []).flatMap((m) => {
    const name = m.name ?? "";
    const id = name.startsWith("models/") ? name.slice("models/".length) : name;
    return id ? [{ id, displayName: m.displayName }] : [];
  });
}

interface ProbeConfig {
  /** Redis cache key suffix (distinguishes providers sharing a DB column). */
  probeKey: AgentProviderId;
  /** Ordered credential sources for the upstream probe — first one found wins. */
  secretCandidates: Array<{ name: string; kind: ProbeCredential["kind"] }>;
  /**
   * Secret holding a gateway base URL the agents use for this provider
   * (e.g. `ANTHROPIC_BASE_URL`). When set, the probe goes there instead of the
   * provider's own endpoint — a gateway key is not valid upstream. Only used
   * with an `api-key` credential: a gateway works only in api-key mode, and an
   * OAuth subscription token stays on the provider's own host.
   */
  baseUrlSecret?: string;
  /** Probe function that returns a list of upstream models. */
  probe: LiveProbe;
  /** Which listed models the picker offers (applied to cached lists too). */
  keep?: (model: LiveModel) => boolean;
}

const PROBE_CONFIG: Partial<Record<AgentProviderId, ProbeConfig>> = {
  anthropic: {
    probeKey: "anthropic",
    // OAuth-token deployments (the recommended k8s mode) have no API key, so
    // fall back to the Claude Code OAuth token for the probe.
    secretCandidates: [
      { name: "ANTHROPIC_API_KEY", kind: "api-key" },
      { name: "CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth" },
    ],
    baseUrlSecret: "ANTHROPIC_BASE_URL",
    probe: probeAnthropic,
  },
  openai: {
    probeKey: "openai",
    secretCandidates: [{ name: "OPENAI_API_KEY", kind: "api-key" }],
    probe: probeOpenAI,
    // The account's list also holds embeddings, TTS, image and realtime
    // models; offer the ones Codex can drive.
    keep: (m) => isCodexModelId(m.id),
  },
  gemini: {
    probeKey: "gemini",
    secretCandidates: [{ name: "GEMINI_API_KEY", kind: "api-key" }],
    probe: probeGemini,
  },
};

function offered(config: ProbeConfig, models: LiveModel[]): LiveModel[] {
  return config.keep ? models.filter(config.keep) : models;
}

/**
 * Build a short hash of the key used for the probe — lets us invalidate the
 * cache automatically when the API key is rotated without storing the secret
 * itself in the Redis key.
 */
function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function buildCacheKey(provider: AgentProviderId, keyHash: string): string {
  return `${CACHE_KEY_PREFIX}:${provider}:${keyHash}`;
}

export interface ProviderOptionsResult {
  catalog: ProviderCatalog;
  /** "baseline" = hardcoded only; "live" = merged with upstream list. */
  source: "baseline" | "live";
  /** True if the live list came from Redis (not a fresh probe). */
  cached: boolean;
  /** Unix seconds when the cache entry was refreshed, or null when baseline-only. */
  refreshedAt: number | null;
  /** User-visible error if the live probe failed (cache-miss fallback to baseline): always `PROBE_ERROR_MESSAGE`. */
  error?: string;
  /**
   * The probe's own error message (may name the gateway host). Never hand it
   * to an ordinary caller: the route passes it to deployment admins only.
   */
  errorDetail?: string;
  /** Where a machine-reported list came from ("Codex on MacBook-Pro"), when one was merged. */
  liveFrom?: string;
}

interface GetOptions {
  /** Workspace scope for secret resolution. */
  workspaceId?: string | null;
  /**
   * If true, skip the Redis cache and probe upstream — at most once per
   * credential every `FORCE_REFRESH_INTERVAL_SECONDS`; a refresh inside that
   * window is served like an ordinary request. Callers gate who may ask.
   */
  forceRefresh?: boolean;
  /**
   * OpenAI (Codex): merge the model catalog these machines' daemons read
   * from Codex — `hostId`'s when given (a run on that machine uses its
   * Codex), else the freshest of the user's. Absent = no machine lists.
   */
  machines?: { userId: string | null | undefined; hostId?: string | null };
}

async function readLiveModelsFromCache(
  provider: AgentProviderId,
  keyHash: string,
): Promise<{ models: LiveModel[]; refreshedAt: number } | null> {
  try {
    const redis = getRedisClient();
    const raw = await redis.get(buildCacheKey(provider, keyHash));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      models?: LiveModel[];
      ids?: string[]; // pre-displayName cache shape
      refreshedAt?: number;
    };
    const models = Array.isArray(parsed.models)
      ? parsed.models
      : Array.isArray(parsed.ids)
        ? parsed.ids.map((id) => ({ id }))
        : null;
    if (!models) return null;
    return {
      models,
      refreshedAt: parsed.refreshedAt ?? Math.floor(Date.now() / 1000),
    };
  } catch {
    return null;
  }
}

async function writeLiveModelsToCache(
  provider: AgentProviderId,
  keyHash: string,
  models: LiveModel[],
): Promise<number> {
  const refreshedAt = Math.floor(Date.now() / 1000);
  try {
    const redis = getRedisClient();
    await redis.set(
      buildCacheKey(provider, keyHash),
      JSON.stringify({ models, refreshedAt }),
      "EX",
      CACHE_TTL_SECONDS,
    );
  } catch {
    // Cache write failures are non-fatal — the caller still gets the merged result.
  }
  return refreshedAt;
}

/**
 * Load the options catalog for a provider, optionally merging in a live
 * list-models probe. For providers without `liveRefreshSupported`, this
 * just returns the hardcoded baseline. For OpenAI (Codex) with `machines`,
 * Codex's own model catalog as a paired machine reported it leads the list
 * (see `mergeCodexModels`): the models and reasoning efforts Codex offers
 * today, which an API key's list can't say.
 */
export async function getProviderOptions(
  provider: AgentProviderId,
  opts: GetOptions = {},
): Promise<ProviderOptionsResult> {
  const result = await probeProviderOptions(provider, opts);
  if (provider !== "openai" || !opts.machines) return result;
  const found = await codexModelsFor(opts.machines.userId, opts.machines.hostId).catch(() => null);
  if (!found) return result;
  const fetchedAt = Math.floor(Date.parse(found.codex.fetchedAt) / 1000);
  return {
    catalog: mergeCodexModels(
      result.catalog,
      found.codex.models.map((m) => ({
        id: m.id,
        displayName: m.label,
        ...(m.description ? { description: m.description } : {}),
        efforts: m.efforts,
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      })),
    ),
    source: "live",
    cached: result.cached,
    refreshedAt: Math.max(result.refreshedAt ?? 0, fetchedAt) || null,
    liveFrom: `Codex on ${found.host.name}`,
  };
}

async function probeProviderOptions(
  provider: AgentProviderId,
  opts: GetOptions,
): Promise<ProviderOptionsResult> {
  const baseline = PROVIDER_CATALOGS[provider];
  if (!baseline) {
    throw new Error(`Unknown agent provider: ${provider}`);
  }

  if (!baseline.liveRefreshSupported) {
    return {
      catalog: baseline,
      source: "baseline",
      cached: false,
      refreshedAt: null,
    };
  }

  const probeConfig = PROBE_CONFIG[provider];
  if (!probeConfig) {
    return {
      catalog: baseline,
      source: "baseline",
      cached: false,
      refreshedAt: null,
    };
  }

  // Look up a configured credential for the probe (first candidate that
  // resolves wins). None found → baseline only. The lookup is the one a pod
  // run signs its agent in with: the deployment's secrets have no workspace,
  // so filtering them by the caller's would never find one.
  let credential: ProbeCredential | null = null;
  for (const candidate of probeConfig.secretCandidates) {
    try {
      const value = await retrieveSecretWithFallback(candidate.name, "global", opts.workspaceId);
      if (value) {
        credential = { value, kind: candidate.kind };
        break;
      }
    } catch {
      // Not configured — try the next candidate.
    }
  }

  if (!credential) {
    return {
      catalog: baseline,
      source: "baseline",
      cached: false,
      refreshedAt: null,
    };
  }

  let baseUrl: string | undefined;
  if (probeConfig.baseUrlSecret && credential.kind === "api-key") {
    try {
      baseUrl = normalizeBaseUrl(
        await retrieveSecretWithFallback(probeConfig.baseUrlSecret, "global", opts.workspaceId),
      );
    } catch {
      // Not configured — probe the provider directly.
    }
  }

  // The base URL is part of the cache key, so switching gateways refreshes the list.
  const keyHash = hashKey(baseUrl ? `${baseUrl}\n${credential.value}` : credential.value);

  if (!opts.forceRefresh || !(await claimForcedProbe(provider, keyHash))) {
    const cached = await readLiveModelsFromCache(provider, keyHash);
    if (cached) {
      return {
        catalog: mergeLiveModels(baseline, offered(probeConfig, cached.models)),
        source: "live",
        cached: true,
        refreshedAt: cached.refreshedAt,
      };
    }
  }

  try {
    const models = await probeConfig.probe(credential, baseUrl);
    const refreshedAt = await writeLiveModelsToCache(provider, keyHash, models);
    return {
      catalog: mergeLiveModels(baseline, offered(probeConfig, models)),
      source: "live",
      cached: false,
      refreshedAt,
    };
  } catch (err) {
    const detail = errorMessage(err);
    // The message comes from the fetch / outbound guard / our own status line:
    // it can name the gateway, never the credential (that is in a header).
    logger.warn({ provider, err: detail }, "Live model list probe failed; serving the baseline");
    return {
      catalog: baseline,
      source: "baseline",
      cached: false,
      refreshedAt: null,
      error: PROBE_ERROR_MESSAGE,
      errorDetail: detail,
    };
  }
}

/**
 * Take this credential's forced-probe slot for the next
 * `FORCE_REFRESH_INTERVAL_SECONDS`. False when another forced refresh took it
 * (serve the ordinary result); true when Redis can't say, so a Redis outage
 * doesn't break an admin's Refresh button.
 */
async function claimForcedProbe(provider: AgentProviderId, keyHash: string): Promise<boolean> {
  try {
    const taken = await getRedisClient().set(
      `${buildCacheKey(provider, keyHash)}:forced`,
      "1",
      "EX",
      FORCE_REFRESH_INTERVAL_SECONDS,
      "NX",
    );
    return taken === "OK";
  } catch {
    return true;
  }
}

/**
 * Resolve a stored model (an alias like "opus", or a specific id) to the id
 * to send upstream, against the live catalog: an alias means the newest
 * model of its family the workspace's credential can see (see
 * `mergeLiveModels`), falling back to the baseline when there is no probe.
 * A specific id passes through.
 */
export async function resolveLiveModelId(
  provider: AgentProviderId,
  input: string | null | undefined,
  opts: Pick<GetOptions, "workspaceId"> = {},
): Promise<string | undefined> {
  const wanted = input?.trim() || undefined;
  if (wanted && !Object.hasOwn(PROVIDER_CATALOGS[provider].aliases, wanted)) return wanted;
  try {
    const { catalog } = await getProviderOptions(provider, { workspaceId: opts.workspaceId });
    if (wanted) return catalog.aliases[wanted] ?? resolveModelId(provider, wanted);
    return catalog.models.find((m) => m.latest)?.id ?? resolveModelId(provider, undefined);
  } catch {
    return resolveModelId(provider, wanted);
  }
}

/**
 * `modelBelongsToAgentCatalog` against the live list as well (#644): a model
 * the baseline doesn't know yet but the workspace's credential can see (the
 * live, latest id the pickers offer) is a valid review model. A failed probe
 * falls back to the baseline answer.
 */
export async function modelBelongsToAgent(
  agentType: AgentType | string,
  model: string,
  opts: Pick<GetOptions, "workspaceId"> = {},
): Promise<boolean> {
  if (modelBelongsToAgentCatalog(agentType, model)) return true;
  const provider = providerForAgentType(agentType);
  try {
    const { catalog } = await getProviderOptions(provider, { workspaceId: opts.workspaceId });
    return Object.hasOwn(catalog.aliases, model) || catalog.models.some((m) => m.id === model);
  } catch {
    return false;
  }
}
