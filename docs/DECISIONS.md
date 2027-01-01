# Decisions

Newest first within each section. PLAN.md is the original plan. Where this file differs, this file is right.

## Status

- Phases 0 to 2 are done: local use.
- Phase 3, sign-in for chat websites, is done. On 31 December 2026 the user connected claude.ai over the internet with a pairing code. Claude read `test.md` and proposed one line, the user approved it, and the file got exactly that line. The other chat websites are not tried yet. Checked through Tailscale Funnel from its public address: only sign-in and `/mcp` answer, `/mcp` asks for a token, a stranger's website cannot register, false `X-Forwarded-For` values do not get around the rate limit, and port 8443 refuses.
- Phase 4, review from the phone, is built and tested on this computer and through Tailscale Serve. **The user skipped its exit test**, approving a change on a real phone, and with it the phone tests of Phase 0. It is off unless someone runs `peekfile phone`.
- Phase 5, your own relay, is a script and a guide (`deploy/relay.sh`, `docs/RELAY.md`). It has not run on a real server.
- Phase 6: packaging, `doctor`, the threat model and the workflows are done. Nothing is published. Exit test still to do: someone else installs it from the README alone.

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
- **A tunnel was not started by PeekFile at first.** The user ran `tailscale funnel` once. Opening a computer to the internet should be a step the user takes knowingly. Since 1 January 2027 `peekfile start` does it after a question, see below.

### What the second review changed

An independent review of the sign-in found 7 defects, none of which gave a stranger access. Six are fixed:

- A request that was held open while the user pressed Disconnect is refused when it goes on. The token is checked again right before the tools run.
- Disconnect also ends a connection that is still being made.
- The database uses a write-ahead log, so a flood of registrations no longer slows down connected apps. They also have their own limit, apart from strangers.
- A registration lives for 30 days after the last possible use of its connection, so a renewal in the last month of the year works.
- The server no longer offers `listChanged`, because every app that listened for it held a request open.
- A sign-in that ran out says so, and says what to do.

### Known limits

- If the answer to a renewal is lost for more than 60 seconds, the app has to connect again.
- `client_secret` of a chat website is stored in clear, because the library compares it. It is useless without a code or a token.
- Many computers together can still push out a sign-in that is under way, or slow the server down. They get nothing, and connected apps stay connected.
- An app that has lost its connection and whose registration is gone shows "Remove PeekFile from the chat app and add it again".

## Phase 4: review from the phone (31 December 2026)

- **`peekfile phone` turns it on; it is off by default.** Turning it on shows a PIN of six digits. The computer keeps only a keyed hash of it.
- **Two locks.** Tailscale Serve lets in only devices of the tailnet, and the page asks for the PIN. The first account that types the right PIN is the only one that gets in after that. Five wrong PINs cost 15 minutes.
- **What Serve does to headers was checked on this PC.** It overwrites a false `Tailscale-User-Login`, and drops `Tailscale-Funnel-Request` from visitors. Funnel sends no account name, so a review page that is put on Funnel by mistake refuses everyone.
- **The cookie is `SameSite=Lax`, not `Strict`.** With `Strict`, a link opened from the chat would arrive without the cookie and ask for the PIN each time. Approving stays safe: it needs POST, the right `Origin` and a form token.
- **No pairing codes from the phone.** A stolen phone could otherwise connect a new app.
- **The link in the chat appears only while phone review is on.** Otherwise it would lead nowhere on the phone. Apps that cannot show link requests get the address as text.
- **After the link, the AI gets "waiting for approval" as a normal answer.** An error would make it propose the same change again.

## Phase 5: your own relay (31 December 2026)

- **frp with `https2http` on the computer.** The relay passes on encrypted traffic, and the certificate's key stays here. The source of frp 0.73.0 shows that its last `X-Forwarded-For` value is the visitor's real address, which the rate limit uses. Not tried against a running relay.
- **One script instead of several files**, because the server may be taken back and has to be rebuilt quickly. Running it again keeps the token and the certificate.
- **The relay has its own small authority**, and its key is thrown away. Without a CA file, frpc would accept any server.
- The script was run with stand-ins for the server's commands (`systemctl`, `iptables`, `useradd`), with real `openssl`. The certificate it makes is valid for the relay's name.

## Phase 6: packaging (31 December 2026)

