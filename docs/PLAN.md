# PeekFile: build plan

> This is the plan from before the first line of code, kept as it was. PeekFile is called Tab2Local since 1 January 2027. Where the two differ, [DECISIONS.md](DECISIONS.md) is right.

A local file bridge for AI chats where nothing changes on disk until you approve it.

"PeekFile" is the chosen name. The npm name `peekfile` was unused on 31 December 2026. A web search found no product called PeekFile, but some file viewers have similar names (File Peek, filePeeker, PowerToys Peek). Trademarks, GitHub and web domains were not checked.

Contents:

1. Decision summary
2. Assumptions
3. Should this be built at all
4. What existing projects teach
5. Platform facts that shape the design
6. Architecture
7. Tools the AI can call
8. Changes, approval and undo
9. Sign-in (OAuth)
10. Security model
11. Tech stack
12. Repository layout and commands
13. Development phases
14. Tests that must exist
15. Using the Oracle free tier
16. Launch workflow
17. Trade-offs
18. Risks and when to stop
19. Not yet verified
20. Appendices: CLAUDE.md, first prompt, sources

---

## 1. Decision summary

**Product.** An AI chat can read the folders you share and propose edits. You see a diff. Approve, and the edit is applied. Reject, and nothing happens. Any applied change can be undone.

**One line:** a pull request for your local folder.

| Question | Decision |
|---|---|
| What makes it different | The review gate. Tunnels and file tools already exist in many projects |
| First client | Claude (web, mobile, desktop, Claude Code) |
| First release | Local only. No tunnel, no cloud. Proves the gate is useful |
| Remote access, first | Tailscale Funnel; the encrypted connection ends on your PC |
| Remote access, later | Your own relay on Oracle free tier that cannot read the traffic |
| Sign-in | OAuth built into the local program, unlocked by a pairing code |
| Language | TypeScript on Node.js |
| Left out on purpose | Shell commands, delete, outbound network tools, browser extension, hosted accounts |
| Money | Open source. No paid service in version 1 |

---

## 2. Assumptions

Change these if they are wrong; several decisions depend on them.

- Your computer is Windows x64.
- You have an Oracle Cloud Always Free account.
- The goal is a solid open-source project for your own use and your portfolio, not a company on day one.
- Claude is the first AI client that matters.
- You are willing to install Tailscale, and optionally to buy a domain later.

---

## 3. Should this be built at all

Read this before writing code.

**What you may already have.** On paid Claude plans, you can connect a folder in the Claude desktop app and work with it from web or phone while the computer is awake and the app is open [S6, S7]. Claude Code and ChatGPT Desktop can also use local tools. If your only wish is "reach my files from my phone", use the built-in feature and stop here.

**What PeekFile adds:**

| Need | Built-in Claude | Official filesystem server | PeekFile |
|---|---|---|---|
| Use files from web or phone | Yes, paid plans | Only with your own hosting and sign-in | Yes |
| Claude Free plan (one custom connector) | No folder access from phone | Same as above | Yes (test it) |
| Edits wait in a queue you review as one diff | Not that I found | No | Yes |
| One gate that works across MCP clients | No | No gate | Yes |
| Undo of applied changes kept by you | Not that I found | No | Yes |

**Honest limits.** PeekFile also needs your PC to be on. Each part of it exists somewhere already (section 4). Whether the combination is wanted by anyone else is a hypothesis. Version 0.1 exists to test that hypothesis cheaply.

**Good reasons to build it anyway:** you learn MCP, OAuth, secure file handling and deployment; you end with a reviewable security-focused project; free-plan users and people who do not trust direct writes get something useful.

---

## 4. What existing projects teach

25 repositories were downloaded and examined on 31 December 2026: key source files for the closest ones, mostly READMEs and licences for the rest. None were run or audited.

### 4.1 Closest and most useful

