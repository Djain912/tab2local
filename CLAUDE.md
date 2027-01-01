# Tab2Local

Local MCP file bridge. The AI reads and proposes; only the user applies, or the review process in a folder where the user turned on automatic approval. See docs/PLAN.md, and docs/DECISIONS.md for where the code differs from it.

## Rules that never bend
- src/mcp and src/http/public must not import src/core/apply, src/core/auto or src/core/pick. A test enforces this.
- Every file access goes through core/pathguard, except the folder names that core/pick lists for the user.
- No tool that runs commands, deletes files or makes network requests. `tab2local run` is started by the user, never by the AI.
- The phone can take rights away from the AI, never give any.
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

## Commands
- `node src/cli.ts <command>` runs the sources directly. Set TAB2LOCAL_HOME to keep test data apart from real data.
- `npm test` runs everything. `npm run check` checks types, tests included.
- `npm run build`, then `TAB2LOCAL_CLI=dist/cli.js npx vitest run test/e2e`, tests the built copy.
- `node src/cli.ts start --url http://127.0.0.1:8765` runs the public server without a tunnel, for tests on this computer.
- Tests that need a shareable folder use tempDir(), because folders in AppData, and so in TEMP, cannot be shared.
