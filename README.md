<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/logo-white.svg">
    <img src="docs/logo/logo.svg" alt="" width="88" height="88">
  </picture>
</p>

<h1 align="center">Tab2Local</h1>

<p align="center"><b>Your browser AI chat edits your local files.</b></p>

<p align="center">
  <a href="https://github.com/Djain912/tab2local/actions/workflows/test.yml"><img src="https://github.com/Djain912/tab2local/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
  <a href="https://github.com/Djain912/tab2local/releases/latest"><img src="https://img.shields.io/github/v/release/Djain912/tab2local" alt="Newest release"></a>
  <a href="https://www.npmjs.com/package/tab2local"><img src="https://img.shields.io/npm/v/tab2local" alt="Newest version on npm"></a>
  <a href="https://glama.ai/mcp/servers/Djain912/tab2local"><img src="https://glama.ai/mcp/servers/Djain912/tab2local/badges/score.svg" alt="Tab2Local on Glama, a directory of MCP servers"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-24%2B-black" alt="Node.js 24 or later"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-black" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="https://djain912.github.io/tab2local/">Website</a> &nbsp;|&nbsp;
  <a href="https://www.npmjs.com/package/tab2local">npm</a> &nbsp;|&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;|&nbsp;
  <a href="docs/GUIDE.md">Guide</a> &nbsp;|&nbsp;
  <a href="docs/THREAT_MODEL.md">Security</a>
</p>

