import { loadConfig, getServerUrl, type Config } from "../config/config-store.js";
import { loadCredentials } from "../config/credentials-store.js";
import { ApiError, NetworkError } from "./errors.js";

export interface ClientOptions {
  /** Local clients must never pick up an ambient token when reconnecting. */
  isolated?: boolean;
  server?: string;
  apiKey?: string;
  workspaceId?: string;
}

export class ApiClient {
  readonly serverUrl: string;
  private token: string | undefined;
  private workspaceId: string | undefined;

  private readonly isolated: boolean;

  constructor(opts: ClientOptions = {}) {
    const config = loadConfig();
    const server = getServerUrl(config, opts.server);
    if (!server) {
      throw new Error(
        "No server configured. Run `optio login --server <url>` or set OPTIO_SERVER.",
      );
    }
    this.serverUrl = server;
    this.isolated = !!opts.isolated;
    if (opts.isolated) {
      this.token = opts.apiKey;
      this.workspaceId = opts.workspaceId;
      return;
    }

    // Token priority: flag → env → credentials file. A stored token and
    // workspace are used only for the server they were saved for, so a
    // command pointed elsewhere (--server, OPTIO_SERVER) carries neither.
    const hostKey = storedHostFor(config, server);
    this.token =
      opts.apiKey ??
      process.env.OPTIO_TOKEN ??
      (hostKey ? loadCredentials().hosts[hostKey]?.token : undefined);

    this.workspaceId =
      opts.workspaceId ?? (hostKey ? config.hosts[hostKey]?.workspaceId : undefined);
  }

  getWorkspaceId(): string | undefined {
    return this.workspaceId;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.token) {
      h["Authorization"] = `Bearer ${this.token}`;
    }
    if (this.workspaceId) {
      h["x-workspace-id"] = this.workspaceId;
    }
    return h;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.serverUrl}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: "error",
        ...(this.isolated ? { signal: AbortSignal.timeout(15000) } : {}),
        headers: this.headers(),
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new NetworkError(this.serverUrl, err instanceof Error ? err : undefined);
    }

    if (!res.ok) {
      let responseBody: Record<string, unknown>;
      try {
        responseBody = (await res.json()) as Record<string, unknown>;
      } catch {
        responseBody = { error: res.statusText };
      }
      throw new ApiError(res.status, this.isolated ? {} : responseBody);
    }

    const text = await res.text();
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  get<T = unknown>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  post<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  patch<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body);
  }

  delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  getWsUrl(path: string): string {
    const wsBase = this.serverUrl.replace(/^http/, "ws");
    return `${wsBase}${path}`;
  }

  getToken(): string | undefined {
    return this.token;
  }
}

/** `https://host[:port][/path]` without trailing slashes; null when not a URL. */
function serverIdentity(server: string): string | null {
  try {
    const url = new URL(server);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/**
 * The config / credentials key saved for exactly this server (same scheme,
 * host, port and path), or undefined when none was.
 */
export function storedHostFor(config: Config, server: string): string | undefined {
  const wanted = serverIdentity(server);
  if (!wanted) return undefined;
  const key = new URL(server).host;
  const entry = config.hosts[key];
  return entry && serverIdentity(entry.server) === wanted ? key : undefined;
}

/** Helper to build a client from commander's global options. */
export function buildClient(opts: {
  server?: string;
  apiKey?: string;
  workspace?: string;
}): ApiClient {
  return new ApiClient({
    server: opts.server ?? process.env.OPTIO_SERVER,
    apiKey: opts.apiKey,
    workspaceId: opts.workspace,
  });
}
