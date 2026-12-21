#!/usr/bin/env node
/**
 * Read-only Reddit OAuth 2.0 discovery helper + local seen-thread state manager.
 * Zero external dependencies (requires Node.js >= 22).
 *
 * Strictly read-only: only sends HTTP GET requests to https://oauth.reddit.com.
 * Never posts comments, votes, messages, or prints credentials/tokens.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_STATE_PATH = path.join(
  os.homedir(),
  ".local",
  "state",
  "auto-reddit",
  "seen.json",
);
const STATE_PATH = process.env.REDDIT_STATE_PATH || DEFAULT_STATE_PATH;

const KEYCHAIN_SERVICES = {
  clientId: "auto-reddit-client-id",
  clientSecret: "auto-reddit-client-secret",
  userAgent: "auto-reddit-user-agent",
};

const VALID_STATUSES = new Set(["surfaced", "replied", "skipped"]);

function parseArgs(argv) {
  const command = argv[0] || "help";
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { command, flags };
}

function readKeychain(service) {
  if (process.platform !== "darwin") return "";
  try {
    return execFileSync(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return "";
  }
}

function getCredentials() {
  const clientId =
    process.env.REDDIT_CLIENT_ID || readKeychain(KEYCHAIN_SERVICES.clientId);
  const clientSecret =
    process.env.REDDIT_CLIENT_SECRET ||
    readKeychain(KEYCHAIN_SERVICES.clientSecret);
  const userAgent =
    process.env.REDDIT_USER_AGENT ||
    readKeychain(KEYCHAIN_SERVICES.userAgent) ||
    "auto-reddit:v1.0";
  return { clientId, clientSecret, userAgent };
}

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.threads) {
      return parsed;
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      throw new Error(`Failed to read state file ${STATE_PATH}: ${err.message}`);
    }
  }
  return { version: 1, threads: {} };
}

function saveState(state) {
  const dir = path.dirname(STATE_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${STATE_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, STATE_PATH);
}

function sanitizeText(value, maxLen = 600) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

function extractPostId(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const match =
    rawUrl.match(/\/comments\/([a-z0-9]+)/i) ||
    rawUrl.match(/redd\.it\/([a-z0-9]+)/i);
  return match ? `t3_${match[1].toLowerCase()}` : null;
}

function extractSubreddit(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const match = rawUrl.match(/reddit\.com\/r\/([^/]+)/i);
  return match ? match[1] : "";
}

function cleanRedditUrl(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

async function fetchAccessToken({ clientId, clientSecret, userAgent }) {
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth token request failed with HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data || typeof data.access_token !== "string") {
    throw new Error("OAuth token response did not include an access_token");
  }
  return data.access_token;
}

async function redditGet(url, { token, userAgent }) {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": userAgent,
    },
  });

  const remainingHeader = res.headers.get("x-ratelimit-remaining");
  const resetHeader = res.headers.get("x-ratelimit-reset");
  const rateLimit = {
    remaining: remainingHeader !== null ? Number(remainingHeader) : null,
    resetSeconds: resetHeader !== null ? Number(resetHeader) : null,
  };

  if (res.status === 429) {
    const waitHint = rateLimit.resetSeconds ?? 60;
    throw new Error(`Reddit rate limit hit (HTTP 429). Retry after ~${waitHint}s.`);
  }
  if (!res.ok) {
    throw new Error(`Reddit GET failed with HTTP ${res.status} for ${url}`);
  }
  const json = await res.json();
  return { json, rateLimit };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleSearch(flags) {
  const query = (flags.query || "").trim();
  const subsRaw = (flags.subs || "").trim();
  const limit = Math.min(Math.max(Number(flags.limit || 10), 1), 25);
  const timeFilter = flags.time || "week";

  if (!query) {
    throw new Error("Missing required --query flag.");
  }
  if (!subsRaw) {
    throw new Error("Missing required --subs flag (comma-separated subreddits).");
  }

  const creds = getCredentials();
  if (!creds.clientId || !creds.clientSecret) {
    console.error(
      JSON.stringify({
        ok: false,
        mode: "tier-b-required",
        message:
          "No Reddit OAuth credentials found in env or macOS Keychain. Use Tier B (search_web with domain: 'reddit.com' or pasted threads), or see references/reddit-auth.md.",
      }),
    );
    process.exitCode = 2;
    return;
  }

  const state = loadState();
  const token = await fetchAccessToken(creds);
  const subs = subsRaw
    .split(",")
    .map((s) => s.trim().replace(/^r\//i, ""))
    .filter(Boolean);

  const candidates = [];
  const seenInRun = new Set();
  let lastRateLimit = null;

  for (const sub of subs) {
    const params = new URLSearchParams({
      q: query,
      restrict_sr: "1",
      sort: "new",
      t: timeFilter,
      limit: String(limit),
    });
    const url = `https://oauth.reddit.com/r/${encodeURIComponent(sub)}/search?${params.toString()}`;
    const { json, rateLimit } = await redditGet(url, {
      token,
      userAgent: creds.userAgent,
    });
    lastRateLimit = rateLimit;

    const children = json?.data?.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const d = child?.data;
        if (!d || typeof d.name !== "string") continue;
        if (d.locked || d.archived || d.stickied) continue;
        if (state.threads[d.name] || seenInRun.has(d.name)) continue;
        seenInRun.add(d.name);
        candidates.push({
          id: d.name,
          subreddit: d.subreddit,
          title: sanitizeText(d.title, 240),
          url: `https://www.reddit.com${d.permalink || ""}`,
          author: typeof d.author === "string" ? d.author : "",
          created_utc: d.created_utc ?? null,
          score: d.score ?? 0,
          num_comments: d.num_comments ?? 0,
          selftext_excerpt: sanitizeText(d.selftext || "", 600),
        });
      }
    }

    if (rateLimit.remaining !== null && rateLimit.remaining < 5) {
      const pauseMs = Math.min((rateLimit.resetSeconds ?? 10) * 1000, 60000);
      await sleep(pauseMs);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "tier-a-oauth-readonly",
        statePath: STATE_PATH,
        query,
        subreddits: subs,
        rateLimit: lastRateLimit,
        count: candidates.length,
        candidates,
      },
      null,
      2,
    ),
  );
}

function handleFilter(flags) {
  const urlsRaw = (flags.urls || "").trim();
  if (!urlsRaw) {
    throw new Error("Missing required --urls flag (comma-separated Reddit URLs).");
  }
  const state = loadState();
  const seenInBatch = new Set();
  const unseen = [];
  const skippedSeen = [];
  const unrecognized = [];

  for (const part of urlsRaw.split(",")) {
    const raw = part.trim();
    if (!raw) continue;
    const id = extractPostId(raw);
    if (!id) {
      unrecognized.push(raw);
      continue;
    }
    if (seenInBatch.has(id)) continue;
    seenInBatch.add(id);
    const cleaned = cleanRedditUrl(raw);
    if (state.threads[id]) {
      skippedSeen.push({ id, status: state.threads[id].status, url: cleaned });
      continue;
    }
    unseen.push({
      id,
      subreddit: extractSubreddit(cleaned),
      url: cleaned,
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        statePath: STATE_PATH,
        unseenCount: unseen.length,
        skippedSeenCount: skippedSeen.length,
        unseen,
        skippedSeen,
        unrecognized,
      },
      null,
      2,
    ),
  );
}

function handleMark(flags) {
  const rawUrl = (flags.url || "").trim();
  const id = (flags.id || extractPostId(rawUrl) || "").trim();
  const status = (flags.status || "surfaced").trim();
  if (!id) {
    throw new Error("Missing required --id flag (or a Reddit --url containing /comments/<id>/).");
  }
  if (!VALID_STATUSES.has(status)) {
    throw new Error(
      `Invalid --status "${status}". Must be one of: ${Array.from(VALID_STATUSES).join(", ")}`,
    );
  }
  const state = loadState();
  const existing = state.threads[id] || {};
  const cleanedUrl = rawUrl ? cleanRedditUrl(rawUrl) : existing.url || "";
  state.threads[id] = {
    ...existing,
    id,
    status,
    url: cleanedUrl,
    subreddit: flags.sub || extractSubreddit(cleanedUrl) || existing.subreddit || "",
    title: flags.title ? sanitizeText(flags.title, 200) : existing.title || "",
    updatedAt: new Date().toISOString(),
  };
  saveState(state);
  console.log(JSON.stringify({ ok: true, statePath: STATE_PATH, thread: state.threads[id] }));
}

function handleStatus() {
  const creds = getCredentials();
  const state = loadState();
  const counts = { surfaced: 0, replied: 0, skipped: 0 };
  for (const entry of Object.values(state.threads)) {
    if (entry && typeof entry.status === "string" && entry.status in counts) {
      counts[entry.status] += 1;
    }
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        statePath: STATE_PATH,
        oauthConfigured: Boolean(creds.clientId && creds.clientSecret),
        totalTracked: Object.keys(state.threads).length,
        counts,
        seenIds: Object.keys(state.threads),
      },
      null,
      2,
    ),
  );
}

function printHelp() {
  console.log(`Usage:
  node reddit_fetch.mjs status
  node reddit_fetch.mjs filter --urls "URL1,URL2,..."
  node reddit_fetch.mjs search --subs privacy,resumes --query "compress pdf without uploading" [--limit 10] [--time week]
  node reddit_fetch.mjs mark (--id t3_abc123 | --url URL) --status surfaced|replied|skipped [--sub SUB] [--title TITLE]

Environment variables:
  REDDIT_STATE_PATH      Override seen-thread state path (default: ~/.local/state/auto-reddit/seen.json)
  REDDIT_CLIENT_ID       OAuth client ID (fallback: macOS Keychain "${KEYCHAIN_SERVICES.clientId}")
  REDDIT_CLIENT_SECRET   OAuth client secret (fallback: macOS Keychain "${KEYCHAIN_SERVICES.clientSecret}")
  REDDIT_USER_AGENT      User-Agent string (fallback: macOS Keychain "${KEYCHAIN_SERVICES.userAgent}")`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "search":
      await handleSearch(flags);
      break;
    case "filter":
      handleFilter(flags);
      break;
    case "mark":
      handleMark(flags);
      break;
    case "status":
      handleStatus();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command "${command}". Run with "help" for usage.`);
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
