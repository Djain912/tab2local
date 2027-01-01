# Guide

Everything Tab2Local can do, and how to use it. To install it, follow the [quick start](../README.md#quick-start) first.

- [Connect a web chat](#connect-a-web-chat)
- [Chats without connectors](#chats-without-connectors)
- [Connect an app on your computer](#connect-an-app-on-your-computer)
- [Keep it running](#keep-it-running)
- [The review page](#the-review-page)
- [Work with the chat](#work-with-the-chat)
- [Apply changes automatically](#apply-changes-automatically)
- [Approve from your phone](#approve-from-your-phone)
- [What happens to a change](#what-happens-to-a-change)
- [Commands](#commands)
- [Your data](#your-data)
- [If something does not work](#if-something-does-not-work)

## Connect a web chat

Chat websites reach your computer over the internet, so this needs a tunnel. These steps use [Tailscale Funnel](https://tailscale.com/kb/1223/funnel). Requests stay encrypted until they arrive on your computer.

1. [Install Tailscale](https://tailscale.com/download) and sign in. Personal use is free.
2. Start Tab2Local. The first time, it shows the public address your computer would get, and uses it if you say yes. If Tab2Local shows a link of Tailscale, open it: it allows public addresses for your account.

   ```
   tab2local start
   ```

3. In the chat, add a custom connector with the address that `tab2local start` shows. It ends in `/mcp`.
4. The chat opens a sign-in page that asks for a pairing code. Press "New pairing code" under AI apps on the review page, or run `tab2local pair`, and type the code.
5. Ask something like "The cart total in my shop project is wrong. Find the bug and fix it". The fix appears on the review page.

You approve changes on the review page, not in the chat. That page is never on the internet.

Only Claude, ChatGPT, Mistral, Perplexity, Grok and programs on your own computer can sign in. Others are refused. Your plan at that website must allow custom connectors.

To cut access, press Disconnect under AI apps, or run `tab2local revoke --all`, which ends every reading link too. To take the computer off the internet, run `tab2local stop`. The public address is on only while Tab2Local runs: it goes off when Tab2Local ends, however that happens, and comes back with the next start. It can then take some minutes until chat websites find it again.

If something does not work, run `tab2local doctor`. It checks the address from outside too.

You can also use [your own relay and domain](RELAY.md) instead of Tailscale Funnel. Any other tunnel needs a fixed `https://` address that leads to port 8765: `tab2local start --url https://<its address>`.

## Chats without connectors

Chats such as DeepSeek and Qwen have no place for a connector. They can still read a project through a temporary link, if they can open web pages, and you carry their changes back with one click:

1. Start Tab2Local with `tab2local start`, as above.
2. On the review page, open the project, choose "Reading link" and press "Make a link".
3. Copy the text in the box, paste it into the chat, and write your question under it. Turn on web search in the chat, and Thinking if it has that.
4. When the chat answers with a change, press Copy on its code block. Tab2Local notices that and opens the change for you to approve or reject. In a project that applies changes automatically, it is written at once if Chrome or Edge tells Tab2Local that it comes from the website of Claude, ChatGPT, DeepSeek, Qwen or Kimi. Otherwise it opens too. You can undo it as always.
5. The link always shows your files as they are at that moment, whoever changed them. The chat does not notice a change by itself, so send it the text under "When your files change" on the same page.

Under "What stays closed" on the same page, "Choose files" shows your project with a box for each file and folder. What is ticked cannot be opened with the link. Files that look like secrets, packages such as `node_modules`, and what `.gitignore` names are ticked from the start. You can tick anything else and untick any of these. Before a file that looks like a secret is opened, Tab2Local asks once more. Your choice counts at once and is remembered for this folder. It is only for the link: apps that signed in, such as Claude, do not follow it.

"What was opened" on the same page shows which files the chat really opened. Chats sometimes say that they read a page when they did not.

### Gemini, and other chats that cannot open the link

Gemini fetches the page of a reading link and then says that it cannot access it. Google [does not support](https://ai.google.dev/gemini-api/docs/url-context#limitations) the addresses of tunnel services in its link reader, and the public address of Tab2Local is one. Such a chat can get your project as one file instead:

1. Make a reading link as above. Tab2Local only looks for copied changes while it is on. You do not have to give the link to anyone.
2. On the same page, choose "Give it your project as one file" and press Download.
3. Upload the file to the chat, paste the text from the page, and write your question under it.
4. When the chat answers with a change, press Copy on its code block, as with a link. A change from Gemini always waits for you, also in a project that applies changes automatically.

The file holds what the link would show, so the same files stay closed. Pictures, files over 2 MB and lists such as `package-lock.json` are only named in it. It does not change with your project: after a change, download a new one and upload it to the same chat.

Chats only take in so much at once. On 1 January 2027, Gemini [named](https://support.google.com/gemini/answer/16275805) 32,000 tokens without a paid plan, which is about 110 KB of text. The page shows how large your project is and which parts are the largest. Close what the chat does not need under "Choose files". That counts for the link too.

If a change cannot be used, for example because the chat read an old version of a file, nothing is written. A page then shows what does not fit, and what to send back to the chat.

Noticing what you copy works on Windows. On other systems, or if nothing happens, use "Paste it yourself" on the same page. While a link is on, Tab2Local looks at each text you copy on this computer. It takes only text in its own form with the code of that project, and the name of the website it is from, which Chrome and Edge tell it. So the history shows the right AI, even if the chat gives a wrong name. Everything else is forgotten at once. Text that a password manager marks as private for programs like this is not read at all.

**Whoever has the link can read this project, without signing in**, so treat it like a password, and do not share a chat that contains it. It works for 4 hours, for this one project, and the link itself can change nothing. It ends earlier when you press "Stop the link", make a new one, stop sharing the project or run `tab2local revoke --all`. `tab2local stop` only pauses it: after the next start it works again, until its 4 hours are over. Files that look like secrets stay closed unless you untick them.

## Connect an app on your computer

This needs no tunnel. It prints the command for Claude Code and the settings for Claude Desktop:

```
tab2local connect
```

Open the review page and leave it running:

```
tab2local review
```

## Keep it running

`tab2local start` works as long as its terminal is open. To do without one:

```
tab2local start --background
```

To have Windows do this each time you sign in, run this once. `tab2local autostart off` turns it off again:

```
tab2local autostart on
```

Connected chats can then reach your shared folders whenever the computer is on. `tab2local review` opens the page, and `tab2local stop` ends everything.

## The review page

![The review page: three changes of two projects wait, with the first changed lines and the AI that proposed them](../site/dashboard.webp)

- **Home** shows what waits for you, project by project: the first changed lines, and the AI that proposed them, each in its own colour. When nothing waits, it shows the latest change.
- **Your projects are in the menu on the left**, each with the number of changes that wait in it. A project has three pages: its changes, its reading link and its settings. "All changes" lists every project together.
- **AI apps** lists the connected chat websites, makes pairing codes and disconnects.
- **Pause all AI** stops every AI at once, without disconnecting any. Nobody can read or propose until you press Resume.

Tab2Local knows which website a change comes from, because it checked that when the website signed in. An app on your computer only says its own name, and Tab2Local cannot check it.

## Work with the chat

- **Whole project.** The chat first asks for a map: every file, with the names of the functions and classes in your JavaScript, TypeScript and Python code. Then it opens the files it needs, several at once. A large project does not fit into one answer, so it reads that in parts.
- **Test results.** Put `tab2local run` in front of a command and the chats can read what it prints. Only you can start a command.

  ```
  tab2local run npm test
  ```

  Then tell the chat "the tests fail, look at the output". Tab2Local takes out what looks like a key, passwords in addresses, and the values of your secret environment variables, but not every secret has a form it knows. Run it inside a shared folder. Results are deleted after 24 hours, or when you press "Delete these results" in the settings of the project.
- **Wrong names.** When a chat writes `test.d` instead of `test.md`, a second file would appear. The page then asks whether the AI meant the file that is already there. It notices one missing, extra or swapped letter in the name of a file or folder, and nothing else.
- **Reject with a message.** Write what the chat should do instead, then press Reject. The chat does not get it by itself: tell it "I rejected it, read my message". A chat without a connector cannot read it, so the page then shows a text to paste into that chat.
- **Undo several changes.** A project offers "Undo the last 3 by Claude" when changes belong together. Chats do not say which conversation a change comes from, so these are the changes of one AI in this project with less than an hour between them. If you edited a file since, its change stays, and the page tells you which one.

## Apply changes automatically

You can let Tab2Local apply changes in a folder without asking you. It is off until you turn it on: on the review page, open the project, then Settings, and choose "Apply changes automatically". The AI cannot do this, and neither can your phone.

- It starts with the next change. What waits already keeps waiting.
- Each change is in the history of the project as "Applied automatically", and you can undo it there.
- Some changes still wait for you: hidden characters, what looks like a key or token, a new file with nearly the same name as another one, and known files that make other tools run code. Those are nearly all names that start with a dot (such as `.vscode` and `.github`), and others such as `package.json`, `CLAUDE.md`, `node_modules` and `.bat` files. No such list is complete.
- It works while the review page runs, which is always the case with `tab2local start`. Otherwise changes wait, and are applied as soon as that page starts.

Every connected chat can then change that folder without you looking, and code it writes can run at once, for example when a dev server reloads or your editor checks it. Use it for a project you can restore, for example with Git.

## Approve from your phone

Your phone reaches the review page through Tailscale, which only lets in your own devices. The page also asks for a PIN. This was tested on a computer, not yet on a real phone.

1. On the computer, run this once:

   ```
   tailscale serve --bg --https=8443 8766
   ```

2. Run `tab2local phone`. It shows the address and the PIN.
3. Install Tailscale on the phone, sign in with the same account and open that address while Tab2Local runs on the computer.

From then on, the AI gives you a link in the chat for each change it proposes. `tab2local phone --off` turns this off again.

## What happens to a change

- A proposal waits for 24 hours, then expires.
- If a file changed after the AI read it, the proposal is a conflict and nothing is written.
- A change to several files is applied completely, or rolled back. It is not one atomic step: for a moment, some files are new and some are old. If the computer crashes at that point, Tab2Local puts the originals back the next time the review page starts.
- Undo works only while the files are exactly as they were applied, so it never overwrites later work.
- Line endings and byte order marks are kept.

## Commands

| Command | What it does |
|---|---|
| `tab2local share <folder> [--as <name>] [--propose]` | Shares a folder. Run it again to change between read-only and `--propose` |
| `tab2local unshare <name>` | Stops sharing. Takes effect at once |
| `tab2local folders` | Lists shared folders |
| `tab2local run <command>` | Runs your command and lets the chats read what it prints |
| `tab2local review [--port <n>] [--no-open]` | Opens the review page |
| `tab2local undo <change-id>` | Undoes a change without the review page |
| `tab2local connect` | Shows how to connect an AI app on this computer |
| `tab2local start [--url <address>]` | Lets chat websites connect, and opens the review page |
| `tab2local start --background` | The same without a terminal |
| `tab2local stop` | Ends Tab2Local, wherever it was started, and turns the public address off |
| `tab2local autostart [on \| off]` | Starts it in the background when you sign in to Windows |
| `tab2local phone [--url <address> \| --off]` | Lets your phone open the review page, and makes a new PIN |
| `tab2local pair` | Makes a pairing code. It works once and for two minutes |
| `tab2local revoke [<site> \| --all]` | Lists connected chat websites, or cuts their access. `--all` ends every reading link too |
| `tab2local doctor` | Checks that everything works together |

## Your data

Tab2Local keeps its data in `.tab2local` in your user folder, or in `TAB2LOCAL_HOME` if you set it. That includes the old and new content of every proposed file, for 30 days after you decide on it. The text of a withdrawn or expired change is deleted at once. It also keeps which chat websites are connected; their tokens are stored only as hashes. The last 20 results of `tab2local run` are kept for up to 24 hours. `audit.log` there records each action with its time, paths and result, and never file content.

One limit on Windows: an approved file is replaced by a new one that gets the permissions of its folder. If you gave a single file special permissions, set them again.

## If something does not work

- **A chat website will not connect.** Only Claude, ChatGPT, Mistral, Perplexity and Grok can sign in. For any other chat, use a [reading link](#chats-without-connectors).
- **Claude shows the logo of Tailscale.** That is normal. Claude takes the logo from the main domain of the address, here `ts.net`, and [not from the connector](https://github.com/anthropics/claude-ai-mcp/issues/152). Only [your own domain](RELAY.md) changes that for now. The name next to it is the one you typed when you added the connector.
- **Nothing appears for approval.** Proposed changes wait on the review page; open it with `tab2local review`. Nothing is written to your files until you approve the change there.
- **A change says it is conflicted.** The file changed after the AI read it. Ask the AI to read the file again and send the change again; the old proposal is not applied.
- **A link or connector does not answer.** Run `tab2local doctor` to check ports, the tunnel, the certificate and the metadata. The computer must be on and Tab2Local running, and a reading link stops working after its expiry time.