- **Installed with npm.** An own installer would need code signing, or Windows warns about it.
- **`doctor` asks a public DNS server for the address**, because on a Tailscale device the name leads to the private one. It also warns if the review page answers on the internet.
- **Releases use npm's trusted publishing**, so there is no npm token that could be stolen.
- **The logo is "Nested eye"**: an eye with a file at its centre, in black and white (`docs/logo/`). Pages draw it inline. The browser tab has a version with one ring, because two blur at 16 pixels. For that icon the pages now allow `img-src data:`, which covers only images inside the page itself. Not checked against other companies' logos.
- **Automatic approval is a setting of one folder** (1 January 2027, asked for by the user). The plan had no way around the user. It is off by default, and only the review page can turn it on, not the AI, the terminal or the phone. The review process applies such changes itself (`src/core/auto.ts`), so the process that talks to the AI still has no code that writes. `propose_changes` waits up to 3 seconds for it, so the chat can say at once what happened.
  - It covers changes proposed after it was turned on. What waited before was meant to be read, so turning it on puts a note on it. Comparing times failed when the clock had been ahead.
  - One change at a time, and the setting is checked again right before writing. The first version worked through the whole line at once, so the page froze and turning it off came too late.
  - Source files such as `.ts` pass, or it would be useless for a code project. Files that other tools act on by themselves do not pass, and neither do hidden characters or keys. Every name that starts with a dot counts as such a file, except a few that cannot run anything, because a list of tools is out of date the day it is written. The place on disk is checked, so a shared folder that is itself `.claude` always waits, and so does a project below such a folder.
  - Each change is tried once. If that fails, it waits for the user with the reason.
  - There is no limit on how many changes a chat may make this way. Add one if a chat ever runs wild.
