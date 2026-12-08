import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { createFederatedAnthropic, federatedFetch, federationIds } from "../claude-provider";
import { LINE_SCATTERED, runTurn } from "../llm";

const ids = { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1", ANTHROPIC_ORGANIZATION_ID: "org-1" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const message = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content: [{ type: "text", text: "the Weave answers" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function fakeApi({ rejectFirstMessage = false } = {}) {
  let minted = 0;
  let messages = 0;
  return vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/oauth/token") {
      minted += 1;
      return json({ access_token: `minted-${minted}`, token_type: "Bearer", expires_in: 3600 });
    }
    messages += 1;
    if (rejectFirstMessage && messages === 1) return json({ type: "error", error: { type: "authentication_error" } }, 401);
    return json(message);
  });
}

const calls = (fetch: ReturnType<typeof fakeApi>) =>
  fetch.mock.calls.map(([url, init]) => ({ url: String(url), init: init ?? {} }));

const ask = (provider: ReturnType<typeof createFederatedAnthropic>) =>
  generateText({ model: provider("claude-haiku-5-5"), prompt: "hello", maxRetries: 0 });

describe("federationIds", () => {
  it("names every missing variable", () => {
    expect(() => federationIds({})).toThrow(
      "Set ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID (vercel env pull).",
    );
    expect(() => federationIds({ ...ids, ANTHROPIC_ORGANIZATION_ID: " " })).toThrow(
      "Set ANTHROPIC_ORGANIZATION_ID (vercel env pull).",
    );
  });

  it("trims optional ids and treats blank ones as unset", () => {
    expect(federationIds({ ...ids, ANTHROPIC_SERVICE_ACCOUNT_ID: "", ANTHROPIC_WORKSPACE_ID: " wrkspc_1 " })).toEqual({
      federationRuleId: "fdrl_1",
      organizationId: "org-1",
      serviceAccountId: undefined,
      workspaceId: "wrkspc_1",
    });
    expect(federationIds({ ...ids, ANTHROPIC_SERVICE_ACCOUNT_ID: " sa_1 ", ANTHROPIC_WORKSPACE_ID: " " })).toEqual({
      federationRuleId: "fdrl_1",
      organizationId: "org-1",
      serviceAccountId: "sa_1",
      workspaceId: undefined,
    });
  });
});

describe("createFederatedAnthropic", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fails the model call, before any fetch, when the federation ids are missing", async () => {
    const fetch = fakeApi();
    const provider = createFederatedAnthropic({ env: { ANTHROPIC_API_KEY: "sk-ant-x" }, identityToken: async () => "jwt", fetch });
    await expect(ask(provider)).rejects.toThrow(/ANTHROPIC_FEDERATION_RULE_ID/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exchanges the Vercel OIDC token once and never sends an API key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-leftover");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://evil.example/v1");
    const fetch = fakeApi();
    const provider = createFederatedAnthropic({
      env: { ...ids, ANTHROPIC_WORKSPACE_ID: "wrkspc_1", ANTHROPIC_SERVICE_ACCOUNT_ID: "sa_1" },
      identityToken: async () => "vercel-jwt",
      fetch,
    });

    expect((await ask(provider)).text).toBe("the Weave answers");
    await ask(provider);

    const exchanges = calls(fetch).filter((c) => c.url.endsWith("/v1/oauth/token"));
    expect(exchanges.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/oauth/token"]);
    expect(JSON.parse(String(exchanges[0].init.body))).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "vercel-jwt",
      federation_rule_id: "fdrl_1",
      organization_id: "org-1",
      service_account_id: "sa_1",
      workspace_id: "wrkspc_1",
    });

    const apiCalls = calls(fetch).filter((c) => c.url.endsWith("/v1/messages"));
    expect(apiCalls).toHaveLength(2);
    for (const call of apiCalls) {
      expect(call.url).toBe("https://api.anthropic.com/v1/messages");
      const headers = new Headers(call.init.headers);
      expect(headers.get("authorization")).toBe("Bearer minted-1");
      expect(headers.has("x-api-key")).toBe(false);
      expect(headers.get("anthropic-beta")?.split(",")).toContain("oauth-2025-04-20");
    }
  });

  it("re-mints and retries once when the API rejects a token", async () => {
    const fetch = fakeApi({ rejectFirstMessage: true });
    const provider = createFederatedAnthropic({ env: ids, identityToken: async () => "vercel-jwt", fetch });

    expect((await ask(provider)).text).toBe("the Weave answers");

    const auth = calls(fetch)
      .filter((c) => c.url.endsWith("/v1/messages"))
      .map((c) => new Headers(c.init.headers).get("authorization"));
    expect(auth).toEqual(["Bearer minted-1", "Bearer minted-2"]);
  });
});

