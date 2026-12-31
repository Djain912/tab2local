import type { DiffLine } from './diff.ts';
import { hasSecretContent } from './secrets.ts';

/** Characters a reader cannot see or that change the reading direction. Tab is left out, and so is U+FE0F where it belongs to an emoji. */
export const HIDDEN =
  /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u00A0\u034F\u115F\u1160\u1680\u17B4\u17B5\u180B-\u180F\u2000-\u200A\u202F\u205F\u2800\u3000\u3164\uFE00-\uFE0E\uFFA0\u{E0100}-\u{E01EF}]|(?<!\p{Extended_Pictographic})\uFE0F(?!\u20E3)/gu;

const RUNS_CODE = [
  /\.(bat|cmd|com|exe|scr|pif|ps1|psm1|psd1|vbs|vbe|js|mjs|cjs|jse|ts|mts|cts|wsf|wsh|hta|msi|reg|lnk|url|jar|py|pyw|rb|pl|php|sh|bash|zsh|fish|lua|csproj|vcxproj|targets|gradle)$/,
  /(^|\/)(package\.json|makefile|dockerfile|docker-compose\.ya?ml|\.gitlab-ci\.yml|\.pre-commit-config\.yaml|\.mcp\.json|claude\.md|agents\.md|\.bashrc|\.zshrc|\.profile|\.gitconfig|desktop\.ini)$/,
  /(^|\/)(\.vscode|\.idea|\.husky|\.claude|\.cursor|\.github\/workflows|\.devcontainer)\//,
];

/** Reasons to read one file of a change with extra care. */
export function risksOf(path: string, hunks: DiffLine[][]): string[] {
  const added = hunks.flat().filter((line) => line.kind === '+').map((line) => line.text);
  const risks: string[] = [];
  if (RUNS_CODE.some((rule) => rule.test(path.toLowerCase()))) risks.push('Can run code or steer tools on this computer.');
  if (added.some((text) => text.search(HIDDEN) !== -1)) risks.push('Adds characters you cannot normally see. They are marked in the text below.');
  if (hasSecretContent(added.join('\n'))) risks.push('Adds what looks like a private key or access token.');
  return risks;
}
