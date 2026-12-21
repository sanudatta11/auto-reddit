#!/usr/bin/env bash
set -euo pipefail

SKILL_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
FETCH_SCRIPT="${REDDIT_FETCH_SCRIPT:-$SKILL_DIR/scripts/reddit_fetch.mjs}"
QUEUE_FILE="${REDDIT_QUEUE_FILE:-$HOME/.local/state/auto-reddit/review_queue.json}"
CHROME_DEBUG_PORT="${REDDIT_CHROME_DEBUG_PORT:-59353}"
CHROME_DEBUG_URL="${REDDIT_CHROME_DEBUG_URL:-http://127.0.0.1:$CHROME_DEBUG_PORT}"
BROWSER_BIN="${REDDIT_BROWSER_BIN:-}"
BROWSER_DATA_DIR="${REDDIT_BROWSER_DATA_DIR:-$HOME/Library/Application Support/BraveSoftware/Brave-Browser}"
WORKER_SCRIPT="${REDDIT_BROWSER_WORKER:-$SKILL_DIR/scripts/chrome_post_worker.mjs}"

if [[ -z "$BROWSER_BIN" ]]; then
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "$(command -v google-chrome 2>/dev/null || true)" \
    "$(command -v brave 2>/dev/null || true)" \
    "$(command -v chromium 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      BROWSER_BIN="$candidate"
      break
    fi
  done
fi