Tab2Local is an [MCP](https://modelcontextprotocol.io) server that runs on your computer. Through it, an AI chat in a browser tab reads your project, finds the code it needs and sends back changes. You see each change as a diff. By default, no file changes until you approve it, and you can undo it afterwards.

https://github.com/user-attachments/assets/f012f925-01d0-4223-8dbd-5b1f7e11a59c

<p align="center"><sub>30 seconds, with sound. No player here? <a href="https://djain912.github.io/tab2local/#video">Watch it on the website</a>. Music: Happy Beats &amp; Business Moves Vol. 11 by <a href="https://ende.app/en/sascha">Sascha Ende</a>, <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>.</sub></p>

![The review page of Tab2Local: changes by Claude, DeepSeek and ChatGPT wait for approval, grouped by project](site/dashboard.webp)

## Why

- **No copying code back and forth.** The chat opens the files itself, and its changes arrive as a diff.
- **Your coding agent hit its limit?** Carry on in a web chat, in the same project. If your plan there has room, you can even keep the same models. Some companies count agent and chat use together, so check yours.
- **Free chats work too.** DeepSeek and Qwen have no connectors. They read your project through a temporary link, and you bring their changes back with the Copy button.
- **You keep control.** The AI cannot approve, delete, run commands or leave the folder you share.

## How it works

![An AI chat in a browser tab reads files and proposes a change. Tab2Local, on your computer, asks you to approve it. If you say yes, it changes your files. If you say no, nothing changes.](docs/how-it-works.svg)

The part that talks to the AI does not contain the code that writes your files. Only the review page writes, and it is never on the internet.

## Which chats

| Chat | How it connects | Status |
|---|---|---|
| Claude | Signs in as a custom connector | Tested |
| ChatGPT, Mistral, Perplexity, Grok | Signs in as a custom connector | Built in, not tried in a real chat yet |
| DeepSeek, Qwen | Reading link and Copy button | Tested in the free web chats, with a small project |
| Any other chat that can open web links, such as Kimi | Reading link and Copy button | Not tried yet |
| Gemini, which refuses the link | Your project as one file that you upload, and Copy button | Tested with a one-line change |
| Claude Code, Claude Desktop | On your computer, without internet access | Built in, not tried in a live chat yet |

To sign in, your plan at that website must allow custom connectors. If you try one of the others, please [say how it went](https://github.com/Djain912/tab2local/issues).

## Quick start

You need [Node.js](https://nodejs.org) 24 or later. Tab2Local is used on Windows 11. Its automatic tests also pass on macOS and Linux, but nobody has used it there yet.

**1. Install Tab2Local**

```
npm install -g tab2local
```

**2. Share your project.** Without `--propose`, the AI can only read it.

```
tab2local share "C:\Users\me\Projects\shop" --propose
```

**3. Start it.** Chat websites reach your computer over the internet, so [install Tailscale](https://tailscale.com/download) and sign in first. Personal use is free. Tab2Local then asks you once, gives your computer a public address and opens the review page.

```
tab2local start
```

**4. Connect your chat**

- **Claude, ChatGPT, Mistral, Perplexity, Grok:** add the address from the terminal as a custom connector. It ends in `/mcp`. When the chat asks for a pairing code, run `tab2local pair`.
- **DeepSeek, Qwen and others:** on the review page, open your project, choose "Reading link" and press "Make a link". Paste the text from there into the chat, with its web search turned on. When the chat answers with a change, press Copy on its code block.
- **Gemini:** make a link in the same way, then choose "Give it your project as one file". Download the file, upload it to Gemini, and paste the text from that page. Changes come back with Copy too.
- **Claude Code, Claude Desktop:** you need neither Tailscale nor `tab2local start`. Run `tab2local connect` to see the settings, and `tab2local review` to open the review page.

**5. Ask for something**, for example "The cart total in my shop project is wrong. Find the bug and fix it". The change appears on the review page, where you approve or reject it.

To update, run the command from step 1 again. If something does not work, run `tab2local doctor`, or look at [this list](docs/GUIDE.md#if-something-does-not-work).

## Features

| | |
|---|---|
| **Whole project at once** | A map shows the chat every file with its functions and classes. Then it opens the files it needs, several at a time |
| **Review page** | Every changed line, grouped by project, with the AI that proposed it. Light and dark |
| **Reject with a message** | Tell the chat what to do instead |
| **Undo** | One change, or the last few by one AI. It never overwrites your later work |
| **Test results** | `tab2local run npm test` lets the chat read what your command prints. Only you can start one |
| **Closed files** | `.env`, keys and similar files stay closed. For a reading link, you tick what else stays closed |
| **Automatic approval** | Off by default. You can turn it on for one folder. Risky files still wait for you |
| **Pause all AI** | One button stops every AI at once |
| **Background and autostart** | Runs without a terminal, and with Windows if you like |
| **Phone** | Approve from your phone, over your own Tailscale network. Not tried on a real phone yet |

The [guide](docs/GUIDE.md) explains each of them, and lists [all commands](docs/GUIDE.md#commands).

## Safety

### What the AI cannot do

It cannot delete files, run commands or use the network through Tab2Local. It can read the output of a command only if you started it with `tab2local run`. It cannot approve a change, turn on automatic approval or share a folder. It cannot open files whose names suggest secrets (`.env`, `*.pem`, `id_rsa`, `.git`, `credentials*` and similar) or whose content looks like a private key or a known access token. It cannot follow a link out of a shared folder.

### What Tab2Local does not protect you from

- Everything the AI reads is sent to its provider.
- Another tool in the same chat could pass that content on. Share narrow folders.
- If your AI app has its own file or shell tools, those do not go through Tab2Local.
- An approval you did not read applies the change, and with automatic approval nobody reads it first. Files that make other tools run code are marked and shown first.
- While the tunnel is on, anyone can reach the sign-in page. A stranger needs a pairing code to get further. Never type one unless you started the connection yourself.
- Secret detection works from names and known patterns. It will miss a password in an ordinary text file.
- Programs already running under your account can do anything you can. Do not share folders that untrusted programs write to.

Tab2Local is young. Separate AI agents attacked it in five reviews, and what they found is fixed or listed as a known limit. No person outside the project has reviewed it yet. The [threat model](docs/THREAT_MODEL.md) has the details. Please report a hole [privately](SECURITY.md).

## Documentation

| | |
|---|---|
| [Guide](docs/GUIDE.md) | Every feature, all commands, and help when something does not work |
| [Threat model](docs/THREAT_MODEL.md) | What is protected, how, and what is not |
| [Your own relay](docs/RELAY.md) | Use your own server and domain instead of Tailscale |
| [Decisions](docs/DECISIONS.md) | What was decided and why, also what failed |
| [Contributing](CONTRIBUTING.md) | How to build, test and change Tab2Local |

## License

[Apache 2.0](LICENSE). The logo drawings on the website come from Lobe Icons and svgl, see [third-party notices](THIRD-PARTY-NOTICES.md). Product names and logos belong to their owners, who are not connected to Tab2Local.
