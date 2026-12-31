import type { DiffLine } from './diff.ts';
import { hasSecretContent } from './secrets.ts';

/** Characters a reader cannot see or that change the reading direction. Tab is left out, and so is U+FE0F where it belongs to an emoji. */
export const HIDDEN =
  /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u00A0\u034F\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F\u2000-\u200A\u202F\u205F\u2800\u3000\u3164\uFE00-\uFE0E\uFFA0\u{E0100}-\u{E01EF}]|(?<!\p{Extended_Pictographic})\uFE0F(?!\u20E3)/gu;

const RUNS_CODE =
  /\.(bat|cmd|com|exe|scr|pif|ps1|psm1|psd1|vbs|vbe|js|mjs|cjs|jse|ts|mts|cts|wsf|wsh|hta|msi|reg|lnk|url|jar|py|pyw|rb|pl|php|sh|bash|zsh|fish|lua|csproj|vcxproj|targets|gradle)$/;
/** Files that other tools act on by themselves, for example when a folder is opened or packages are installed. */
const STEERS_TOOLS = [
  /(^|\/)(package\.json|makefile|dockerfile|docker-compose\.ya?ml|\.gitlab-ci\.yml|\.pre-commit-config\.yaml|\.mcp\.json|claude\.md|agents\.md|\.bashrc|\.zshrc|\.profile|\.gitconfig|desktop\.ini)$/,
  /(^|\/)(\.vscode|\.idea|\.husky|\.claude|\.cursor|\.github\/workflows|\.devcontainer)\//,
];

/** Reasons why a person has to read one file of a change, also in a folder where changes are applied automatically. */
export function mustAsk(path: string, hunks: DiffLine[][]): string[] {
  const added = hunks.flat().filter((line) => line.kind === '+').map((line) => line.text);
  const risks: string[] = [];
  if (STEERS_TOOLS.some((rule) => rule.test(path.toLowerCase()))) risks.push('Can make other tools on this computer run code.');
  if (added.some((text) => text.search(HIDDEN) !== -1)) risks.push('Adds characters you cannot normally see. They are marked in the text below.');
  if (hasSecretContent(added.join('\n'))) risks.push('Adds what looks like a private key or access token.');
  return risks;
}

/** True for every source file, so it is no reason for alarm in a code project. */
export const canRun = (path: string) => RUNS_CODE.test(path.toLowerCase());