usage() {
  cat <<'EOF'
Usage: review_queue.sh [queue.json]

Environment:
  REDDIT_QUEUE_FILE             Queue path (default: ~/.local/state/auto-reddit/review_queue.json)
  REDDIT_CHROME_DEBUG_PORT      Chrome DevTools port (default: 59353)
  REDDIT_CHROME_DEBUG_URL       Chrome DevTools base URL (overrides host/port)
  REDDIT_BROWSER_BIN             Optional Chrome/Brave/Chromium executable hint
  REDDIT_BROWSER_DATA_DIR        Browser profile root containing DevToolsActivePort
  REDDIT_BROWSER_WORKER          Persistent CDP worker path

Queue JSON may be an array, or an object with an "items" or "threads" array:
[
  {"url":"https://www.reddit.com/r/example/comments/abc123/title/",
   "sub":"example", "draft":"A short, disclosed reply."}
]
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi
if [[ $# -gt 1 ]]; then
  usage >&2
  exit 2
fi
if [[ $# == 1 ]]; then
  QUEUE_FILE="$1"
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "Error: jq is required to read $QUEUE_FILE." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required for Chrome DevTools posting." >&2
  exit 1
fi
if [[ ! -f "$QUEUE_FILE" ]]; then
  echo "Error: queue JSON does not exist: $QUEUE_FILE" >&2
  echo "Create it using the format shown by: $0 --help" >&2
  exit 1
fi

queue_json=$(jq -ce '
  if type == "array" then .
  elif (.items | type?) == "array" then .items
  elif (.threads | type?) == "array" then .threads
  else error("expected an array, or an object with an items/threads array")
  end
  | map(select(.url and .draft))
' "$QUEUE_FILE")
queue_entries=()
while IFS= read -r queue_entry; do
  queue_entries+=("$queue_entry")
done < <(jq -c '.[]' <<<"$queue_json")

SEEN_FILE="${REDDIT_STATE_PATH:-$HOME/.local/state/auto-reddit/seen.json}"

chrome_post() {
  local url="$1"
  local draft="$2"

  REDDIT_CHROME_DEBUG_URL="$CHROME_DEBUG_URL" REDDIT_BROWSER_DATA_DIR="$BROWSER_DATA_DIR" node - "$CHROME_DEBUG_PORT" "$url" "$draft" <<'NODE'
const [port, targetUrl, draft] = process.argv.slice(2);
const fs = await import('node:fs/promises');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const debugUrl = process.env.REDDIT_CHROME_DEBUG_URL || `http://127.0.0.1:${port}`;
const normalizedDebugUrl = debugUrl.endsWith('/') ? debugUrl.slice(0, -1) : debugUrl;
const endpoint = `${normalizedDebugUrl}/json/list`;

function fail(message, code = 1) {
  console.error(`Chrome post failed: ${message}`);
  process.exit(code);
}

let nextId = 1;
const pending = new Map();

let socket;
let sessionId;

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

async function openSocket(url) {
  socket = new WebSocket(url);
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });
  });
}

async function connectToPage() {
  try {
    const response = await fetch(endpoint);
    if (response.ok) {
      const pages = await response.json();
      const page = pages.find((candidate) => candidate.type === 'page' && candidate.webSocketDebuggerUrl);
      if (page) {
        await openSocket(page.webSocketDebuggerUrl);
        return;
      }
    }
  } catch {}

  const dataDirs = [
    process.env.REDDIT_BROWSER_DATA_DIR,
    `${process.env.HOME}/Library/Application Support/BraveSoftware/Brave-Browser`,
    `${process.env.HOME}/.config/BraveSoftware/Brave-Browser`,
    `${process.env.HOME}/Library/Application Support/Google/Chrome`,
    `${process.env.HOME}/.config/google-chrome`,
  ].filter(Boolean);

  for (const dataDir of [...new Set(dataDirs)]) {
    try {
      const activePort = (await fs.readFile(`${dataDir}/DevToolsActivePort`, 'utf8')).trim().split(/\r?\n/);
      const activePortNumber = activePort[0];
      const activePath = activePort[1];
      if (!activePortNumber || !activePath) continue;
      const wsUrl = activePath.startsWith('ws://')
        ? activePath
        : `ws://127.0.0.1:${activePortNumber}${activePath.startsWith('/') ? activePath : `/${activePath}`}`;
      await openSocket(wsUrl);
      const targets = await send('Target.getTargets');
      const target = targets.targetInfos.find((candidate) => candidate.type === 'page');
      if (!target) throw new Error(`no page target found in ${dataDir}`);
      const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      sessionId = attached.sessionId;
      return;
    } catch (error) {
      if (socket) socket.close();
      socket = undefined;
      sessionId = undefined;
      if (error?.code === 'ENOENT') continue;
    }
  }
  throw new Error(`cannot find a usable DevTools page: ${endpoint} returned 404 and no DevToolsActivePort was usable`);
}

try {
  await connectToPage();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: targetUrl });
  await sleep(3000);

  const script = `(() => {
    const text = document.body?.innerText || '';
    const visible = (node) => {
      const style = getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && node.getClientRects().length > 0;
    };
    const challengeText = /verify you are human|complete (?:the )?captcha|captcha required|network security error|suspicious activity|automated queries/i;
    const challengeWidget = [...document.querySelectorAll('iframe, [role="dialog"], [class*="captcha" i], [id*="captcha" i]')]
      .some((node) => visible(node) && /captcha|recaptcha|hcaptcha|verify/i.test(node.id + ' ' + node.className + ' ' + (node.getAttribute('src') || '') + ' ' + (node.innerText || '')));
    if (challengeText.test(text) || challengeWidget) {
      return { ok: false, reason: 'Reddit displayed a CAPTCHA, security block, or challenge.' };
    }

    const editor = document.querySelector(
      'textarea[name="comment"], textarea[name="text"], textarea[placeholder*="comment" i], [contenteditable="true"]'
    );
    if (!editor) return { ok: false, reason: 'comment editor was not found; open the thread and inspect it manually.' };

    const value = ${JSON.stringify(draft)};
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(editor, value);
      else editor.value = value;
    } else {
      editor.textContent = value;
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));

    const form = editor.closest('form');
    const buttons = [...(form || document).querySelectorAll('button, [role="button"]')];
    const submit = buttons.find((button) => {
      const label = (button.innerText || button.getAttribute('aria-label') || '').trim();
      return !button.disabled && /^(comment|reply|post)(\s|$)/i.test(label);
    }) || (form && form.querySelector('button[type="submit"]'));
    if (!submit || submit.disabled) return { ok: false, reason: 'reply button was not found or is disabled.' };
    submit.click();
    return { ok: true };
  })()`;

  const result = await send('Runtime.evaluate', {
    expression: script,
    returnByValue: true,
    awaitPromise: true,
  });
  const value = result?.result?.value;
  if (!value?.ok) {
    const reason = value?.reason || 'the browser rejected the post';
    fail(reason, /captcha|network security|suspicious activity|blocked/i.test(reason) ? 42 : 1);
  }
  await sleep(1500);

  const after = await send('Runtime.evaluate', {
    expression: `(() => {
      const text = document.body?.innerText || '';
      const visible = (node) => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && node.getClientRects().length > 0;
      };
      const challengeText = /verify you are human|complete (?:the )?captcha|captcha required|network security error|suspicious activity|automated queries/i;
      const challengeWidget = [...document.querySelectorAll('iframe, [role="dialog"], [class*="captcha" i], [id*="captcha" i]')]
        .some((node) => visible(node) && /captcha|recaptcha|hcaptcha|verify/i.test(node.id + ' ' + node.className + ' ' + (node.getAttribute('src') || '') + ' ' + (node.innerText || '')));
      if (challengeText.test(text) || challengeWidget) return { challenge: true };
      const normalize = (value) => value.replace(/\\s+/g, ' ').trim();
      const expected = normalize(${JSON.stringify(draft)});
      const pageText = normalize(text);
      return { verified: expected.length > 0 && pageText.includes(expected) };
    })()`,
    returnByValue: true,
  });
  if (after?.result?.value?.challenge) fail('Reddit displayed a CAPTCHA, security block, or challenge after submit.', 42);
  if (after?.result?.value?.verified !== true) {
    fail('Reddit did not show the exact reply text after submission; nothing was marked replied.');
  }
  console.log('Posted through the connected Chrome tab.');
} catch (error) {
  fail(error.message);
} finally {
  if (socket) socket.close();
}
NODE
}

