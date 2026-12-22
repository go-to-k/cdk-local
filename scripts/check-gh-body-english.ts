import { foldAnnotationRuns } from './annotation-text.ts';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSubject, type Subject } from './gh-subject.ts';

/**
 * Keep in sync with check-pr-non-english-text.ts. Use \u escapes: literal characters would fail
 * that PR-diff check.
 */
export const NON_ENGLISH_RE =
  /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

export const MAX_REPORT = 10;

export interface Offender {
  field: string;
  line: number;
  text: string;
  characters: string[];
}

export function containsNonEnglish(text: string): boolean {
  return NON_ENGLISH_RE.test(text);
}

export function offendingCharacters(line: string): string[] {
  const seen: string[] = [];
  for (const ch of line) {
    if (NON_ENGLISH_RE.test(ch) && !seen.includes(ch)) seen.push(ch);
  }
  return seen;
}

export function scanField(field: string, text: string | undefined): Offender[] {
  if (!text) return [];
  const out: Offender[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!containsNonEnglish(line)) continue;
    out.push({
      field,
      line: i + 1,
      text: line.length > 120 ? `${line.slice(0, 120)}…` : line,
      characters: offendingCharacters(line),
    });
    if (out.length >= MAX_REPORT) break;
  }
  return out;
}

export function scanSubject(subject: Subject): Offender[] {
  const offenders: Offender[] = [];
  if (subject.kind !== 'issue_comment') {
    offenders.push(...scanField('title', subject.title));
  }
  offenders.push(...scanField('body', subject.body));
  return offenders;
}

/**
 * Skip bot events, since this check's own comments would loop back to it. An absent sender type
 * must still scan.
 */
export function isBotSender(senderType: string | undefined): boolean {
  return (senderType ?? '').trim().toLowerCase() === 'bot';
}

const KIND_LABEL: Record<Subject['kind'], string> = {
  issue: 'issue',
  issue_comment: 'issue comment',
  pull_request: 'pull request',
};

export function fencedQuote(text: string): string {
  const flat = foldAnnotationRuns(text);
  const longestRun = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${flat}\n${fence}`;
}

export function formatReport(subject: Subject, offenders: Offender[]): string {
  const lines: string[] = [];
  lines.push(`**Non-English text in this ${KIND_LABEL[subject.kind]}.**`);
  lines.push('');
  lines.push(
    'Issue and PR bodies, titles, comments and release notes are public OSS',
  );
  lines.push('artifacts and must be English, exactly like the files in the repo.');
  lines.push('');
  lines.push('Found:');
  lines.push('');
  for (const o of offenders) {
    // o.text is attacker text posted by the repo's bot: it must stay fenced, as a backtick escapes
    // an inline code span.
    lines.push(`- \`${o.field}\` line ${o.line}: ${o.characters.join(' ')} —`);
    lines.push('');
    // The two-space indent keeps the fence inside the list item.
    lines.push(
      fencedQuote(o.text)
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n'),
    );
    lines.push('');
  }
  lines.push('');
  lines.push('(hiragana / katakana / kanji / Chinese / hangul / CJK punctuation)');
  lines.push('');
  lines.push('Fix:');
  lines.push('');
  lines.push('- Translate the body / title to English and edit it.');
  lines.push(
    "- A Session-fit gloss is text like any other: write `Session-fit: next (not this session)`, not a localized gloss.",
  );
  lines.push(
    '- Chat with the user stays in whatever language you like; this check covers only what gets PUBLISHED.',
  );
  lines.push('');
  lines.push('Rule: AGENTS.md -> Workflow rules -> English only');
  return lines.join('\n');
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMain()) {
  if (isBotSender(process.env['SENDER_TYPE'])) {
    console.log(
      `gh-body-english: sender type is Bot; skipping. This check posts comments, and a ` +
        `comment is itself an issue_comment event -- scanning them makes the check report on ` +
        `its own output.`,
    );
    process.exit(0);
  }
  const path = process.argv[2];
  if (!path) {
    console.error('usage: gh-body-english.ts <subject.json>');
    process.exit(2);
  }
  let subject: Subject;
  try {
    subject = parseSubject(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`gh-body-english: cannot read subject: ${(err as Error).message}`);
    process.exit(2);
  }
  const offenders = scanSubject(subject);
  if (offenders.length === 0) {
    console.log(`gh-body-english: ${KIND_LABEL[subject.kind]} #${subject.number} is English-only.`);
    process.exit(0);
  }
  console.log(formatReport(subject, offenders));
  process.exit(1);
}