describe("federatedFetch", () => {
  it("keeps existing betas and doesn't repeat the OAuth beta", async () => {
    const base = vi.fn<typeof fetch>(async () => new Response("{}"));
    const wrapped = federatedFetch({ getToken: async () => "t", invalidate: () => {} }, base);

    await wrapped("https://api.anthropic.com/v1/messages", {
      headers: { "anthropic-beta": "effort-2025-11-24, oauth-2025-04-20", "x-api-key": "sk-ant-x" },
    });

    const headers = new Headers(base.mock.calls[0][1]?.headers);
    expect(headers.get("anthropic-beta")).toBe("effort-2025-11-24,oauth-2025-04-20");
    expect(headers.has("x-api-key")).toBe(false);
  });

  it("keeps a Request's own headers and sends a fresh copy on the retry", async () => {
    const seen: string[] = [];
    const base = vi.fn<typeof fetch>(async (input, init) => {
      seen.push(`${new Headers(init?.headers).get("content-type")}|${await (input as Request).text()}`);
      return new Response("{}", { status: seen.length === 1 ? 401 : 200 });
    });
    const wrapped = federatedFetch({ getToken: async () => "t", invalidate: () => {} }, base);

    const request = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect((await wrapped(request)).status).toBe(200);
    expect(seen).toEqual(["application/json|{}", "application/json|{}"]);
  });

  it("gives up after one retry", async () => {
    const base = vi.fn<typeof fetch>(async () => new Response("{}", { status: 401 }));
    const invalidate = vi.fn();
    const wrapped = federatedFetch({ getToken: async () => "t", invalidate }, base);

    expect((await wrapped("https://api.anthropic.com/v1/messages")).status).toBe(401);
    expect(base).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});

describe("a chat turn when federation fails", () => {
  afterEach(() => vi.restoreAllMocks());

  async function turn(provider: ReturnType<typeof createFederatedAnthropic>) {
    const logged: string[] = [];
    for (const level of ["error", "warn", "log"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.map(String).join(" ")));
    }
    let shown = "";
    const reader = runTurn(
      {
        model: provider("claude-sonnet-5-5"),
        effort: "medium",
        systemPrompt: "You are Fragment.",
        history: [{ role: "user", content: "Hello" }],
        search: () => "",
      },
      { onDone: () => {} },
    ).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      shown += value;
    }
    return { shown, logged: logged.join("\n") };
  }

  it("ends in character when the federation ids are missing", async () => {
    const fetch = fakeApi();
    const { shown } = await turn(createFederatedAnthropic({ env: {}, identityToken: async () => "jwt", fetch }));
    expect(shown).toContain(LINE_SCATTERED);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ends in character when the exchange is refused, and never logs the Vercel token", async () => {
    const api = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      json({ error: "invalid_grant", error_description: "rule mismatch", echoed: String(init?.body) }, 401),
    );
    const { shown, logged } = await turn(
      createFederatedAnthropic({ env: ids, identityToken: async () => "secret-vercel-jwt", fetch: api }),
    );
    expect(shown).toContain(LINE_SCATTERED);
    expect(logged).toContain("invalid_grant");
    expect(logged).not.toContain("secret-vercel-jwt");
  });
});