| Project | Licence | Take | Note or avoid |
|---|---|---|---|
| [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) (`src/filesystem`) | MIT moving to Apache-2.0 | `path-validation.ts`: rejects NTFS alternate data streams, Windows device names, trailing dot or space, null bytes; checks containment on a separator boundary. Exclusive create, per-file write serialisation, stateless HTTP mode bound to loopback | No staging, no sign-in. Its README documents a Windows race it cannot close. Check licence per file before copying |
| [mingzi206-gh/GemBridge](https://github.com/mingzi206-gh/GemBridge) | MIT | Python. OAuth 2.1 with registration and PKCE plus a 2-minute pairing code; read-only profile; snapshots and rollback; path jail; 32 secret patterns; local UI that refuses proxied requests | Default profile exposes 24 tools. Closest existing product; try it first |
| [u2n4/chatgpt-local-mcp](https://github.com/u2n4/chatgpt-local-mcp) | MIT | Model edits a work copy and outputs a diff; `expected_hash` precondition | Closest existing version of "review before write" |
| [jianmosier/chat2local](https://github.com/jianmosier/chat2local) | MIT | Hash check and backup before overwrite; no delete; size cap; grants per app and device; pairing approved locally | Alpha. Relay is a Cloudflare Worker |
| [mmc-cloud/Chat2Local](https://github.com/mmc-cloud/Chat2Local) | MIT | Agents dial out to a hub; versioned, strict message schema | Hub token protects only the device link; the public MCP endpoint needs its own sign-in |
| [wonderwhy-er/DesktopCommanderMCP](https://github.com/wonderwhy-er/DesktopCommanderMCP) | MIT | Its SECURITY.md is honest: guardrails are not a sandbox, a shell walks past folder limits | About 100k lines; remote mode depends on Supabase |
| [samliew/local-mcp](https://github.com/samliew/local-mcp) | MIT | Read-only mode, approval queue, kill switch, loopback dashboard | Very broad (browser, terminal, desktop, SSH). Do not copy the scope |

### 4.2 The rest

| Project | Licence | What it shows |
|---|---|---|
| [fwerkor/local-shell-mcp](https://github.com/fwerkor/local-shell-mcp) | MIT | Full workspace; its safety boundary is a container or VM. If you ever want a shell, go that way |
| [xyTom/coding-tools-mcp](https://github.com/xyTom/coding-tools-mcp) | Apache-2.0 | 18 tools with Linux OS sandboxing (Landlock) |
| [Gorachand22/ai-mcp-bridge](https://github.com/Gorachand22/ai-mcp-bridge) | PolyForm Strict | VS Code approvals and undo. **Copy no code from it** |
| [int04/ChatCmd](https://github.com/int04/ChatCmd) | MIT | Rust and React with approvals. A secret token in the URL is weak sign-in |
| [yuga-hashimoto/localant](https://github.com/yuga-hashimoto/localant) | MIT | 200+ tools, approval queue, audit log. Avoid tool sprawl |
| [TDUmii/umi-bridge](https://github.com/TDUmii/umi-bridge) | MIT | Windows dashboard; whole-machine access by default. Avoid that default |
| [xxyoudeadpunkxx/chatgpt-local-agent-mcp](https://github.com/xxyoudeadpunkxx/chatgpt-local-agent-mcp) | MIT | Broad control of a Windows PC from ChatGPT |
| [Harzva/chatgpt2localbridge](https://github.com/Harzva/chatgpt2localbridge) | MIT | TypeScript OAuth connector example |
| [doguozyigit/Chat2Local](https://github.com/doguozyigit/Chat2Local) | MIT | macOS preview using OpenAI's tunnel; one folder per chat; checkpoints |
| [umbrellayusan/Chat2Local](https://github.com/umbrellayusan/Chat2Local) | MIT | Small Python tool that works through the web page |
| [srbhptl39/MCP-SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant) | MIT | Browser extension covering many chat sites |
| [AstraxOf/web-mcp-bridge](https://github.com/AstraxOf/web-mcp-bridge) | Apache-2.0 | Extension plus local bridge; you approve each action |
| [three-water666/WebMCP](https://github.com/three-water666/WebMCP) | MIT | Its own README warns of rate limits or account bans |
| [wongjinggitt/mcp-bridge](https://github.com/wongjinggitt/mcp-bridge) | MIT | Local tools for web chats (documentation in Chinese) |
| [iiSwxft/DS-ide-to-web](https://github.com/iiSwxft/DS-ide-to-web) | Apache-2.0 | Drives a logged-in DeepSeek tab; private routes can change at any time |
| [smonux/chgpt-mcp-bridge](https://github.com/smonux/chgpt-mcp-bridge) | None | A quick OAuth proxy. No licence means no copying |
| [samrawal/chatgpt-localfiles](https://github.com/samrawal/chatgpt-localfiles) | MIT | 2023 ChatGPT plugin, obsolete |
| [openai/tunnel-client](https://github.com/openai/tunnel-client) | Apache-2.0 | Outbound-only tunnel design |

### 4.3 Lessons

Keep:

- The program on the PC dials out or listens on loopback only.
- Hash precondition and backup before every write.
- A review page that the public internet cannot reach.
- Read-only as a real mode.

Avoid:

- Browser extensions that read and click the chat page. They break when the page changes and risk the account. OpenAI's terms also forbid extracting output by program [S10].
- Dozens of tools. More tools mean more attack surface and more wrong calls.
- A shell next to a folder limit. The shell ignores the limit.
- Secret URLs as the only protection.

---

## 5. Platform facts that shape the design

Checked around 31 December 2026. These change often, so re-check before each release. Source numbers refer to Appendix C.

### Claude

- Custom remote MCP connectors work on all plans; Free is limited to one. [S1]
- Transport: Streamable HTTP. The old SSE transport is deprecated. [S2]
- The server must be public HTTPS on the default port. Calls come from Anthropic's range `160.79.104.0/21`. [S2, S3]
- Tool results: about 150,000 characters at most. Each call times out at 240 seconds. [S2]
- Sign-in: OAuth, none, or fixed request headers. Fixed headers are beta for limited organisations, so plan on OAuth. [S3]
- OAuth needs: a 401 with `WWW-Authenticate: Bearer resource_metadata=...`; `resource` equal to the server URL; PKCE S256; redirect `https://claude.ai/api/mcp/auth_callback`; discovery and token answers within 10 seconds, refresh within 30; rotating refresh tokens. [S3]
- Claude follows the 2025-03-26, 2025-06-18 and 2025-11-25 authorization specs. [S2]
- Elicitation (the server asks you something during a tool call, by form or link) works in Claude chat on web, desktop and mobile when the server speaks MCP 2026-07-28 and the call declares support. Plan for about 90 seconds to answer. Form messages show as one paragraph, 4,000 characters at most. [S4]
- The directory no longer lists desktop extensions. Local servers are distributed inside plugin bundles. Submitting needs a paid plan. [S5]

### Other chat apps

| App | Status | Design consequence |
|---|---|---|
| ChatGPT | Help centre says full custom MCP is for Business and Enterprise/Edu on web. Developer docs also list Plus and Pro. **The sources conflict** [S8, S9] | Stay standards-compliant; test on your own plan before promising support. Tools without `readOnlyHint` ask for confirmation |
| Gemini | Custom MCP apps need US and English [S11] | Not usable from India; not a target |
| Mistral Le Chat | Documents custom MCP connectors [S12] | Possible second client; untested |
| DeepSeek web | No official MCP connector found in search. Existing routes are browser extensions | Not supported. Do not promise it |

### MCP

- The 2026-07-28 spec is stateless: no initialize handshake, no session ID. [S13]
- TypeScript SDK v2 `createMcpHandler` serves new and 2025-era clients from one endpoint. Both are needed for Claude.
- SDK v2 is new. Claude Code must read the type definitions in `node_modules` before using them, not rely on memory.

---

## 6. Architecture

### 6.1 Version 0.1: local only

```
Claude Code / Claude Desktop
          |  stdio
          v
   MCP server process  ---- reads ----> shared folders
          |
          |  writes a proposal only
          v
   change store (data folder, outside all shared folders)
          ^
          |  reads, approves, applies
   review process  <---- your browser at http://127.0.0.1:8766
          |
          +---- writes ----> shared folders
```

The key rule: **the code that talks to the AI cannot reach the code that writes into your folders.** Only the review process applies changes. This stops logic bugs, not an attacker who can run code as your user.

### 6.2 Version 0.2: remote through Tailscale

```
Phone or web -> Claude -> Anthropic cloud
                              |  HTTPS (port 443)
                              v
              https://<pc>.<tailnet>.ts.net/mcp   (Funnel; encryption ends on your PC)
                              |
+------------------------- Your PC --------------------------+
|  Public listener   127.0.0.1:8765   -> Funnel (public)     |
|     /mcp  /authorize  /token  /register  /.well-known/*    |
|  Review listener   127.0.0.1:8766   -> never public        |
|     optional: Tailscale Serve on 8443 (your devices only)  |
|  Core: path guard, folder reads, change store, journal     |
+------------------------------------------------------------+
```

Funnel delivers requests from `127.0.0.1`, so "came from localhost" proves nothing. That is why public and review traffic use **different ports**, and only one of them is ever funnelled.

### 6.3 Version 0.3: your own relay

```
Claude -> files.yourdomain.com (Oracle VM, frps, routes by name, cannot decrypt)
                  ^
                  | connection opened from your PC
          frpc on PC -> TLS ends here with your certificate -> 127.0.0.1:8765
```

### 6.4 Modules

| Module | Job | May import |
|---|---|---|
| `core/pathguard` | Turn `alias/relative/path` into a safe real path | nothing else in the app |
| `core/read` | List, search, read, hash | pathguard, secrets |
| `core/changes` | Create, load, expire proposals; build diffs | pathguard, read |
| `core/apply` | Apply and undo | changes, journal |
| `mcp` | Tool definitions | read, changes. **Never `apply`** |
| `auth` | OAuth server, pairing, token storage | none of core |
| `http/public` | Public routes | mcp, auth. **Never `apply`** |
| `http/review` | Review pages | changes, apply |
| `cli` | Commands | everything |

A test walks the import graph and fails if `mcp` or `http/public` can reach `core/apply`.

---

## 7. Tools the AI can call

Seven tools. Paths are always `alias/relative/path`, for example `notes/todo.md`. Real disk paths are never sent to the AI.

| Tool | `readOnlyHint` | Input | Returns |
|---|---|---|---|
| `list_folders` | true | none | alias, mode (read or propose) |
| `list_directory` | true | path, cursor | name, type, size, modified |
| `search_files` | true | folder, query, by name or content, cursor | matches with line numbers |
| `read_file` | true | path, start_line, max_lines | text, total lines, SHA-256 of the whole file |
| `propose_changes` | false | title, list of files | change id, status `pending`, lines added and removed |
| `get_change` | true | change id | status and a plain explanation |
| `discard_change` | false | change id | status |

`propose_changes`, one entry per file:

- Edit: `{path, base_sha256, edits: [{old_text, new_text}]}`. Each `old_text` must match exactly once.
- Rewrite: `{path, base_sha256, content}`.
- New file: `{path, base_sha256: null, content}`. Fails if the file exists.

Rules:

- Set `destructiveHint: false` and `openWorldHint: false` on all tools.
- The proposal result must say in words: "Not applied. Waiting for the user's approval."
- Cap each result at 100,000 characters and page the rest.
- Search: at most 200 matches and 10 seconds; skip binaries, files over 2 MB, `.git`, `node_modules`.
- Proposals: at most 10 files each, 1 MB per file, 20 pending.
- Text only, UTF-8. Keep the file's BOM and line endings (match in LF, write back as CRLF if the file was CRLF; if endings are mixed, require an exact match).
- Error messages say what to do next, for example "The file changed since you read it. Read it again."

---

## 8. Changes, approval and undo

### 8.1 States

```
pending -> applied -> undone
        -> rejected
        -> conflicted   (file changed on disk after it was read)
        -> discarded    (the AI withdrew it)
        -> expired      (24 hours, configurable)
        -> failed       (apply error; originals restored)
```

Each change stores: random id, title, and per file the path, base hash, new hash, new content and diff. A **change hash** covers all paths and hashes. Approval sends the change id and change hash, so what you saw is exactly what is applied.

### 8.2 Apply

1. Take a lock so only one apply runs.
2. For every file, run the path guard again and compare the current hash with the base hash. Any mismatch: mark `conflicted` and write nothing.
3. Save originals to the journal and flush to disk.
4. For each file: write a temporary file in the same folder, flush, rename over the target. Retry briefly on Windows "file in use" errors.
5. On any failure, restore files already replaced.
6. On startup, restore any change left half applied by a crash.

This is "all or rolled back", not a true atomic transaction. Say so in the docs.

**Undo** restores the originals only if each file still has the applied hash, so it never overwrites later work. Files that PeekFile created are removed on undo.

### 8.3 Three ways to approve

| Way | How it works | Safety | Comfort | When |
|---|---|---|---|---|
| A. Review page on the PC | Open `127.0.0.1:8766` | Strongest: a stolen chat token cannot approve | You must be at the PC | 0.1 |
| B. Same page from your phone | Tailscale Serve, visible only to your own devices; the chat shows a link | Strong: the attacker also needs your tailnet and review PIN | Phone needs the Tailscale app | 0.2 |
| C. A yes/no form inside the chat | Elicitation form | Weaker: whoever holds the token can answer it, and a long diff cannot be shown properly | Best | Later, off by default, only for folders you mark low-risk |

### 8.4 Flow for way B

1. `propose_changes` stores the change.
2. If phone review is set up and this call declares link support, return an input request with the review link. Otherwise return the normal "pending" result.
3. You open the link, read the diff, approve. The review process applies it.
4. You tap continue; Claude calls the tool again. The signed `requestState` (use the SDK's codec) carries the change id, so **no second proposal is created**.
5. If still pending, return a tool error saying it is not approved yet. Do not return the same link again.

The change stays pending even if the 90-second chat window closes. Approval never depends on the call staying open.

### 8.5 The dashboard (review page)

| Screen | Shows | Actions |
|---|---|---|
| Waiting | Suggested changes: title, file names, old lines in red, new lines in green | Approve, reject |
| History | Applied, rejected and undone changes, with time and diff, kept 30 days | Undo (applied changes only) |
| Settings | Shared folders and their mode; connected apps | Revoke all; new pairing code (PC only) |

- Only changes suggested through PeekFile appear here. Edits made directly by you or another tool do not. Use Git for full project history.
- Adding a shared folder stays a command on the PC, so reaching the dashboard never widens access.

---

## 9. Sign-in (OAuth)

The local program is both the MCP server and its own authorization server, using `oidc-provider`. No account service, no cloud database.

```
1. Claude calls /mcp without a token
2. Server answers 401 and points to its resource metadata
3. Claude reads metadata, registers itself (dynamic client registration)
4. Your browser opens /authorize
5. The page asks for a pairing code
6. You run `peekfile pair` (or press the button on the review page) and type the code
7. Claude exchanges the result for an access token and a refresh token
```

Settings:

- Publish metadata at both `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server`, and resource metadata at `/.well-known/oauth-protected-resource/mcp` and the root form.
- Redirect allow-list: the Claude callback, plus loopback addresses for Claude Code and MCP Inspector. Reject everything else.
- PKCE S256 required. Token audience is the exact MCP URL.
- Access token 1 hour. Refresh token rotates; reuse of an old one revokes the whole grant; 30 days idle expiry.
- Pairing code: 8 characters, valid 2 minutes, single use, dies after 5 wrong tries.
- Cap registered clients (for example 20) and delete unused ones after an hour.
- Scopes `files:read` and `files:propose`, so read-only is enforced by the token too.
- Persist clients, grants and signing keys in the data folder. Without this, every restart disconnects Claude.
- `peekfile revoke --all` is the kill switch.

Advertising client ID metadata documents can replace registration later. Claude uses it only if your metadata says so with auth method `none`.

---

## 10. Security model

### 10.1 What can go wrong

| Threat | Defence |
|---|---|
| Stranger finds the public URL | OAuth, pairing code, rate limits, strict redirect list |
| Stolen access token | Short life, rotation, revoke command. It can read shared folders and propose, but not apply (ways A and B) |
| A file contains instructions to the AI (prompt injection) | No shell, delete or network tools; writes wait for you |
| AI proposes harmful code | Review page flags files that can run: `.bat .cmd .ps1 .vbs .js .py .sh`, `package.json`, `.vscode/`, CI workflows |
| Path escape | Path guard, section 10.2 |
| Secrets read out | Deny list, section 10.3 |
| Malicious text attacks the review page | Escape everything; no JavaScript; `Content-Security-Policy: default-src 'none'; style-src 'self'`; form-action limited to self |
| Hidden or right-to-left characters disguise a diff | Show them as visible markers |
| Another website attacks the loopback page | Check `Host` and `Origin`, anti-forgery token, one-time login link |
| Relay is compromised | It only passes encrypted bytes; see 15.5 for the certificate problem |
| Audit | Log time, tool, path, result. Never log file content or tokens |

For phone review, also require a PIN and accept only your Tailscale login. In PC-only mode, refuse any request carrying proxy headers.

### 10.2 Path guard (write its tests first)

1. Accept only `alias/relative/path`. Reject absolute paths, drive letters, network paths, `\\?\` forms and `..`.
2. Reject `:` (NTFS alternate data streams), reserved device names (`CON`, `NUL`, `COM1` and so on), names ending in a dot or space, null and control characters.
3. Resolve the real path. For a new file, resolve the nearest existing parent.
4. Require the result to be inside the shared folder, compared on a separator boundary and without case sensitivity.
5. Apply the deny list to the **resolved** path, not the requested text. Windows short names such as `ENV~1` otherwise slip past.
6. Refuse links and junctions that lead outside, and files with more than one hard link.
7. Refuse to share a drive root, your whole user folder, AppData, Windows, Program Files, or anything containing PeekFile's data folder.

One gap remains: on Windows, another local program with write access inside a shared folder could swap a directory between check and use. Node cannot fully close this. Document it: do not share folders that untrusted programs write to.

### 10.3 Secrets

Refuse by name: `.env`, `.env.*` (allow `.env.example`), `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `id_ed25519*`, `*.kdbx`, `.ssh/`, `.aws/`, `.azure/`, `.gnupg/`, `.git/`, `.npmrc`, `.netrc`, `credentials*`, `secrets*`.

Also refuse a file whose content has a private key header or a well-known token prefix. Refusing is safer than redacting: a redacted file could be written back with the placeholder in place of the real value.

### 10.4 What it does not protect

Put this in the README:

- Everything the AI reads goes to the AI provider.
- Another connector or web tool in the same chat could send that content elsewhere. Share narrow folders.
- A careless approval applies the change.
- Malware already running on your PC is outside the scope.

---

## 11. Tech stack

| Part | Choice | Why | Cost of this choice |
|---|---|---|---|
| Language | TypeScript | Official SDK and filesystem server to learn from | Users need Node, or you must package it |
| Runtime | Node 26 LTS; test on 24 too | 26 became long-term support in October 2026 [S20, S21] | Confirm `oidc-provider` starts without warnings |
| MCP | `@modelcontextprotocol/server` 2.6, `/node` 2.1 | Serves old and new protocol from one handler | New major version; pin it |
| Sign-in | `oidc-provider` 9 | Mature OAuth code instead of your own | Heavy and needs careful configuration |
| Input checks | `zod` 4 | Schemas for tools and config | |
| Diffs | `diff` 10 | Standard unified diffs | |
| HTTP | `node:http` | Fewer dependencies | A little routing code |
| Storage | JSON files, atomic writes | No native modules on Windows | Not for high volume, which this is not |
| Review UI | Server-rendered HTML, no script | Small attack surface | Plain look |
| Search | Own directory walk with limits | No bundled binary | Slower than ripgrep on large trees |
| Tests | `vitest` 5, MCP Inspector | | |
| CI | GitHub Actions, Windows and Linux | Windows path bugs only show on Windows | |

TypeScript 7 is current. Use it only if your lint and test tools support it; otherwise pin 6.

---

## 12. Repository layout and commands

```
peekfile/
  CLAUDE.md
  PLAN.md
  src/
    core/     pathguard.ts read.ts search.ts secrets.ts changes.ts apply.ts journal.ts audit.ts
    mcp/      server.ts tools/
    auth/     provider.ts storage.ts pairing.ts
    http/     public.ts review.ts views.ts
    cli.ts
  deploy/     frps.toml frpc.example.toml frps.service
  test/       unit/ security/ e2e/
  docs/       THREAT_MODEL.md SETUP-tailscale.md SETUP-oracle.md DECISIONS.md
```

```
peekfile init                        create config and keys
peekfile share <path> --as notes     add a folder (read only unless --propose)
peekfile stdio                       MCP over stdio for desktop clients
peekfile review                      open the review page
peekfile start                       public and review servers, as two processes
peekfile pair                        print a pairing code
peekfile undo <change-id>
peekfile revoke --all
peekfile doctor                      check ports, tunnel, certificate, metadata
```

Data folder: `%LOCALAPPDATA%\PeekFile` (config, keys, tokens, changes, journal, audit log).

---

## 13. Development phases

Sizes are relative: S, M, L. Do not start a phase until the previous exit tests pass.

### Phase 0: prove the need and the path (S)

No file access in this phase.

1. (You) Connect a throwaway folder in Claude Desktop and use it from your phone. Write down what is missing.
2. (You) Optionally try GemBridge on a throwaway folder, in a spare virtual machine.
3. (Claude Code) A tiny server with one `ping` tool. Expose with Tailscale Funnel, add it to Claude as a connector without sign-in, call it from the phone. Turn Funnel off afterwards.
4. (Claude Code) Add a tool that sends a link elicitation. Record whether web and phone show it, and what capabilities each call declares.
5. Funnel port 443 and Serve port 8443 at once. With Tailscale switched off on the phone, on mobile data, port 8443 must be unreachable.

**Exit:** `docs/DECISIONS.md` says go or stop, with the reason.

### Phase 1: core and read-only server (M)

Path guard with tests first, then list, search, read, secret rules, audit log, stdio transport.

**Exit:** security tests pass on Windows; Claude Code and MCP Inspector can browse a shared folder; `..`, `.env`, `ENV~1`, a junction and a device name are all refused.

### Phase 2: proposals, review page, undo (L). Release 0.1

`propose_changes`, `get_change`, `discard_change`, review listener, the Waiting and History screens (8.5), apply, journal, undo.

**Exit:** propose, review, apply, undo works end to end; a file edited after reading gives `conflicted`; the History screen lists past changes and Undo works from it; a crash during apply is repaired on restart; hostile HTML in a file shows as text; the import-graph test passes.

### Phase 3: sign-in and remote access (L)

Public listener, stateless HTTP, `oidc-provider`, pairing, Funnel.

**Exit:** no token gives 401 with correct metadata; connect from claude.ai and use from the phone; restart keeps the connection; revoke cuts access; review routes return 404 on the public listener; a reused refresh token revokes the grant.

### Phase 4: approve from the phone (M). Release 0.2

Tailscale Serve, review PIN, link elicitation with fallback.

**Exit:** approve a change from the phone; no duplicate proposal on retry; a client without elicitation still works.

### Phase 5: your own relay on Oracle (M). Release 0.3

Section 15.

**Exit:** same tests as phase 3 through your domain; a packet capture on the VM shows no readable requests; certificate renewal works without downtime.

### Phase 6: packaging and launch (M). Release 1.0

Installer or one-command install, plugin bundle, docs, threat model, outside review.

**Exit:** someone who is not you installs it on a clean Windows machine using only the README.

---

## 14. Tests that must exist

Path and file:

- `..`, absolute, drive, network and `\\?\` paths
- alternate data streams, device names, trailing dot and space, null byte
- case tricks and 8.3 short names against the deny list
- symlink, junction and hard link escapes
- new file under a linked parent
- CRLF, BOM, mixed endings, binary, very large file
- `old_text` found zero times or twice
- hash mismatch, file locked, disk full, crash between renames
- undo refused after a later edit

Sign-in and web:

- missing, expired, wrong-audience and revoked tokens
- unknown redirect address, missing PKCE, reused code
- pairing code expiry and attempt limit
- forged or replayed `requestState`
- review routes absent from the public port
- anti-forgery, `Host` and `Origin` checks

Behaviour:

- a prompt-injection file asking to read `.env` and rewrite a script: the read fails, the rewrite stays pending and is flagged

---

## 15. Using the Oracle free tier

Use it for one thing: a relay that forwards encrypted traffic. Do not put your files, tokens or private keys on it.

### 15.1 What you get

- Ampere A1: now 2 OCPU and 12 GB in total (cut from 4 and 24 in June 2026).
- Two small `VM.Standard.E2.1.Micro` machines (1/8 OCPU, 1 GB each).
- 10 TB outbound traffic a month, home region only. [S14, S15]

One Micro machine is enough for the relay. Keep the Ampere allowance for other work.

### 15.2 Setup

1. Create an E2.1.Micro with a current Ubuntu LTS image. Sign in with SSH keys only.
2. Give it a reserved public IP so the address survives a rebuild.
3. In the Oracle network's security list, allow inbound TCP 22 (your IP only), 443 and 7000.
4. Oracle's Ubuntu images also block ports inside the machine:
   ```bash
   sudo iptables -I INPUT -p tcp --dport 443 -j ACCEPT
   sudo iptables -I INPUT -p tcp --dport 7000 -j ACCEPT
   sudo netfilter-persistent save
   ```
5. Install frp [S19] from its release page, verify the checksum, and create a user for it: `sudo useradd -r -s /usr/sbin/nologin frp`. That user must be able to read the relay's key file.
6. Point `files.yourdomain.com` at the reserved IP.

`/etc/frp/frps.toml`:

```toml
bindPort = 7000
vhostHTTPSPort = 443

auth.method = "token"
auth.token = "REPLACE_WITH_A_LONG_RANDOM_VALUE"

# TLS between your PC and the relay
transport.tls.force = true
transport.tls.certFile = "/etc/frp/frps.crt"
transport.tls.keyFile = "/etc/frp/frps.key"
```

Service file:

```ini
[Unit]
Description=frp relay
After=network-online.target
Wants=network-online.target

[Service]
User=frp
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
Restart=always

[Install]
WantedBy=multi-user.target
```

### 15.3 On your PC

`frpc.toml`:

```toml
serverAddr = "relay.yourdomain.com"
serverPort = 7000

auth.method = "token"
auth.token = "REPLACE_WITH_THE_SAME_VALUE"

# local admin port, needed for `frpc reload`
webServer.addr = "127.0.0.1"
webServer.port = 7400

# without this, frpc does not check who the server is
transport.tls.trustedCaFile = "C:/peekfile/frp-ca.crt"

[[proxies]]
name = "peekfile"
type = "https"
customDomains = ["files.yourdomain.com"]

[proxies.plugin]
type = "https2http"
localAddr = "127.0.0.1:8765"
crtPath = "C:/peekfile/fullchain.pem"
keyPath = "C:/peekfile/key.pem"
```

`relay.yourdomain.com` points at the same IP. Create the relay's certificate for that name with your own small CA.

### 15.4 Certificate

- Get a Let's Encrypt certificate on the PC with the DNS-01 method, using any ACME client that has a plugin for your DNS host (for example `lego`). No port 80 is needed.
- Automate renewal and warn if it fails. frp re-reads renewed certificate files on `frpc reload`.

### 15.5 The weak point and its fix

Your domain points at the Oracle machine. Someone who takes over that machine can answer certificate checks on ports 80 or 443, obtain a valid certificate and read traffic. So "the relay cannot read it" holds only while the relay is not actively hostile.

Fix it with a CAA record that allows only your ACME account and only DNS-01. Let's Encrypt enforces this [S17, S18]:

```
files.yourdomain.com. CAA 0 issue "letsencrypt.org; validationmethods=dns-01; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/YOUR_ID"
```

This needs a DNS host that supports CAA records. DuckDNS is fine for testing but probably cannot do this. Also watch certificate transparency logs for your name. Anyone who controls your DNS account can still defeat all of this, so protect it with two-factor sign-in.

### 15.6 Staying free

Oracle may reclaim Always Free machines that stay idle for 7 days (CPU, network and, on Ampere, memory use all under 20%). A personal relay will look idle. Options:

- Keep a setup script so a reclaimed machine is rebuilt quickly, and keep the reserved IP.
- Upgrade to Pay As You Go with a budget alert. Community reports say this avoids reclamation; the Oracle page checked for this plan does not say so.

Do not run fake load.

### 15.7 Optional extra filter

If the PC can see the real client address, allow `/mcp` and `/token` only from Anthropic's range, and keep `/authorize` open for your own browser. Before trusting a forwarded address header, test that a client cannot set it itself.

---

## 16. Launch workflow

### 16.1 Releases

| Version | Content | Audience |
|---|---|---|
| 0.1 | Local review gate (phases 1 and 2) | You, then a few developers |
| 0.2 | Remote and phone approval | Small alpha group |
| 0.3 | Own relay | Self-hosters |
| 1.0 | Packaging, docs, outside review | Public announcement |

### 16.2 Before the first public release

- Public GitHub repository, Apache-2.0. Keep notices for any code you reuse.
- README: what it does, a short demo recording, install steps, "what this does not protect".
- `SECURITY.md` with private vulnerability reporting switched on.
- Publish to npm from CI with provenance, not from your laptop.
- Pin dependencies; turn on automated update alerts.
- Check the name again.

### 16.3 Finding users

1. Ask 5 to 10 people to install it. Watch where they get stuck.
2. Track: installs that work without help; changes approved; changes rejected (each rejection shows the gate doing its job). Ask testers for these numbers. Do not add hidden telemetry.
3. Then post: Show HN, Reddit MCP and Claude communities, Product Hunt if you like.
4. Submit a plugin bundle with the local server to Claude's directory. A single remote connector listing is unlikely to fit, because every user has a different URL.

### 16.4 Money, later

The only natural paid product is a hosted relay. It brings abuse handling, legal duties and uptime promises. Note that Tailscale's free plan is for non-commercial use. Decide only after people use the free tool.

---

## 17. Trade-offs

### Build, reuse or use built-in

| Option | Good | Bad |
|---|---|---|
| Built-in Claude folder access | No work, supported | Paid plans; no review queue |
| Contribute to GemBridge | Faster, existing users | Its design and Python stack are not yours |
| Build PeekFile | Your design, strong learning | Most work; crowded field |

### Connector or browser extension

| Option | Good | Bad |
|---|---|---|
| MCP connector (chosen) | Supported by the vendors, stable, works on phone | Only where the app allows custom MCP |
| Browser extension | Works with almost any chat, including DeepSeek | Breaks often, no phone, account risk |

### Remote access

| Option | Who can read traffic | Good | Bad |
|---|---|---|---|
| Tailscale Funnel [S16] | Only your PC | Easiest, free for personal use | Beta; `ts.net` name only; bandwidth limits not published |
| Cloudflare Tunnel | Cloudflare too | Robust, own domain | Cloudflare sees content |
| Oracle blind relay | Only your PC, with the CAA caveat | Your domain, free tier use | You maintain a server |
| Oracle smart hub (agent connects to it) | The hub | Several devices, central sign-in | Much more code; your server holds everyone's traffic |
| OpenAI Secure MCP Tunnel | OpenAI | Made for ChatGPT | ChatGPT only |

### Design choices

| Choice | Gain | Price |
|---|---|---|
| Staged writes | You see every change | Extra step; approval fatigue |
| Separate review process | A logic bug in the AI-facing code cannot write files | Two processes to run |
| Built-in OAuth | Nothing to host | You own sign-in security |
| Stateless server | Simple, survives restarts | No server-initiated messages outside a call |
| No shell | Folder limits mean something | Cannot run tests or builds |
| No delete | No destructive surprise | Delete by hand |
| Refuse secret files | Cannot leak or corrupt them | Some harmless files blocked |
| TypeScript | SDK and examples | Packaging for Windows is harder than a single Go or Rust binary |
| Unsigned installer | Free | Windows warns users; signing costs money |

---

## 18. Risks and when to stop

| Risk | Sign | Response |
|---|---|---|
| Vendors add review-before-write | Release notes | Keep the cross-client gate or retire the project |
| Approval fatigue | Testers approve without reading | Group related edits; show the risky parts first |
| SDK or spec churn | Upgrade breaks tests | Pin versions; end-to-end test against Claude before release |
| A security bug | Report or test failure | Read-only fallback, revoke command, quick advisory |
| Funnel limits or changes | Slow or blocked | Move to the Oracle relay |
| Oracle reclaims the machine | Relay down | Rebuild script |
| ChatGPT plan limits | Users cannot connect | Say clearly which plans work |

**Stop if:** phase 0 shows the built-in feature covers your need and you do not care about learning it; or, after 0.1, nobody but you wants the review gate, in which case keep it as a personal local tool and skip phases 5 and 6.

---

## 19. Not yet verified

Claude Code should test or re-check these and record the result in `docs/DECISIONS.md`.

- Funnel on 443 and Serve on 8443 together on one machine.
- Whether a link elicitation with port 8443 is accepted and shown on your phone.
- Which of your plans can use custom MCP in ChatGPT.
- How `frp` sets forwarded address headers.
- Whether `oidc-provider` serves the `oauth-authorization-server` path without an alias.
- DNS-01 with your DNS host, and CAA support there.
- Whether Pay As You Go prevents Oracle reclamation.
- Which Claude apps run a local server that ships inside a plugin.

---

## Appendix A: CLAUDE.md for the new repository

```markdown
# PeekFile

Local MCP file bridge. The AI reads and proposes; only the user applies. See PLAN.md.

## Rules that never bend
- src/mcp and src/http/public must not import src/core/apply. A test enforces this.
- Every file access goes through core/pathguard.
- No tool that runs commands, deletes files or makes network requests.
- Review routes are never served by the public listener.
- Escape all file content in HTML. No JavaScript in review pages.
- Never log file content, tokens, keys or pairing codes.
- Never commit secrets. Copy no code from PolyForm or unlicensed repositories.

## How to work
- One phase at a time. Stop at the exit tests and report.
- Security tests first for pathguard, sign-in and apply.
- SDK v2 and oidc-provider: read the types in node_modules before writing calls.
- Ask before adding a dependency.
- Run tests on Windows.
- Record decisions and failed spikes in docs/DECISIONS.md.
```

## Appendix B: first prompt for Claude Code

Put this file in an empty folder as `PLAN.md`, open Claude Code there and paste:

```
Read PLAN.md completely. Then:
1. Tell me anything in it that is wrong, unclear or out of date before writing code.
2. Create CLAUDE.md from Appendix A and docs/DECISIONS.md.
3. Do Phase 0 only. Walk me through the steps I must do myself.
Do not expose any real folder of mine. Use a throwaway folder.
Stop after Phase 0 and wait for my go-ahead.
```

## Appendix C: sources

- S1 https://support.claude.com/en/articles/11175166
- S2 https://claude.com/docs/connectors/building.md
- S3 https://claude.com/docs/connectors/building/authentication.md
- S4 https://claude.com/docs/connectors/building/elicitation.md
- S5 https://claude.com/docs/directory/publish.md
- S6 https://support.claude.com/en/articles/13947068
- S7 https://claude.com/docs/cowork/scheduled-tasks
- S8 https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
- S9 https://developers.openai.com/api/docs/guides/developer-mode
- S10 https://openai.com/policies/row-terms-of-use
- S11 https://support.google.com/gemini/answer/17209137
- S12 https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors
- S13 https://blog.modelcontextprotocol.io/posts/2026-07-28/
- S14 https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm
- S15 https://www.infoq.com/news/2026/07/oracle-cloud-free-tier-limits/
- S16 https://tailscale.com/kb/1223/funnel
- S17 https://www.rfc-editor.org/rfc/rfc8657
- S18 https://community.letsencrypt.org/t/enabling-acme-caa-account-and-method-binding/189588/3
- S19 https://github.com/fatedier/frp
- S20 https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule
- S21 https://www.devx.com/coding/nodejs-26-lts-new-features-release-date/
