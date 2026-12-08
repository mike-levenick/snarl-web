# Claude via Workload Identity Federation (CVP, due Dec 15, 2026)

The Owner's Cyber Verification Program grant bars static API keys from Dec 15, 2026.
snarl-web's key `snarl-web-vercel` (workspace Alae Draconis) is replaced by
Workload Identity Federation (WIF): Vercel's per-request OIDC token is exchanged
for a short-lived Anthropic token. hanasou did the same in its PR #81 (its
`docs/adr/0005-claude-auth-via-workload-identity.md` has the reasoning).

Nothing here is secret: the issuer, rule, org and workspace IDs are identifiers.

## Values (read from snarl-web's Vercel token, 2026-12-08)

| | |
|---|---|
| Issuer | `vercel` (`fdis_01AEpNLwDSrG8Q9wT3o1v2ZC`), shared with hanasou, same Vercel team |
| Audience (`aud`) | `https://vercel.com/michaellevenick-1933s-projects` |
| `project_id` | `prj_wt9dO5av5l6DhWMutNDu4R3iMegM` |
| `owner_id` | `team_T8Bcg1qP2grz9GZmgZjQVzoF` |
| Org ID | `bc45dcb4-ad49-44f3-a3ce-5cf2fbcacb96` |

## Steps

1. ⏳ **You, Console → Service accounts**: create `snarl-web-vercel-sa` (any name), a member of **Alae Draconis**.
2. ⏳ **You, Console → Workload identity → Rules → Create rule**:
   - Issuer: `vercel` (already registered; don't add another)
   - Additional claim conditions: `project_id` = `prj_wt9dO5av5l6DhWMutNDu4R3iMegM`, `owner_id` = `team_T8Bcg1qP2grz9GZmgZjQVzoF`
   - Expected audience: `https://vercel.com/michaellevenick-1933s-projects` (**required**; blank rejects Vercel's tokens)
   - Target: the service account from step 1
   - Workspaces: **Alae Draconis only** (remove Default)
   - Scope `workspace:developer`, token lifetime 10 minutes
   - Send Claude the **rule ID** and the **Alae Draconis workspace ID** (`wrkspc_…`, Console → Workspaces)
3. ✅ Claude: code on branch `feat/claude-wif`. `src/lib/claude-provider.ts` wraps the AI SDK
   provider's `fetch`: it mints the token through the Anthropic SDK's `oidcFederationProvider`
   and `TokenCache`, sends it as a bearer token with the `oauth-2025-04-20` beta, and retries
   once on a 401. It never sends an API key. Tests are teeth-checked with 10 mutations.
4. ⏳ Claude: set `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_WORKSPACE_ID` in Vercel (all environments).
5. ⏳ Verify: local `npm run dev` chat turn, then the PR's preview. Play a session as CLAUDE.md asks: greet, search a PC and an NPC, a restricted topic, prophecy, a meta probe, reload. The conversation title (Haiku) must also appear.
   - Local dev: the pulled `VERCEL_OIDC_TOKEN` lasts 12 h. snarl-web is linked through
     `.vercel/repo.json`, which `@vercel/oidc` can't refresh from, so re-run
     `vercel env pull .env.local` when chat fails with an OIDC refresh error.
6. ⏸ Merge; production switches on deploy. Then **you delete `snarl-web-vercel`** in the Console, and Claude removes `ANTHROPIC_API_KEY` from Vercel and `.env`/`.env.local`.
