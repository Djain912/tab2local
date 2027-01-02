# Contributing

Bug reports are welcome, and so is word from you about a chat that nobody has tried yet. For a security hole, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Build and test

You need Node.js 24 or later.

```
git clone https://github.com/Djain912/tab2local.git
cd tab2local
npm install
npm run check
npm test
```

- `node src/cli.ts <command>` runs the sources directly, without a build. Set `TAB2LOCAL_HOME` to another folder first, so your real data stays apart.
- `npm run build` writes `dist`. Then `npm install -g .` makes `tab2local` use it.
- `node src/cli.ts start --url http://127.0.0.1:8765` runs the server for chat websites without a tunnel, for tests on your own computer.

## Before you change something

- Read the rules in [CLAUDE.md](CLAUDE.md). They hold for people as well as for AI agents. The most important one: the code that talks to an AI must not be able to reach the code that writes files. A test checks it.
- Changes to paths, sign-in or applying need a test that fails without them.
- Please ask in an issue before you add a dependency or a new tool for the AI.
- Write down a decision that is not obvious in [docs/DECISIONS.md](docs/DECISIONS.md).

## The website

It is plain HTML and CSS in `site`, without a build step. Open `site/index.html` in a browser. Every push to `main` that changes it puts it online.

## Releases

Set the version in `package.json`, commit, and push a tag such as `v0.3.0`. The release workflow tests it and attaches the package to a GitHub release. The command in the README installs from npm, so publish it there too: with `npm publish`, or in the workflow once the repository variable `NPM` is `yes` and npm trusts `release.yml`. Then start the workflow "MCP registry" on GitHub, which puts that version into the official MCP registry. Glama builds its own copy of each GitHub release by itself.
