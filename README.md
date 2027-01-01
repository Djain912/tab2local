<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo/logo-white.svg">
  <img src="docs/logo/logo.svg" alt="" width="72" height="72">
</picture>

# PeekFile

**Your local project, inside your web AI chat.**

PeekFile is an MCP server that runs on your computer. It lets a web chat such as claude.ai search your project, read the code and propose changes. You don't copy code back and forth. You see each change as a diff, and you can undo it afterwards. By default, nothing on disk changes until you approve it.

It also helps when your coding agent reaches its usage limit: a web chat can carry on in the same project, with the same models if your plan there still has room. Some companies count agent and chat use together, so check yours.

| Chat website | Status |
|---|---|
| Claude | Tested |
| ChatGPT, Mistral, Perplexity, Grok | Sign-in is built in, not tested in a real chat yet |

Your plan there must allow custom connectors. AI apps on your computer, such as Claude Code and Claude Desktop, can connect too. PeekFile needs Node.js 24 or later.

## Set up

PeekFile is not on npm yet. In this folder:

```
npm install
npm run build
npm install -g .
```

Share your project. Without `--propose`, the AI can only read it.

```
peekfile share "C:\Users\me\Projects\shop" --propose
```

You can also do this on the review page: press "Share another folder" and pick it. Each folder you share is a project there, with its own changes, history and settings.

