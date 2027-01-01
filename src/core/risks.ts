import type { DiffLine } from './diff.ts';
import { hasSecretContent } from './secrets.ts';

/** Characters a reader cannot see or that change the reading direction. Tab is left out, and so is U+FE0F where it belongs to an emoji. */
export const HIDDEN =
  /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u00A0\u034F\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F\u2000-\u200A\u202F\u205F\u2800\u3000\u3164\uFE00-\uFE0E\uFFA0\u{E0100}-\u{E01EF}]|(?<!\p{Extended_Pictographic})\uFE0F(?!\u20E3)/gu;

const RUNS_CODE =
  /\.(bat|cmd|com|exe|scr|pif|ps1|psm1|psd1|vbs|vbe|js|mjs|cjs|jse|ts|mts|cts|wsf|wsh|hta|msi|reg|lnk|url|jar|py|pyw|rb|pl|php|sh|bash|zsh|fish|lua|csproj|vcxproj|targets|gradle)$/;
/** Files that other tools act on by themselves, for example when a folder is opened or packages are installed. No list of names is complete. */
const STEERS_TOOLS = [
  // A leading dot marks the settings of a tool: .vscode, .claude, .github, .cargo, .venv, .eslintrc.json. The exceptions cannot run anything.
  /(^|\/)\.(?!([a-z]*ignore|gitkeep|editorconfig|env\.(example|sample|template))$)[^/]/,
  // Packages, builds and containers.
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-(lock|workspace)\.yaml|bun\.lockb|requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|pipfile|cargo\.toml|build\.rs|go\.(mod|work)|gemfile|rakefile|podfile|composer\.json|pom\.xml|mix\.exs|package\.swift|nuget\.config|gradlew|gradle(-wrapper)?\.properties|(gnu)?makefile|cmake(lists\.txt|(user)?presets\.json|settings\.json)|justfile|jenkinsfile|(dockerfile|containerfile)[^/]*|(docker-)?compose[^/]*\.ya?ml|(azure|bitbucket)-pipelines[^/]*\.ya?ml|lefthook[^/]*\.(ya?ml|toml|json))$/,
  /\.(lock|[a-z]*proj|props|targets|slnx?|gradle|kts|sbt|cmake|dockerfile|code-workspace|config\.([cm]?[jt]s|json))$/,
  // Programs that Python, Node.js and PowerShell load without being asked, and the inside of a Git repository.
  /(^|\/)(node_modules|site-packages|venv|(windows)?powershell)\//,
  /(^|\/)(pyvenv\.cfg|(site|user)customize\.py|activate(\.(ps1|csh|fish|nu))?|[^/]*profile\.ps1|head)$/,
  // Windows: cmd.exe prefers a "git.bat" in the current folder to the real Git, and Explorer reads the others to show a folder.
  /\.(bat|cmd|com|exe|scr|pif|cpl|msc|msi|vbs|vbe|jse|wsf|wsh|hta|reg|lnk|url|scf|library-ms|searchconnector-ms|pth)$/,
  /(^|\/)((git|gh|node|npm|npx|pnpm|yarn|bun|python|py|pip|tsc|docker|cargo|go|java|dotnet|make|code)\.js|desktop\.ini|autorun\.inf)$/,
  // Instructions for AI agents.
  /(^|\/)((claude|agents|gemini)[^/]*\.md|opencode\.jsonc?)$/,
];

/** Reasons why a person has to read one file of a change, also in a folder where changes are applied automatically. */
export function mustAsk(file: { path: string; root: string }, hunks: DiffLine[][]): string[] {
  // The place on disk, because the shared folder can itself be ".claude" or lie in it, and its name in Tab2Local does not show that.
  const place = `${file.root}/${file.path.slice(file.path.indexOf('/') + 1)}`.replaceAll('\\', '/').normalize('NFKC').toLowerCase();
  const added = hunks.flat().filter((line) => line.kind === '+').map((line) => line.text);
  const risks: string[] = [];
  if (STEERS_TOOLS.some((rule) => rule.test(place))) risks.push('Can make other tools on this computer run code.');
  if (added.some((text) => text.search(HIDDEN) !== -1)) risks.push('Adds characters you cannot normally see. They are marked in the text below.');
  if (hasSecretContent(added.join('\n'))) risks.push('Adds what looks like a private key or access token.');
  return risks;
}

/** True for every source file, so it is no reason for alarm in a code project. */
export const canRun = (path: string) => RUNS_CODE.test(path.toLowerCase());
