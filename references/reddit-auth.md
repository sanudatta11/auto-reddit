# Reddit Auth & API Setup (2026)

## Responsible Builder Policy (important)

Reddit retired instant self-service OAuth app creation at `https://www.reddit.com/prefs/apps/` under its **Responsible Builder Policy** (late 2025). New OAuth client IDs require manual approval through Reddit Support:

- Policy docs: `https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy`
- Access request form: `https://support.reddithelp.com/hc/en-us/requests/new`

Also note:
- Unauthenticated `.json` endpoints now return `403 Forbidden`.
- Native `.rss` feeds have been discontinued.
- General personal/marketing scripts face high rejection rates on new OAuth requests.

Because of this, the skill supports two clean paths:

---

## Tier B — Default zero-setup path (works immediately)
No credentials required:
1. The agent searches `domain: "reddit.com"` using high-intent phrases from the user's local product context.
2. Deduplicate candidate URLs with `node scripts/reddit_fetch.mjs filter --urls "..."`.
3. You paste full thread URLs/text for any thread you want deeper comment context on.
4. Deduplication runs locally via `~/.local/state/auto-reddit/seen.json`.

### Optional: Greenfield Responsible Builder Policy Request Template
If you want to apply for a read-only OAuth client ID at `https://support.reddithelp.com/hc/en-us/requests/new`:

> **Subject:** Read-only personal OAuth script request (Responsible Builder Policy)
>
> **Use case:** Single-user, local macOS read-only search utility for monitoring a small set of subreddits (e.g., r/privacy, r/software, r/resumes) for questions about local-only/offline PDF, image, and document conversion tools.
>
> **Compliance commitments:**
> - **Read-only scope (`read`) only** — no automated posting, commenting, voting, or messaging; a human reviews and writes any reply manually.
> - **Low volume** — manual or daily runs well under 100 QPM, respecting `X-Ratelimit-Remaining` and `X-Ratelimit-Reset`.
> - **No AI model training, no data resale, no redistribution** — local ephemeral deduplication of post IDs only.
> - **Unique `User-Agent`:** `auto-reddit:v1.0 (by /u/<YOUR_REDDIT_USERNAME>)`

---

## Tier A — Read-only OAuth 2.0 (if you have legacy or approved credentials)

If you already own a Reddit `script` app `client_id` / `client_secret` (or get approved via the support form), store them securely in **macOS Keychain** so they never touch git or chat history:

```bash
security add-generic-password -U -a "$USER" -s "auto-reddit-client-id" -w "YOUR_CLIENT_ID"
security add-generic-password -U -a "$USER" -s "auto-reddit-client-secret" -w "YOUR_CLIENT_SECRET"
security add-generic-password -U -a "$USER" -s "auto-reddit-user-agent" -w "auto-reddit:v1.0 (by /u/YOUR_REDDIT_USERNAME)"
```

Alternatively, export them in your shell session (never commit to a repo):

```bash
export REDDIT_CLIENT_ID="YOUR_CLIENT_ID"
export REDDIT_CLIENT_SECRET="YOUR_CLIENT_SECRET"
export REDDIT_USER_AGENT="auto-reddit:v1.0 (by /u/YOUR_REDDIT_USERNAME)"
```

### Verify Tier A connectivity (read-only)

```bash
node scripts/reddit_fetch.mjs search \
  --subs privacy \
  --query "compress pdf without uploading" \
  --limit 5 \
  --time week
```

### Rate limits & safety rules
- Standard free-tier OAuth budget is **100 queries per minute** averaged over a rolling 10-minute window.
- `scripts/reddit_fetch.mjs` reads `X-Ratelimit-Remaining` and `X-Ratelimit-Reset` and backs off cleanly.
- The script performs **read-only `GET` requests only** (`oauth.reddit.com`). It never posts comments, votes, sends DMs, or accesses browser cookies.
- If a Keychain item needs to be removed later:
  ```bash
  security delete-generic-password -a "$USER" -s "auto-reddit-client-id"
  security delete-generic-password -a "$USER" -s "auto-reddit-client-secret"
  security delete-generic-password -a "$USER" -s "auto-reddit-user-agent"
  ```
