# Decisions

Newest first within each section. PLAN.md is the original plan. Where this file differs, this file is right.

## Status

- Phases 0 to 2 are done: local use.
- Phase 3, sign-in for chat websites, is built and tested on this computer. Its last exit test is still to do: connect claude.ai over the internet, then use it from the phone.
- **The phone tests of Phase 0 moved to Phase 4**, which is the first phase that needs them.

## Phase 0: go (31 December 2026)

The user said go: the need is real and the path works. Funnel is off again, and the test server (`spike/`) is deleted because Phase 3 replaces it.

- Need: answered. The user wants to use several chat websites, which the folder access built into Claude cannot do.
- Path, on this PC: `spike/phase0.mjs` answers 2025 and 2026 protocol clients over HTTP, offers a link only to clients that say they can show one, and serves nothing but `/mcp`. Checked with `spike/check.mjs`.
- Path, from the internet: works (Tailscale 1.106.6, 31 December 2026). Funnel on port 443 passed all of `spike/check.mjs` through its public address, with a valid certificate. Port 8443 (`tailscale serve`) opened on this PC and refused a connection through the same public address.
- To repeat that test, look the name up with a public DNS server. On a Tailscale device the name leads to the private address, which proves nothing about the internet.
- Claude's chat app connects without sign-in and calls both tools, with protocol 2026-07-28 (client `Anthropic/ClaudeAI`). It declared only the `io.modelcontextprotocol/ui` extension and no `elicitation`, although Anthropic's connector docs say its chat apps can show link requests. So every tool reply must work without one, for example by giving the review address as plain text. Which app made the call (web, desktop or phone) is not known yet.
- Still to record, in Phase 4: the same calls from the phone app, other chat websites, and whether port 8443 stays closed to a phone on mobile data without Tailscale.

## Phase 3: sign-in and remote access (31 December 2026)

### Which apps may sign in

Only an app whose return address is on a fixed list can register, so the result of a sign-in cannot go to a stranger's server. The list is in `src/auth/provider.ts`.

| App | Where the address comes from |
|---|---|
| Claude | Anthropic's connector docs (`claude.com/docs/connectors/building/authentication`). `claude.com` is on the list as the same path on their new domain |
| ChatGPT | OpenAI's docs (`developers.openai.com/apps-sdk/build/auth`), both the fixed address and the one per connector |
| Mistral | Several integrators, in agreement. Mistral does not document it |
| Perplexity | Third parties that quote Perplexity's help pages |
| Grok | Grok's own client document (`grok.com/oauth/mcp-client.json`, read on 31 December 2026), for grok.com and the xAI console. X's developer docs give the same address |
| Programs on this computer | `localhost`, `127.0.0.1` and `[::1]`, on any port, for Claude Code and MCP Inspector |

Not tried with Grok itself. The Solana Foundation reported in September 2026 that Grok stopped right after registering at their server, for a reason they did not find.

Gemini is not on the list: its custom apps are for the United States only, and it has not been asked for.

When an app is refused, the terminal that runs `peekfile start` prints the address it asked for, so it can be checked and added.

### Where it differs from the plan

- **Every connection needs a pairing code**, also in a browser that connected before. The library would have let that browser through.
- **Tokens are random text, stored as hashes, and looked up on every request.** So there are no signing keys to keep, and disconnecting works at once. The library still wants a key at start; it gets a new one each time and signs nothing with it.
- **10,000 unconnected apps, not 20, and for 30 days, not an hour.** With few places, one stranger could push out an app while the user is still typing the code: with 200, two addresses needed five seconds. And an app remembers its registration, so after an hour it could never connect again. The price is that strangers can fill about 200 MB of disk. An app that the user connected is not pushed out.
- **A pairing code has no limit on wrong tries.** The plan has five. The code is one for the whole server, so a stranger could use them up and the user's right code was refused. There are 852 billion codes and each lives for two minutes, so guessing is hopeless without a limit.
- **A used refresh token works again for 60 seconds.** Later it ends the connection, as in the plan. Without the minute, a lost answer or two renewals at once cut the connection. If one token led to two lines of renewals, the first one to go on marks the other as used, so a copy cannot live on beside the real app.
- **Disconnect deletes the access of an app but not its registration.** Some apps keep using the registration, and could never connect again without it.
- **The limit of 120 requests a minute counts a whole /48 of IPv6 as one sender**, because one person can get that many addresses for free.
- **An app's registration keeps only the seven fields that signing in needs.** Others can make the library fetch an address the stranger chose, or loosen its rules.
- **No client ID documents (CIMD).** They would need requests from this computer to an address a stranger sends. All apps above can register instead.
- **A connection ends after a year**, or after 30 days without use.
- **The sign-in page leaves out two security headers that the review page has.** Chrome applies `form-action` to the redirect back to the app too, and `Cross-Origin-Opener-Policy` cuts the link to a chat that opened the page as a pop-up. The page has no script, and everything on it is escaped.
- **The Apps page** has the pairing button, the list of connected apps and Disconnect. The plan's Settings screen would also list shared folders; `peekfile folders` does that.
- **A tunnel is not started by PeekFile.** The user runs `tailscale funnel` once. Opening a computer to the internet should be a step the user takes knowingly.

