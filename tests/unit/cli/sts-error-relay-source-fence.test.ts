import { describe, expect, it } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', '..', '..', 'src');
const COMMANDS = join(SRC, 'cli', 'commands');

/**
 * Keep `STS` case-sensitive (`/i` matches "lists "); match a joined window, as templates wrap
 * across `+`.
 */
const STS_FAILURE_LINE = /\bSTS\s+[A-Za-z$][\s\S]{0,200}?fail/;

const RAW_RELAY =
  /\b(?:err|error|e)\s*(?:as\s+[A-Za-z.<>\[\]]+\s*)?\)?\s*[?!]?\.\s*(?:message|name|stack)\b|\bString\s*\(\s*err/;

const HELPER_CALL = /describeAwsFailureForWarn\s*\(/;

const OWN_THROW_ANNOUNCE = /\bSTS\s+AssumeRole\b/;

const OWN_THROW_GUARD = /\binstanceof\s+AssumeRoleFailure\b/;
const OWN_THROW_DETAIL = /\.detail\b/;

/**
 * Keep these windows tight: a wider one lets one site's helper call vouch for an unguarded
 * neighbour.
 */
const LINES_BEFORE = 2;
const LINES_AFTER = 1;

/**
 * 4 lines, though today's sites need 2: an inline ternary puts `instanceof` four lines above the
 * announcement.
 */
const OWN_THROW_LINES_BEFORE = 4;

const RENDERER_BODY_MAX_LINES = 12;

interface Finding {
  file: string;
  line: number;
  code: string;
  raw: string;
  wideCode: string;
  ownThrow: boolean;
}

interface NamedRenderer {
  name: string;
}

/**
 * `//` stripping also cuts URLs in strings, so `RAW_RELAY` must read the verbatim window;
 * `HELPER_CALL` reads the stripped one.
 */
function stripComments(text: string): string {
  return text
    .split('\n')
    .map((l) => {
      const t = l.trimStart();
      if (t.startsWith('*') || t.startsWith('/*')) return '';
      return l.replace(/\/\/.*$/, '');
    })
    .join('\n');
}

function commandFiles(): string[] {
  return readdirSync(COMMANDS)
    .filter((f) => f.endsWith('.ts'))
    .sort();
}

function scanSource(text: string, file: string): Finding[] {
  const lines = text.split('\n');
  const found: Finding[] = [];
  for (const [i, line] of lines.entries()) {
    const bare = line.trimStart();
    if (bare.startsWith('//') || bare.startsWith('*') || bare.startsWith('/*')) continue;
    const ahead = lines.slice(i, i + LINES_AFTER + 1).join('\n');
    if (!/\bSTS\s+[A-Za-z$]/.test(line) || !STS_FAILURE_LINE.test(ahead)) continue;
    const window = lines.slice(Math.max(0, i - LINES_BEFORE), i + LINES_AFTER + 1).join('\n');
    const wide = lines
      .slice(Math.max(0, i - OWN_THROW_LINES_BEFORE), i + LINES_AFTER + 1)
      .join('\n');
    found.push({
      file,
      line: i + 1,
      code: stripComments(window),
      raw: window,
      wideCode: stripComments(wide),
      // Classify from the detection text: the guard window can contain a neighbour's 'STS
      // AssumeRole' argument.
      ownThrow: OWN_THROW_ANNOUNCE.test(ahead),
    });
  }
  return found;
}

function stsFailureRelays(file: string): Finding[] {
  return scanSource(readFileSync(join(COMMANDS, file), 'utf8'), file);
}

const RENDERER_DEF =
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/;

function captureBody(lines: string[], start: number): string | undefined {
  let depth = 0;
  let opened = false;
  const taken: string[] = [];
  for (let i = start; i < Math.min(lines.length, start + RENDERER_BODY_MAX_LINES); i++) {
    const l = lines[i]!;
    taken.push(l);
    for (const ch of l) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (opened && depth <= 0) return taken.join('\n');
    if (!opened && /;\s*$/.test(l)) return taken.join('\n');
  }
  return undefined;
}

function collectRenderersFromText(text: string): NamedRenderer[] {
  const lines = stripComments(text).split('\n');
  const out: NamedRenderer[] = [];
  for (const [i, line] of lines.entries()) {
    const m = RENDERER_DEF.exec(line);
    if (!m) continue;
    const name = m[1] ?? m[2]!;
    const body = captureBody(lines, i);
    if (body === undefined) continue;
    if (!HELPER_CALL.test(body)) continue;
    if (!OWN_THROW_GUARD.test(body) || !OWN_THROW_DETAIL.test(body)) continue;
    if (/\.warn\s*\(/.test(body)) continue;
    out.push({ name });
  }
  return out;
}

function callsRenderer(code: string, renderers: NamedRenderer[]): boolean {
  return renderers.some((r) =>
    new RegExp(`\\b${r.name.replace(/\$/g, '\\$')}\\s*\\(`).test(code)
  );
}

function isHelperGuarded(f: Finding, renderers: NamedRenderer[]): boolean {
  return HELPER_CALL.test(f.code) || callsRenderer(f.code, renderers);
}

function isOwnThrowGuarded(f: Finding, renderers: NamedRenderer[]): boolean {
  return (
    (OWN_THROW_GUARD.test(f.wideCode) && OWN_THROW_DETAIL.test(f.wideCode)) ||
    callsRenderer(f.wideCode, renderers)
  );
}

describe('#570 — a tenth STS relay site cannot be added unguarded', () => {
  const all = commandFiles().flatMap(stsFailureRelays);
  const renderers = commandFiles().flatMap((f) =>
    collectRenderersFromText(readFileSync(join(COMMANDS, f), 'utf8'))
  );

  it('finds the STS failure lines it is supposed to be guarding', () => {
    expect(all).toHaveLength(11);
    expect([...new Set(all.map((f) => f.file))].sort()).toEqual([
      'ecs-service-emulator.ts',
      'local-invoke-agentcore.ts',
      'local-invoke.ts',
      'local-run-task.ts',
      'local-start-api.ts',
    ]);
  });

  it('classifies exactly the four --assume-role relays as own-throw sites (issue #613)', () => {
    expect(
      all
        .filter((f) => f.ownThrow)
        .map((f) => f.file)
        .sort()
    ).toEqual([
      'local-invoke-agentcore.ts',
      'local-invoke-agentcore.ts',
      'local-invoke-agentcore.ts',
      'local-invoke.ts',
    ]);
  });

  it('recognizes exactly the named renderers the tree deliberately defines', () => {
    expect(renderers.map((r) => r.name)).toEqual(['assumeRoleDetail']);
  });

  it('routes every one of them through a describeAwsFailureForWarn CALL or a named renderer', () => {
    const unguarded = all.filter((f) => !isHelperGuarded(f, renderers));
    expect(
      unguarded.map((f) => `${f.file}:${f.line}`),
      'an STS failure warn that does not render its error through the shared policy'
    ).toEqual([]);
  });

  it('requires the own-throw branch at every site relaying a class cdk-local throws itself (issue #613)', () => {
    const missing = all.filter((f) => f.ownThrow && !isOwnThrowGuarded(f, renderers));
    expect(
      missing.map((f) => `${f.file}:${f.line}`),
      'an --assume-role relay missing the `err instanceof AssumeRoleFailure ? err.detail` branch'
    ).toEqual([]);
  });

  it('leaves none of them reading the raw error message', () => {
    const raw = all.filter((f) => RAW_RELAY.test(f.raw));
    expect(
      raw.map((f) => `${f.file}:${f.line}`),
      'an STS failure warn still reading err.message directly'
    ).toEqual([]);
  });

  it('proves the guard discriminates, on each evasion it closes', () => {
    const inline = [
      '      logger.warn(',
      "        `--assume-role: STS AssumeRole(${arn}) failed: ${err instanceof Error ? err.message : String(err)}. ` +",
      "          'Falling back.'",
    ].join('\n');
    expect(STS_FAILURE_LINE.test(inline.split('\n')[1]!)).toBe(true);
    expect(HELPER_CALL.test(stripComments(inline))).toBe(false);
    expect(RAW_RELAY.test(stripComments(inline))).toBe(true);

    const commentOnly = [
      '      // rendered via describeAwsFailureForWarn(err, ...)',
      "        `STS AssumeRole failed: ${(err as Error).message}`",
    ].join('\n');
    expect(HELPER_CALL.test(stripComments(commentOnly))).toBe(false);
    expect(RAW_RELAY.test(stripComments(commentOnly))).toBe(true);

    for (const spelling of [
      '`${error.message}`',
      '`${(err as any).message}`',
      '`${err?.message}`',
      '`${err!.message}`',
      '`${e.message}`',
      '`${(err as Error).name}`',
      '`${err.stack}`',
      '`${String(err)}`',
    ]) {
      expect(RAW_RELAY.test(spelling), `RAW_RELAY missed ${spelling}`).toBe(true);
    }

    const trailing =
      "        `STS AssumeRole failed: ${String(err)}`, // describeAwsFailureForWarn(err, 'x')";
    expect(HELPER_CALL.test(stripComments(trailing))).toBe(false);
    expect(RAW_RELAY.test(trailing)).toBe(true);

    const urlInString =
      '        `STS AssumeRole failed: ${describeAwsFailureForWarn(err, op)} (https://aws.amazon.com) raw=${err.message}`';
    expect(HELPER_CALL.test(stripComments(urlInString))).toBe(true);
    expect(RAW_RELAY.test(stripComments(urlInString))).toBe(false);
    expect(RAW_RELAY.test(urlInString), 'the verbatim window must still see it').toBe(true);

    const wrapped = ['      `... STS AssumeRole(${arn}) ` +', '        `failed: ${err.message}`'].join(
      '\n'
    );
    expect(STS_FAILURE_LINE.test(wrapped)).toBe(true);

    expect(
      STS_FAILURE_LINE.test('the cert lists DNS:localhost as SubjectAltName, will fail the check')
    ).toBe(false);

    const guarded = "        `STS GetCallerIdentity failed: ${describeAwsFailureForWarn(err, 'x')}`";
    expect(STS_FAILURE_LINE.test(guarded)).toBe(true);
    expect(HELPER_CALL.test(stripComments(guarded))).toBe(true);
    expect(RAW_RELAY.test(stripComments(guarded))).toBe(false);
  });

  it('proves the issue #613 additions discriminate, in both directions', () => {
    const defective = scanSource(
      [
        '      } catch (err) {',
        "        const reason = describeAwsFailureForWarn(err, 'STS AssumeRole');",
        '        logger.warn(',
        '          `--assume-role: STS AssumeRole(${arn}) failed: ${reason}. ` +',
        "            'Falling back.'",
        '        );',
        '      }',
      ].join('\n'),
      'x.ts'
    );
    expect(defective).toHaveLength(1);
    expect(defective[0]!.ownThrow).toBe(true);
    expect(isHelperGuarded(defective[0]!, [])).toBe(true);
    expect(isOwnThrowGuarded(defective[0]!, [])).toBe(false);

    const genuine = scanSource(
      [
        '      } catch (err) {',
        '        const reason =',
        '          err instanceof AssumeRoleFailure',
        '            ? err.detail',
        "            : describeAwsFailureForWarn(err, 'STS AssumeRole');",
        '        logger.warn(',
        '          `--assume-role: STS AssumeRole(${arn}) failed: ${reason}. ` +',
        "            'Falling back.'",
        '        );',
        '      }',
      ].join('\n'),
      'x.ts'
    );
    expect(genuine).toHaveLength(1);
    expect(genuine[0]!.ownThrow).toBe(true);
    expect(isHelperGuarded(genuine[0]!, [])).toBe(true);
    expect(isOwnThrowGuarded(genuine[0]!, [])).toBe(true);

    const gci = scanSource(
      [
        "        const detail = describeAwsFailureForWarn(err, 'STS GetCallerIdentity');",
        '        logger.warn(',
        '          `STS GetCallerIdentity failed: ${detail}. Falling back.`',
        '        );',
      ].join('\n'),
      'x.ts'
    );
    expect(gci).toHaveLength(1);
    expect(gci[0]!.ownThrow).toBe(false);
    expect(isHelperGuarded(gci[0]!, [])).toBe(true);

    const rendererSource = [
      'function assumeRoleDetail(err: unknown, op: string): string {',
      '  return err instanceof AssumeRoleFailure ? err.detail : describeAwsFailureForWarn(err, op);',
      '}',
    ].join('\n');
    const collected = collectRenderersFromText(rendererSource);
    expect(collected.map((r) => r.name)).toEqual(['assumeRoleDetail']);
    const delegating = scanSource(
      [
        "        const reason = assumeRoleDetail(err, 'STS AssumeRole');",
        '        logger.warn(',
        '          `--assume-role: STS AssumeRole(${arn}) failed: ${reason}. ` +',
        "            'Falling back.'",
        '        );',
      ].join('\n'),
      'x.ts'
    );
    expect(delegating).toHaveLength(1);
    expect(isHelperGuarded(delegating[0]!, collected)).toBe(true);
    expect(isOwnThrowGuarded(delegating[0]!, collected)).toBe(true);
    expect(isHelperGuarded(delegating[0]!, [])).toBe(false);
    expect(isOwnThrowGuarded(delegating[0]!, [])).toBe(false);

    expect(
      collectRenderersFromText(
        [
          'function assumeRoleDetail(err: unknown, op: string): string {',
          '  return err instanceof AssumeRoleFailure ? err.detail : String(err);',
          '}',
        ].join('\n')
      )
    ).toEqual([]);
    expect(
      collectRenderersFromText(
        [
          'function assumeRoleDetail(err: unknown, op: string): string {',
          '  return describeAwsFailureForWarn(err, op);',
          '}',
        ].join('\n')
      )
    ).toEqual([]);
    expect(
      collectRenderersFromText(
        [
          'function warnAssumeRoleFailure(err: unknown): void {',
          '  const d =',
          '    err instanceof AssumeRoleFailure ? err.detail : describeAwsFailureForWarn(err, "op");',
          '  logger.warn(`bad: ${d}`);',
          '}',
        ].join('\n')
      )
    ).toEqual([]);

    expect(
      collectRenderersFromText(
        [
          'const assumeRoleDetail = (err: unknown, op: string): string =>',
          '  err instanceof AssumeRoleFailure ? err.detail : describeAwsFailureForWarn(err, op);',
        ].join('\n')
      ).map((r) => r.name)
    ).toEqual(['assumeRoleDetail']);

    expect(
      collectRenderersFromText(
        [
          'function bigWorkflow(err: unknown): string {',
          ...Array.from({ length: 12 }, () => '  something();'),
          '  return err instanceof AssumeRoleFailure ? err.detail : describeAwsFailureForWarn(err, "op");',
          '}',
        ].join('\n')
      )
    ).toEqual([]);

    const commentVouch = scanSource(
      [
        "        // rendered via assumeRoleDetail(err, 'STS AssumeRole')",
        '        logger.warn(',
        '          `--assume-role: STS AssumeRole(${arn}) failed: ${String(err)}. ` +',
        "            'Falling back.'",
        '        );',
      ].join('\n'),
      'x.ts'
    );
    expect(commentVouch).toHaveLength(1);
    expect(isHelperGuarded(commentVouch[0]!, collected)).toBe(false);
    expect(isOwnThrowGuarded(commentVouch[0]!, collected)).toBe(false);
  });
});