worker_dir=""
worker_pid=""
worker_port=""

cleanup_worker() {
  if [[ -n "$worker_pid" ]]; then
    kill "$worker_pid" 2>/dev/null || true
    wait "$worker_pid" 2>/dev/null || true
  fi
  if [[ -n "$worker_dir" ]]; then
    rm -f "$worker_dir/port" "$worker_dir/error"
    rmdir "$worker_dir" 2>/dev/null || true
  fi
}
trap cleanup_worker EXIT INT TERM

start_worker() {
  if [[ -n "$worker_pid" ]] && kill -0 "$worker_pid" 2>/dev/null; then return 0; fi
  if [[ ! -f "$WORKER_SCRIPT" ]]; then
    echo "Chrome worker is missing: $WORKER_SCRIPT" >&2
    return 1
  fi
  worker_dir=$(mktemp -d "${TMPDIR:-/tmp}/reddit-cdp.XXXXXX")
  node "$WORKER_SCRIPT" "$CHROME_DEBUG_PORT" "$BROWSER_DATA_DIR" --server "$worker_dir/port" \
    >"$worker_dir/error" 2>&1 &
  worker_pid=$!
  for _ in {1..50}; do
    [[ -s "$worker_dir/port" ]] && break
    if ! kill -0 "$worker_pid" 2>/dev/null; then
      echo "Chrome worker failed to start:" >&2
      sed -n '1,10p' "$worker_dir/error" >&2 || true
      return 1
    fi
    sleep 0.1
  done
  if [[ ! -s "$worker_dir/port" ]]; then
    echo "Chrome worker did not open its local control port." >&2
    return 1
  fi
  worker_port=$(sed -n '1p' "$worker_dir/port")
}

chrome_post() {
  local url="$1"
  local draft="$2"
  local request result ok challenge reason

  start_worker || return 1
  result=$(node - "$worker_port" "$url" "$draft" <<'NODE'
const net = require('node:net');
const [port, url, draft] = process.argv.slice(2);
const client = net.createConnection({host: '127.0.0.1', port: Number(port)}, () => {
  client.write(JSON.stringify({url, draft}) + '\n');
});
let output = '';
client.setEncoding('utf8');
client.on('data', (chunk) => { output += chunk; });
client.on('end', () => { process.stdout.write(output.trim()); });
client.on('error', (error) => { console.error(error.message); process.exit(1); });
NODE
  ) || {
    echo "Chrome post failed: persistent worker exited." >&2
    return 1
  }
  ok=$(jq -r '.ok // false' <<<"$result")
  if [[ "$ok" == true ]]; then
    echo "Posted and verified through the connected browser." >&2
    return 0
  fi
  challenge=$(jq -r '.challenge // false' <<<"$result")
  reason=$(jq -r '.reason // "browser posting failed"' <<<"$result")
  echo "Chrome post failed: $reason" >&2
  [[ "$challenge" == true ]] && return 42
  return 1
}

