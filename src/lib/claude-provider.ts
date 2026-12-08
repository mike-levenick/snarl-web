import { createAnthropic, type AnthropicProvider } from "@ai-sdk/anthropic";
import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";
import { TokenCache } from "@anthropic-ai/sdk/lib/credentials/token-cache";
import { getVercelOidcToken } from "@vercel/oidc";

/**
 * Claude is reached only through Workload Identity Federation: the Vercel
 * OIDC token is exchanged for a short-lived Anthropic token, because the
 * Owner's Cyber Verification Program grant bars static API keys
 * (docs/claude-wif.md). There is no ANTHROPIC_API_KEY fallback.
 */

const API_HOST = "https://api.anthropic.com";
// Required on API requests authenticated with an OAuth bearer token.
const OAUTH_BETA = "oauth-2025-04-20";

type Env = Record<string, string | undefined>;

export type FederationIds = {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId?: string;
  workspaceId?: string;
};

export function federationIds(env: Env): FederationIds {
  const read = (name: string) => env[name]?.trim() || undefined;
  const federationRuleId = read("ANTHROPIC_FEDERATION_RULE_ID");
  const organizationId = read("ANTHROPIC_ORGANIZATION_ID");
  if (!federationRuleId || !organizationId) {
    const missing = [
      !federationRuleId && "ANTHROPIC_FEDERATION_RULE_ID",
      !organizationId && "ANTHROPIC_ORGANIZATION_ID",
    ].filter(Boolean);
    throw new Error(`Set ${missing.join(" and ")} (vercel env pull).`);
  }
  return {
    federationRuleId,
    organizationId,
    serviceAccountId: read("ANTHROPIC_SERVICE_ACCOUNT_ID"),
    workspaceId: read("ANTHROPIC_WORKSPACE_ID"),
  };
}

/**
 * Wraps fetch so every request carries a current bearer token and the OAuth
 * beta, and never an API key. A 401 means the server rejected a token that
 * still looked fresh: drop it and retry once with a new one, as the
 * Anthropic SDK does.
 */
export function federatedFetch(
  tokens: { getToken(): Promise<string>; invalidate(): void },
  baseFetch: typeof fetch = globalThis.fetch,
): typeof fetch {
  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input.clone() : input;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete("x-api-key");
    headers.set("authorization", `Bearer ${await tokens.getToken()}`);
    const betas = (headers.get("anthropic-beta") ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
    if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
    headers.set("anthropic-beta", betas.join(","));
    return baseFetch(request, { ...init, headers });
  };

  return async (input, init) => {
    const response = await send(input, init);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    tokens.invalidate();
    return send(input, init);
  };
}

export function createFederatedAnthropic({
  env,
  identityToken,
  fetch = globalThis.fetch,
}: {
  env: Env;
  identityToken: () => Promise<string>;
  fetch?: typeof globalThis.fetch;
}): AnthropicProvider {
  // Built on the first request, not here, so missing IDs fail inside the
  // model call, where the chat turn turns errors into an in-character line.
  let cache: TokenCache | undefined;
  const tokens = {
    getToken: async () => {
      cache ??= new TokenCache(
        oidcFederationProvider({
          ...federationIds(env),
          identityTokenProvider: identityToken,
          baseURL: API_HOST,
          fetch,
        }),
      );
      return cache.getToken();
    },
    invalidate: () => cache?.invalidate(),
  };
  return createAnthropic({
    baseURL: `${API_HOST}/v1`,
    // A placeholder so the provider never falls back to ANTHROPIC_API_KEY;
    // federatedFetch replaces it on every request.
    authToken: "federated",
    fetch: federatedFetch(tokens, fetch),
  });
}

let provider: AnthropicProvider | undefined;

// On Vercel the OIDC token comes from the current request's headers; in local
// dev it comes from VERCEL_OIDC_TOKEN in .env.local (`vercel env pull`).
export function anthropic(modelId: string) {
  provider ??= createFederatedAnthropic({ env: process.env, identityToken: () => getVercelOidcToken() });
  return provider(modelId);
}