- **Amber marks only what a person has to read**, which is the same list. Before, it marked every source file, so in a code project it was on everything. Source files still say "can run code" and come before other files.
- **The look of the review pages follows the website**: black and white, rows between lines instead of boxes, one heavier list for what waits. Colour always means something: green and red are lines of a change, amber asks for care. The header is black in both themes. Checked against the rules of [Antislop](https://github.com/miqdadbadjuber/anti-slop) (MIT), which was read, not installed.
- **The theme follows the system until the user picks one.** The choice is a cookie, one for each browser, and the server adds it to the styles. The pages still have no JavaScript.
- **The first review page is an overview**: what waits, the last five decisions, the shared folders and the connected chat websites. Sharing has a page of its own (see below). The settings of a folder have a page of their own, because the first page reloads every 3 seconds while nothing waits, and every 30 seconds otherwise, because a reload moves the keyboard focus back to the top.

## Working with a whole project (1 January 2027, asked for by the user)

- **The map is made on each call, not kept as an index.** It takes under 0.1 s for this project and never shows an old state. Names come from simple patterns for JavaScript, TypeScript and Python, because a real parser for each language would be a new dependency. A name it misses is still found by a search.
- **An answer has a size limit** (50,000 characters for the map, 95,000 for several files), because chats cut or refuse longer ones. What did not fit is named, so the chat can ask for it.
- **`peekfile run` is how a chat sees test results.** The user starts the command, so no tool runs anything. A chat that could start tests could run any code, because it can also propose the tests.
- **The output is cleaned before it is stored**, not when it is shown, so the data folder never holds what was found. The command line itself is cleaned too.
- **A rejection can carry a message.** The field is a text area with more than one line, because Enter in a one-line field would press the first button of the form, which approves. MCP cannot push a message into a chat, so the page says what to tell it.
- **Changed words are marked** only if two lines have at least 30 percent in common. Below that the marks are noise. Lines over 2,000 characters are not compared.
- **Folders can now be shared on the review page.** Before, only the terminal could do that. It is as safe as the switch for automatic approval, which was already there: sign-in, a token in the form, the Origin check, and never from the phone. The rule for the phone is now general: it can take rights from the AI, never give any. Automatic approval cannot be chosen while sharing, because its warnings are on the page of the folder.
- **A session is guessed from time.** The protocol has no id for a conversation that all chats send. Changes from one app with less than an hour between them belong together. Two conversations in the same app at the same time are mixed, and the page lists every change before the button.
- **A chat waits until an automatic change is finished.** Before, it stopped waiting at the first status after "pending", so it could be told "applying". The end-to-end test failed now and then because of this.
- **Undoing a session is one undo after the other**, the last change first, and only of the changes that the page listed. If one stays because its file was edited since, older changes to the same files stay too, the others still happen, and the page says which and why. All or nothing would mean that one edited file blocks everything. A locked file costs 2 seconds, in which the page answers nobody else.

What the reviews of these parts changed (1 January 2027):

- **The review page reads the whole form before it checks anything.** Before, it read the settings first and then waited for the form. A device that sent its form late could so try any number of PINs, and a choice could be checked against rights that were no longer true.
- **Output is collected line by line for each stream.** Pieces from the two streams of a program can come in any order, and a key that was cut in two was not recognized.
- **`peekfile run` refuses a command that is also a file in the folder** (Windows). Setting `NoDefaultCurrentDirectoryInExePath` would be shorter, but npm scripts inherit it, and those often start a `gradlew.bat` next to them.
- **Values of secret environment variables are hidden in four spellings**: as they are, for addresses, for JSON, and with doubled quotes. More than that is guesswork.
- **`read_files` does not open a file that cannot fit**, and names in the map end after 80 characters. One file could otherwise fill the whole answer or keep the server busy.

What the first try from claude.ai changed (1 January 2027):

- **The search and single-file tools name the better tool for a whole project.** Asked to look at a whole project, claude.ai searched and then read three files one by one. With the hint, it started with the map.
- **Every map says that it shows names only.** claude.ai then explained each file from the map alone, without opening one. A wrong explanation is worse than a slow one.

## Projects, names and running without a terminal (1 January 2027, asked for by the user)

- **The first page is grouped by project, and each project has a page of its own** with what waits, its history and its settings. Before, one list mixed all projects, and the same page also listed folders, apps and the latest decisions. Those now live where they are needed. A change that touches two projects is shown in both and says so.
- **What waits in a folder that is no longer shared stays on the first page**, under "No longer shared". It would otherwise never be found again.
- **Changes that belong together are now those of one AI in one project.** With two projects open in the same chat website, one undo button would have reached into both.
- **The name of an app on this computer is what it says about itself.** It follows a colon (`ai: claude-code`), and a website never gets one, so an app cannot pass as `ai at claude.ai`. In the 2026 protocol an app sends its name with each request, and over stdio the SDK does not copy it to `getClientVersion()`, so it is read from the request.
- **Pause is one value in the database that every tool looks up**, so it also counts for apps over stdio, which run in processes of their own. Disconnecting would have needed a new pairing code for each website afterwards.
- **Autostart is an entry in the Run key of the user**, not a scheduled task or a script in the startup folder. It needs no administrator, Windows shows it under Startup apps, and nothing else has to be installed. Cost: a console window flashes for about a second. It is refused when `PEEKFILE_HOME` is set, because Windows would start PeekFile without it.
- **`peekfile stop` leaves a mark in the database**, and the running processes end when they see it. Ending a process by its number could hit another program that got the number later.
- **In the background nothing is printed**, so no sign-in link can end up in a log file. Errors at the start are passed to the command that started it.
- **The first page refreshes every 10 seconds instead of 3**, and every 30 while something waits. A page that jumps while you read it was part of the complaint.

## Tailscale set up by `peekfile start` (1 January 2027, asked for by the user)

- **It asks first, and only a typed yes counts.** The question shows the exact address and says that its name is visible to everyone. Without a terminal, or with an empty answer, nothing is used. An address given with `--url` counts as a yes.
- **The address lives only as long as PeekFile.** `tailscale funnel` without `--bg` keeps an address on while it runs itself. PeekFile runs it as its child, and Windows ends that child with PeekFile, even when PeekFile is killed (tried: gone after 0.03 seconds). With `--bg`, which was used first, the address stayed on without PeekFile, and the next program on port 8765 would have been on the internet.
- **If Tailscale drops the address, for example for an update, PeekFile asks for it again**, first after a second and then less and less often, at most once a minute. This also covers a start with Windows before Tailscale is ready.
- **An address set up with `--bg` before is turned off and replaced**, if it leads to PeekFile and to nothing else.
- **What the address leads to already is never replaced.** Funnel works for a whole port, so turning it on would also publish what the user set up for their own devices only. In that case PeekFile stops and shows two ways on.
- **If the computer got another name in Tailscale, PeekFile says so and turns nothing on.** Chats are connected to the old name.
- **Tests use a stand-in for Tailscale.** The sandbox hides the real one. Windows restores `ProgramFiles` from `ProgramW6432` in each new process, so both have to go.
- **A background start now waits until the review page is open.** Before, it reported success too early: `peekfile stop` right after it said that nothing was running, and a review page that could not open went unnoticed.

Cost: after a start it can take some minutes until the whole internet knows the address again. On Linux and macOS a killed PeekFile may leave the address on until the next start or sign-out. Not tried: an account that never used Funnel, where Tailscale shows a link first.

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

### The website is one plain page in `site/`

HTML, CSS and a few lines of script, with no build step, no dependency and no font or script from elsewhere. It is not part of the npm package. The rule against JavaScript is for the review pages, which this is not.

It says "Tested" only for what was tried in a real chat, so change those words when another chat was tried. Before it is published, the first setup step needs a link to the source code, because PeekFile is not on npm.

Its motion is CSS, tied to scrolling where the browser supports that, and the page is complete without it. The demo stops at the proposal and never approves by itself, because that is the point of PeekFile.

It does not promise that a web chat always works after an agent limit. On 2027-01-01 [Claude](https://support.claude.com/en/articles/11145838) counted Claude Code and its chat together, and [ChatGPT](https://learn.chatgpt.com/docs/pricing) could count Codex and most chat use together. Check both pages again before publishing.

## Left out of 0.1

- `init`: the first command creates what it needs.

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