echo "=== Auto Reddit Review Queue ==="
echo "Queue: $QUEUE_FILE"
echo "Threads queued: ${#queue_entries[@]}"
echo "Chrome debugging: $CHROME_DEBUG_URL"
if [[ -n "$BROWSER_BIN" ]]; then
  echo "Browser detected: $BROWSER_BIN"
else
  echo "Browser detected: none (set REDDIT_BROWSER_BIN if needed)"
fi
echo ""

post_all=0

for i in "${!queue_entries[@]}"; do
  entry="${queue_entries[$i]}"
  url=$(jq -r '.url' <<<"$entry")
  sub=$(jq -r '.subreddit // .sub // "(unknown subreddit)"' <<<"$entry")
  title=$(jq -r '.title // empty' <<<"$entry")
  draft=$(jq -r '.draft' <<<"$entry")

  already_handled=""
  if [[ -f "$SEEN_FILE" ]]; then
    already_handled=$(node -e '
      const fs = require("fs");
      const [file, url] = process.argv.slice(1);
      const m = url.match(/\/comments\/([a-z0-9]+)/i);
      const id = m ? "t3_" + m[1].toLowerCase() : "";
      try {
        const s = JSON.parse(fs.readFileSync(file, "utf8"));
        const st = s?.threads?.[id]?.status || "";
        process.stdout.write(st === "replied" || st === "skipped" ? st : "");
      } catch {}
    ' "$SEEN_FILE" "$url")
  fi
  if [[ -n "$already_handled" ]]; then
    echo "[$((i + 1))/${#queue_entries[@]}] Skipping ($already_handled): $url"
    continue
  fi

  echo "----------------------------------------"
  echo "[$((i + 1))/${#queue_entries[@]}] $sub${title:+ — $title}"
  echo "URL: $url"
  echo ""
  echo "$draft"
  echo ""

  while true; do
    if [[ "$post_all" == 1 ]]; then
      action="p"
    else
      read -r -p "Action: [o]pen + copy, [p]ost via Chrome, [r]eplied, [s]kip, [q]uit > " action
    fi
    case "${action:-}" in
      o|O)
        if command -v pbcopy >/dev/null 2>&1; then
          printf '%s' "$draft" | pbcopy
        fi
        if command -v open >/dev/null 2>&1; then
          open "$url"
          echo "-> Opened in default browser and copied draft when pbcopy is available (Cmd+V to paste)."
        else
          echo "-> Open the URL manually: $url"
        fi
        ;;
      p|P)
        if [[ "$post_all" == 0 ]]; then
          read -r -p "Type p to submit this item and then all remaining queue items through Chrome: " confirmation
          if [[ "$confirmation" != "p" && "$confirmation" != "P" ]]; then
            echo "-> Not posted."
            continue
          fi
          post_all=1
        fi
        if chrome_post "$url" "$draft"; then
          node "$FETCH_SCRIPT" mark --url "$url" --status replied
          echo "-> Marked as replied in seen.json."
          break
        else
          chrome_status=$?
        fi
        if [[ "$chrome_status" == 42 ]]; then
          echo "-> Challenge detected. Complete it manually in the visible browser."
          read -r -p "When finished, type d to retry this item (anything else stops the batch): " challenge_done
          if [[ "$challenge_done" == "d" || "$challenge_done" == "D" ]]; then
            echo "-> Retrying the same item."
            continue
          fi
        fi
        post_all=0
        echo "-> Not marked; batch stopped. Resolve the browser error and choose an action again."
        ;;
      r|R)
        node "$FETCH_SCRIPT" mark --url "$url" --status replied
        echo "-> Marked as replied in seen.json (no browser action)."
        break
        ;;
      s|S)
        node "$FETCH_SCRIPT" mark --url "$url" --status skipped
        echo "-> Marked as skipped in seen.json."
        break
        ;;
      q|Q)
        echo "Bye!"
        exit 0
        ;;
      *)
        echo "Enter o, p, r, s, or q."
        ;;
    esac
  done
done

echo ""
echo "Done! Current tracking status:"
node "$FETCH_SCRIPT" status