Now connect [a web chat](#connect-a-web-chat) or [an app on your computer](#connect-an-app-on-your-computer).

## Connect a web chat

Chat websites reach your computer over the internet, so this needs a tunnel. These steps use [Tailscale Funnel](https://tailscale.com/kb/1223/funnel). Requests stay encrypted until they arrive on your computer.

1. [Install Tailscale](https://tailscale.com/download) and sign in. Personal use is free.
2. Start PeekFile. The first time, it shows the public address your computer would get, and uses it if you say yes. If PeekFile shows a link of Tailscale, open it: it allows public addresses for your account.

   ```
   peekfile start
   ```

3. In the chat, add a custom connector with the address that `peekfile start` shows. It ends in `/mcp`.
4. The chat opens a sign-in page that asks for a pairing code. Press "New pairing code" under AI apps on the review page, or run `peekfile pair`, and type the code.
5. Ask something like "The cart total in my shop project is wrong. Find the bug and fix it". The fix appears on the review page.

You approve changes on the review page, not in the chat. That page is never on the internet.

Only the chat websites in the table above and programs on your own computer can sign in. Others are refused.

To cut access, press Disconnect under AI apps, or run `peekfile revoke --all`. To take the computer off the internet, run `peekfile stop`. The public address is on only while PeekFile runs: it goes off when PeekFile ends, however that happens, and comes back with the next start. It can then take some minutes until chat websites find it again.

If something does not work, run `peekfile doctor`. It checks the address from outside too.

You can also use [your own relay and domain](docs/RELAY.md) instead of Tailscale Funnel. Any other tunnel needs a fixed `https://` address that leads to port 8765: `peekfile start --url https://<its address>`.

### Keep it running

`peekfile start` works as long as its terminal is open. To do without one:

```
peekfile start --background
```

To have Windows do this each time you sign in, run this once. `peekfile autostart off` turns it off again:

```
peekfile autostart on
```

Connected chats can then reach your shared folders whenever the computer is on. `peekfile review` opens the page, and `peekfile stop` ends everything.

## Connect an app on your computer

This needs no tunnel. It prints the command for Claude Code and the settings for Claude Desktop:

```
peekfile connect
```

Open the review page and leave it running:

```
peekfile review
```

## The review page

- **Projects** shows what waits for you, project by project, with the AI that proposed it: Claude, ChatGPT and so on. Open a project for its own history. "All changes" at the bottom lists every project together.
- **AI apps** lists the connected chat websites, makes pairing codes and disconnects.
- **Pause all AI** stops every AI at once, without disconnecting any. Nobody can read or propose until you press Resume.

PeekFile knows which website a change comes from, because it checked that when the website signed in. An app on your computer only says its own name, and PeekFile cannot check it.

## Work with the chat

- **Whole project.** The chat first asks for a map: every file, with the names of the functions and classes in your JavaScript, TypeScript and Python code. Then it opens the files it needs, several at once. A large project does not fit into one answer, so it reads that in parts.
- **Test results.** Put `peekfile run` in front of a command and the chats can read what it prints. Only you can start a command.

  ```
  peekfile run npm test
  ```

  Then tell the chat "the tests fail, look at the output". PeekFile takes out what looks like a key, passwords in addresses, and the values of your secret environment variables, but not every secret has a form it knows. Run it inside a shared folder. Results are deleted after 24 hours, or when you press "Delete these results" in the settings of the project.
- **Reject with a message.** Write what the chat should do instead, then press Reject. The chat does not get it by itself: tell it "I rejected it, read my message".
- **Undo several changes.** A project offers "Undo the last 3 by Claude" when changes belong together. Chats do not say which conversation a change comes from, so these are the changes of one AI in this project with less than an hour between them. If you edited a file since, its change stays, and the page tells you which one.

## Apply changes automatically

You can let PeekFile apply changes in a folder without asking you. It is off until you turn it on: on the review page, open the project, then Settings, and choose "Apply changes automatically". The AI cannot do this, and neither can your phone.

- It starts with the next change. What waits already keeps waiting.
- Each change is in the history of the project as "Applied automatically", and you can undo it there.
- Some changes still wait for you: hidden characters, what looks like a key or token, and known files that make other tools run code. Those are nearly all names that start with a dot (such as `.vscode` and `.github`), and others such as `package.json`, `CLAUDE.md`, `node_modules` and `.bat` files. No such list is complete.
- It works while the review page runs, which is always the case with `peekfile start`. Otherwise changes wait, and are applied as soon as that page starts.

Every connected chat can then change that folder without you looking, and code it writes can run at once, for example when a dev server reloads or your editor checks it. Use it for a project you can restore, for example with Git.

## Approve from your phone

Your phone reaches the review page through Tailscale, which only lets in your own devices. The page also asks for a PIN. This was tested on a computer, not yet on a real phone.

1. On the computer, run this once:

   ```
   tailscale serve --bg --https=8443 8766
   ```

2. Run `peekfile phone`. It shows the address and the PIN.
3. Install Tailscale on the phone, sign in with the same account and open that address while PeekFile runs on the computer.

From then on, the AI gives you a link in the chat for each change it proposes. `peekfile phone --off` turns this off again.

## Commands

| Command | What it does |
|---|---|
| `peekfile share <folder> [--as <name>] [--propose]` | Shares a folder. Run it again to change between read-only and `--propose` |
| `peekfile unshare <name>` | Stops sharing. Takes effect at once |
| `peekfile folders` | Lists shared folders |
| `peekfile run <command>` | Runs your command and lets the chats read what it prints |
| `peekfile review [--port <n>] [--no-open]` | Opens the review page |
| `peekfile undo <change-id>` | Undoes a change without the review page |
| `peekfile connect` | Shows how to connect an AI app on this computer |
| `peekfile start [--url <address>]` | Lets chat websites connect, and opens the review page |
| `peekfile start --background` | The same without a terminal |
| `peekfile stop` | Ends PeekFile, wherever it was started, and turns the public address off |
| `peekfile autostart [on \| off]` | Starts it in the background when you sign in to Windows |
| `peekfile phone [--url <address> \| --off]` | Lets your phone open the review page, and makes a new PIN |
| `peekfile pair` | Makes a pairing code. It works once and for two minutes |
| `peekfile revoke [<site> \| --all]` | Lists connected chat websites, or cuts their access |
| `peekfile doctor` | Checks that everything works together |

## What happens to a change

- A proposal waits for 24 hours, then expires.
- If a file changed after the AI read it, the proposal is a conflict and nothing is written.
- A change to several files is applied completely, or rolled back. It is not one atomic step: for a moment, some files are new and some are old. If the computer crashes at that point, PeekFile puts the originals back the next time the review page starts.
- Undo works only while the files are exactly as they were applied, so it never overwrites later work.
- Line endings and byte order marks are kept.

## What the AI cannot do

It cannot delete files, run commands or use the network through PeekFile. It can read the output of a command only if you started it with `peekfile run`. It cannot approve a change, turn on automatic approval or share a folder. It cannot open files whose names suggest secrets (`.env`, `*.pem`, `id_rsa`, `.git`, `credentials*` and similar) or whose content looks like a private key or a known access token. It cannot follow a link out of a shared folder.

## What PeekFile does not protect you from

- Everything the AI reads is sent to its provider.
- Another tool in the same chat could pass that content on. Share narrow folders.
- If your AI app has its own file or shell tools, those do not go through PeekFile.
- An approval you did not read applies the change, and with automatic approval nobody reads it first. Files that make other tools run code are marked and shown first.
- While the tunnel is on, anyone can reach the sign-in page. A stranger needs a pairing code to get further. Never type one unless you started the connection yourself.
- Secret detection works from names and known patterns. It will miss a password in an ordinary text file.
- Programs already running under your account can do anything you can. Do not share folders that untrusted programs write to.

## Your data

PeekFile keeps its data in `.peekfile` in your user folder, or in `PEEKFILE_HOME` if you set it. That includes the old and new content of every proposed file, for 30 days after you decide on it. The text of a withdrawn or expired change is deleted at once. It also keeps which chat websites are connected; their tokens are stored only as hashes. The last 20 results of `peekfile run` are kept for up to 24 hours. `audit.log` there records each action with its time, paths and result, and never file content.

One limit on Windows: an approved file is replaced by a new one that gets the permissions of its folder. If you gave a single file special permissions, set them again.

## Development

See `docs/THREAT_MODEL.md` for what is protected and how, `CLAUDE.md` for the rules, `PLAN.md` for the plan and `docs/DECISIONS.md` for what was decided and why.

License: Apache-2.0.