### Known limits

- Many computers together can still push out a sign-in that is under way, or slow the server down. They get nothing, and connected apps stay connected.
- An app that has lost its connection and whose registration is gone shows "Remove PeekFile from the chat app and add it again".

## Fixed defects of 0.1

An independent review on 31 December 2026 found 12 defects. All are fixed, each with a test where a test can show it, and the reviewer's own scripts no longer reproduce them. What the fixes changed for users:

- A change may have at most 20,000 changed lines, and its diff at most 2 million characters.
- New file names with invisible characters are refused.
- The text of a withdrawn or expired change is deleted at once. Rejected and applied ones are kept for 30 days.
- An interrupted change whose folder is gone for good can be closed with "Give up".
- A locked file or a missing drive leaves the change waiting, and no longer counts as a conflict.
- The "downloaded from the internet" mark survives apply and undo. The Hidden attribute is still lost.
- A folder listing has 300 entries per page.

Not changed:

- `~/.claude`, `~/.config`, `~/Documents` and `~/OneDrive` can be shared without an extra warning.
- Browsers send the cookie of the review page to every port of `127.0.0.1`. A program of another account on this computer could collect it that way. Not proven.

## Changes to the plan (31 December 2026)

### Data lives in `~/.peekfile`, not in `%LOCALAPPDATA%`

Claude Desktop on Windows is a packaged app (`Claude_pzs8sxrjxfjjc`). Windows redirects what such an app and its child processes write to AppData into a private copy. Checked on this machine: a file written to `%LOCALAPPDATA%` from inside the app appeared under `Packages\Claude_...\LocalCache\Local`. An MCP server started by Claude Desktop would have stored proposals where the review page, started from a terminal, cannot see them.

### SQLite from Node instead of JSON files

Two processes share the state. "The AI withdraws it" and "the user approves it" must not both win, and a lock must not outlive a crash. `node:sqlite` gives both, without a dependency or a native module to install. Cost: Node 24 still calls it experimental, so the CLI hides that one warning, and a Node upgrade needs a test run.

### An apply error returns the change to waiting

The plan ends such a change as `failed`. When every original is back in place, a locked file or a full disk is worth a second try, so the change goes back to `pending` with the reason. `failed` now means a crash interrupted it.

### Shared folders may not overlap

With one folder inside another, the same file could be read-only under one name and writable under the other.

### No network folders

Replacing a file by rename, and flushing it, is not dependable there.

### More names count as secret than in the plan

Added: `*.env`, `.envrc`, `.kube`, `.docker`, `.git-credentials`, `.pypirc`, `.pgpass`, `.htpasswd`, `id_dsa*`, `id_ecdsa*`, `*.p8`, `*.ppk`, `*.jks`, `*.keystore`, `client_secret*`.

## Left out of 0.1

- `init`: the first command creates what it needs.
- `doctor`.
- Marking the changed words inside a changed line.
- A CI workflow: there is no repository yet.

## Checked facts

- `ENV~1` resolves to `.env`, `.env::$DATA` reads it, and `realpath.native` returns the long name in its true case. The guard relies on the last one.
- `NUL` is "not found" to `realpath`, so without the name check it would look like a free name for a new file.
- Renaming over a file that another program holds open fails with EPERM on Windows.
- The server answers both 2025 and 2026 protocol clients over stdio, and MCP Inspector can use it.

## Not checked yet

- A conversation with a live model. The Claude Code login on this machine had expired.
- Claude Desktop itself.
- Linux and macOS, and Node 26. Tests ran on Windows 11 with Node 24.11.
- Search in a OneDrive folder whose files are online only. Reading such a file downloads it.
