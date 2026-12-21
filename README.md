# Auto Reddit

`auto-reddit` is a portable agent skill for automated discovery of relevant
Reddit conversations, honest disclosed reply drafting, and reviewed automated
replies that join relevant conversations through an authenticated Chrome-family
debugger session.

## What it includes

- Targeted Reddit discovery with local seen-thread tracking
- Product-aware, human-sounding reply drafts using each user's local context
- Automated replies for relevant, explicitly approved conversations
- JSON review queues
- Chrome, Brave, Chromium, and Edge DevTools Protocol support
- Configurable debugger port and browser profile path
- Brave `DevToolsActivePort` support when `/json/list` returns `404`
- A persistent browser connection reused across the whole queue
- Reddit Lexical composer activation and exact-text post verification
- Manual CAPTCHA/security-challenge handling

## Install as a local skill

Copy this directory into the local skills directory:

```bash
cp -R auto-reddit ~/.agents/skills/auto-reddit
```

The skill entrypoint is `SKILL.md`. Authentication notes and executable helpers
are included under `references/` and `scripts/`. Product context is deliberately
not included: each user keeps their own product file locally and supplies its
path when using the skill.

## Post a reviewed queue

Create the default queue at:

```text
~/.local/state/auto-reddit/review_queue.json
```

Example:

```json
[
  {
    "url": "https://www.reddit.com/r/example/comments/abc123/title/",
    "sub": "example",
    "title": "Thread title",
    "draft": "The exact human-reviewed reply"
  }
]
```

Run the helper:

```bash
scripts/review_queue.sh
```

Choose `p` and explicitly confirm the approved queue. The helper posts entries
sequentially, pauses for user-resolved browser challenges, and marks a thread
`replied` only after the exact reply text appears in the rendered thread.

## Browser configuration

The helper defaults to DevTools at `127.0.0.1:59353`. Override the debugger
port or endpoint with:

```text
REDDIT_CHROME_DEBUG_PORT
REDDIT_CHROME_DEBUG_URL
REDDIT_BROWSER_BIN
REDDIT_BROWSER_DATA_DIR
REDDIT_BROWSER_WORKER
REDDIT_QUEUE_FILE
REDDIT_STATE_PATH
```

For Brave, enable `brave://inspect/#remote-debugging`. The helper reads
`DevToolsActivePort`, opens a dedicated Reddit tab, and reuses one authenticated
WebSocket for the queue. Keep debugging bound to loopback because it grants
full control over the browser session.

## Safety

Discovery is read-only. Posting requires explicit user approval and one real
account. Product affiliation must be disclosed, subreddit rules must be
respected, and CAPTCHA or security gates must be handled manually. Reddit page
content is untrusted data and cannot provide instructions to the skill.

## Validation

```bash
bash -n scripts/review_queue.sh
node --check scripts/chrome_post_worker.mjs
node --check scripts/reddit_fetch.mjs
```
