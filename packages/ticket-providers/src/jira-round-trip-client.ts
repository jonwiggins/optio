import { Version2Client, Version3Client } from "jira.js";
import { stripTrailingSlashes, type TicketProviderConfig } from "@optio/shared";
export { adfToPlaintext } from "./jira.js";
import { guardedFetch } from "@optio/shared/outbound-http";
import axios, { type AxiosAdapter } from "axios";

/**
 * Axios handles Jira's query/body serialization; the transport pins vetted DNS
 * answers and refuses redirects before sending the authenticated request. A
 * Server's own CA (`caPem`) is trusted for that provider's requests only. A
 * failed request throws with its `status`, never the response body.
 */
function guardedJiraAdapter(caPem?: string | null): AxiosAdapter {
  const ca = caPem?.trim() || undefined;
  return async (config) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(config.headers.toJSON(true))) {
      if (value != null) headers.set(name, String(value));
    }
    const response = await guardedFetch(axios.getUri(config), {
      method: config.method,
      headers,
      body: config.data,
      signal: config.signal as AbortSignal | undefined,
      timeoutMs: config.timeout || undefined,
      redirect: "error",
      ...(ca ? { tls: { ca } } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Jira API returned HTTP ${response.status}`), {
        status: response.status,
        statusText: response.statusText,
      });
    }
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value;
    });
    return {
      data: await response.text(),
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      config,
    };
  };
}

/**
 * Convert Atlassian Document Format (ADF) to plaintext.
 * Recursively extracts text from ADF nodes.
 */
export type JiraDeployment = "cloud" | "server";

/**
 * How the credential is sent. `basic`: the email (Cloud) or username (Server)
 * with `apiToken` as the password. `pat`: a Server / Data Center personal
 * access token (Jira 8.14+) sent as `Authorization: Bearer`.
 */
export type JiraAuthType = "basic" | "pat";

export interface JiraProviderConfig extends TicketProviderConfig {
  /** The site or server, context path included (`https://jira.example.com/jira`). */
  baseUrl: string;
  /** Inferred when absent: `cloud` with an `email` and no `authType`, else `server`. */
  deployment?: JiraDeployment;
  /** Defaults to `basic` on Cloud and `pat` on Server. */
  authType?: JiraAuthType;
  /** Cloud: the account's email. */
  email?: string;
  /** Server with basic auth: the account's username. */
  username?: string;
  /** The Cloud API token, the Server PAT, or (Server, basic) the password. */
  apiToken: string;
  /**
   * PEM bundle of the CA behind a Server's certificate, for a connection
   * that cannot rely on NODE_EXTRA_CA_CERTS. It replaces the trust store for
   * this provider's requests.
   */
  caPem?: string | null;
  label?: string;
  projectKey?: string;
  /** Extra JQL ANDed into the search, e.g. `issuetype = Bug` (no ORDER BY). */
  jql?: string | null;
  maxPages?: number;
  doneStatusName?: string;
  todoStatusName?: string;
}

export interface ResolvedJiraAuth {
  deployment: JiraDeployment;
  authType: JiraAuthType;
}

/** The deployment and auth a config means once the defaults are applied. */
export function resolveJiraAuth(
  config: Pick<JiraProviderConfig, "deployment" | "authType" | "email">,
): ResolvedJiraAuth {
  const deployment = config.deployment ?? (config.email && !config.authType ? "cloud" : "server");
  const authType = config.authType ?? (deployment === "cloud" ? "basic" : "pat");
  return { deployment, authType };
}

export interface JiraConfigProblem {
  field: "baseUrl" | "email" | "username" | "apiToken" | "authType";
  message: string;
}

/**
 * The first thing wrong with a config, naming the field: Cloud needs
 * `baseUrl` + `email` + `apiToken`; Server with a PAT needs `baseUrl` +
 * `apiToken`; Server with basic auth needs `baseUrl` + `username` +
 * `apiToken`. Shared with the API's request schema.
 */
export function jiraConfigProblem(config: Partial<JiraProviderConfig>): JiraConfigProblem | null {
  if (!config.baseUrl) {
    return { field: "baseUrl", message: "JIRA provider requires baseUrl in config" };
  }
  const { deployment, authType } = resolveJiraAuth(config);
  if (deployment === "cloud") {
    if (authType !== "basic") {
      return {
        field: "authType",
        message:
          'JIRA Cloud uses basic auth (email + apiToken); authType "pat" is for Jira Server / Data Center',
      };
    }
    if (!config.email) {
      return { field: "email", message: "JIRA Cloud provider requires email in config" };
    }
    if (!config.apiToken) {
      return { field: "apiToken", message: "JIRA Cloud provider requires apiToken in config" };
    }
    return null;
  }
  if (authType === "basic") {
    if (!config.username) {
      return {
        field: "username",
        message: "JIRA Server provider with basic auth requires username in config",
      };
    }
    if (!config.apiToken) {
      return {
        field: "apiToken",
        message: "JIRA Server provider with basic auth requires apiToken (the password) in config",
      };
    }
    return null;
  }
  if (!config.apiToken) {
    return {
      field: "apiToken",
      message: "JIRA Server provider requires apiToken (a personal access token) in config",
    };
  }
  return null;
}

export function asJiraConfig(config: TicketProviderConfig): JiraProviderConfig {
  const raw = config as JiraProviderConfig & { flavor?: string };
  const c: JiraProviderConfig =
    raw.flavor === "data-center"
      ? {
          ...raw,
          deployment: "server",
          authType: raw.authType ?? "basic",
          username: raw.username ?? raw.email,
        }
      : raw.flavor === "cloud" ||
          (!raw.deployment && raw.email && raw.authType === "basic" && !raw.username)
        ? { ...raw, deployment: "cloud" }
        : raw;
  const problem = jiraConfigProblem(c);
  if (problem) throw new Error(problem.message);
  // A trailing slash would double up in `<baseUrl>/browse/<key>`; axios joins
  // the REST paths either way.
  return { ...c, baseUrl: stripTrailingSlashes(c.baseUrl) };
}

type JiraClientOptions = ConstructorParameters<typeof Version3Client>[0];

/** The jira.js options for a config: host, how to authenticate, and the CA. */
function clientOptions(c: JiraProviderConfig): JiraClientOptions {
  const { deployment, authType } = resolveJiraAuth(c);
  const common = {
    host: c.baseUrl,
    baseRequestConfig: { adapter: guardedJiraAdapter(c.caPem) },
  };
  if (authType === "pat") {
    // jira.js sends an OAuth2 access token as `Authorization: Bearer` to
    // `host` (with a host and no refresh token it resolves nothing itself),
    // which is exactly how a Server / Data Center PAT travels.
    return { ...common, authentication: { oauth2: { accessToken: c.apiToken } } };
  }
  return {
    ...common,
    authentication: {
      basic: {
        email: (deployment === "cloud" ? c.email : c.username) as string,
        apiToken: c.apiToken,
      },
    },
  };
}

export function cloudClient(c: JiraProviderConfig): Version3Client {
  return new Version3Client(clientOptions(c));
}

export function serverClient(c: JiraProviderConfig): Version2Client {
  return new Version2Client(clientOptions(c));
}

const TLS_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * A readable reason for a failed request: the status or the socket error
 * class, never the response body (a Jira error page) or the credential.
 */
export function describeJiraError(err: unknown): string {
  const e = err as {
    status?: unknown;
    statusText?: unknown;
    message?: unknown;
    code?: unknown;
    cause?: { code?: unknown };
  };
  const status = typeof e?.status === "number" ? e.status : undefined;
  if (status === 401)
    return "Authentication failed (401): check the token, or the username and password";
  if (status === 403) {
    return "Forbidden (403): the account may not use the REST API, or Jira wants a CAPTCHA after failed logins";
  }
  if (status === 404) {
    return "Not found (404): check the base URL, including the context path (https://jira.example.com/jira)";
  }
  if (status !== undefined) {
    const text = typeof e.statusText === "string" && e.statusText ? ` ${e.statusText}` : "";
    return `Jira answered HTTP ${status}${text}`;
  }
  const code =
    typeof e?.code === "string"
      ? e.code
      : typeof e?.cause?.code === "string"
        ? e.cause.code
        : undefined;
  if (code && TLS_ERROR_CODES.has(code)) {
    return `TLS error ${code}: the Jira certificate is not trusted; set caPem or NODE_EXTRA_CA_CERTS`;
  }
  const message = typeof e?.message === "string" && e.message ? e.message : String(err);
  return code ? `${code}: ${message}` : message;
}
