import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const INTEG_ROOT = join(import.meta.dirname, '../../tests/integration');

const CANONICAL_CAPTURE = `capture() {
  local out rc=0
  out="$("$@" 2>"\${CDKL_STDERR}")" || rc=$?
  if [ "\${rc}" -ne 0 ]; then
    echo "[verify] command exited \${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\\n' "\${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "\${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\\n' "\${out}" | tail -1
}
`;

const CANONICAL_CAPTURE_ALL = `capture_all() {
  local out rc=0
  out="$("$@" 2>"\${CDKL_STDERR}")" || rc=$?
  if [ "\${rc}" -ne 0 ]; then
    echo "[verify] command exited \${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\\n' "\${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "\${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\\n' "\${out}"
}
`;

const CANONICAL_INVOKE_CAPTURE = `invoke_capture() {
  # Run cdkl invoke and return the last JSON-looking line on stdout.
  # \`--no-pull\` skips docker pull (image already cached by step 1c) so the
  # repeat invocations are fast.
  #
  # The exit status is captured EXPLICITLY (issue #577). The old shape,
  #     \${CLI} invoke "$@" --no-pull 2>/dev/null | tail -1
  # aborted the WHOLE script at the caller's ASSIGNMENT when cdkl exited
  # non-zero: pipefail failed the pipeline, the command substitution failed,
  # and \`set -e\` killed the script BEFORE the grep, before the FAIL message
  # and before that branch's stderr re-run -- then the EXIT trap destroyed
  # the stack, taking the evidence with it. All the operator saw was
  # \`[verify] FAIL (exit 1) - attempting cdk destroy to clean up\`.
  #
  # Now a non-zero exit prints the status, the last stdout line and the
  # captured stderr, and emits NOTHING, so the assertion still runs and its
  # FAIL branch is actually reachable -- and a response that happened to
  # look right never passes a failed invoke (issue #733).
  local out rc=0
  out="$(\${CLI} invoke "$@" --no-pull 2>"\${CDKL_STDERR}")" || rc=$?
  if [ "\${rc}" -ne 0 ]; then
    echo "[verify] cdkl invoke exited \${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\\n' "\${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "\${CDKL_STDERR}" >&2
    return 0
  fi
  printf '%s\\n' "\${out}" | tail -1
}
`;

const CAPTURE_LIKE_DEFINITION = /^([A-Za-z_0-9]*capture[A-Za-z_0-9]*)\s*\(\)\s*\{/gim;

const CAPTURE_FIXTURES = [
  'local-invoke',
  'local-invoke-agentcore',
  'local-invoke-agentcore-froms3',
  'local-invoke-agentcore-froms3-from-cfn',
  'local-invoke-container',
  'local-invoke-dotnet',
  'local-invoke-java',
  'local-invoke-layers',
  'local-invoke-nested-stack-from-cfn-stack',
  'local-invoke-provided',
  'local-invoke-python',
  'local-invoke-ruby',
  'local-invoke-stage',
  'local-nested-stack',
].sort();

interface FlaggedCapture {
  line: number;
  body: string;
}

interface CaptureShapeClassification {
  setsPipefail: boolean;
  abortShapedCaptures: FlaggedCapture[];
  definesCapture: boolean;
  hasCanonicalCaptureBlock: boolean;
  callsCapture: boolean;
}

function openSubstitutions(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (depth === 0) {
      if (text[i] === '$' && text[i + 1] === '(') {
        depth = 1;
        i++;
      }
      continue;
    }
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
  }
  return depth;
}

const HEREDOC_OPENER = /(?<!<)<<-?(?!<)\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/;

function codeLines(content: string): Array<{ line: number; text: string }> {
  const raw = content.split('\n');
  const out: Array<{ line: number; text: string }> = [];
  const continues = (text: string) =>
    /(\\|\||&&)\s*$/.test(text) || openSubstitutions(text) > 0;
  const skipHeredoc = (at: number): number => {
    const here = HEREDOC_OPENER.exec(raw[at]!);
    if (!here) return at;
    const end = new RegExp(`^\\s*${here[1]}\\s*$`);
    const stop = raw.findIndex((l, k) => k > at && end.test(l));
    if (stop === -1) return at;
    for (let k = at + 1; k <= stop; k++) out.push({ line: k + 1, text: '' });
    return stop;
  };
  for (let i = 0; i < raw.length; i++) {
    const start = i;
    let text = raw[i]!;
    if (/^\s*#/.test(text)) {
      out.push({ line: start + 1, text: '' });
      continue;
    }
    i = skipHeredoc(i);
    while (continues(text) && i + 1 < raw.length) {
      i++;
      const next = raw[i]!;
      if (/^\s*#/.test(next)) {
        out.push({ line: i + 1, text: '' });
        continue;
      }
      text = /\\$/.test(text) ? text.replace(/\\$/, ' ') + next.trim() : `${text} ${next.trim()}`;
      i = skipHeredoc(i);
    }
    out.push({ line: start + 1, text });
  }
  return out.sort((x, y) => x.line - y.line);
}

function substitutionBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== '$' || text[i + 1] !== '(') continue;
    let depth = 1;
    let j = i + 2;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === '(') depth++;
      else if (text[j] === ')') depth--;
    }
    if (depth !== 0) continue;
    const body = text.slice(i + 2, j - 1);
    let masked = '';
    let d = 0;
    for (let k = 0; k < body.length; k++) {
      if (d === 0 && body[k] === '$' && body[k + 1] === '(') {
        d = 1;
        k++;
        masked += '__NESTED__';
        continue;
      }
      if (d > 0) {
        if (body[k] === '(') d++;
        else if (body[k] === ')') d--;
        continue;
      }
      masked += body[k];
    }
    bodies.push(masked);
  }
  return bodies;
}

const ABORT_SHAPE = /(?:2>\s*\/dev\/null|&>\s*\/dev\/null|2>&1\s*>\s*\/dev\/null)[\s\S]*?\|\s*(?:tail|head)\b(?![\s\S]*\|\|)/;

function classifyCaptureShape(content: string): CaptureShapeClassification {
  const lines = codeLines(content);
  const abortShapedCaptures: FlaggedCapture[] = [];
  let callsCapture = false;
  for (const { line, text } of lines) {
    for (const body of substitutionBodies(text)) {
      if (ABORT_SHAPE.test(body)) abortShapedCaptures.push({ line, body });
    }
    if (/(?:^|\$\(|[;|&]\s*)\s*(?:[A-Z0-9_]+=\S+\s+)*capture\s+\S/.test(text)) callsCapture = true;
  }
  return {
    setsPipefail: lines.some(({ text }) => /^\s*set\s+(?:-[a-zA-Z]*o|.*\s-o)\s+pipefail\b/.test(text)),
    abortShapedCaptures,
    definesCapture: /^capture\(\)\s*\{/m.test(content),
    hasCanonicalCaptureBlock: content.includes(CANONICAL_CAPTURE),
    callsCapture,
  };
}


function readFixtures() {
  return readdirSync(INTEG_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(INTEG_ROOT, e.name, 'verify.sh')))
    .map((e) => {
      const content = readFileSync(join(INTEG_ROOT, e.name, 'verify.sh'), 'utf8');
      return { name: e.name, content, ...classifyCaptureShape(content) };
    });
}

describe('classifyCaptureShape', () => {
  const PIPEFAIL = 'set -euo pipefail\nCDKL="node ../../../dist/cli.js"\n';

  it.each([
    ['the originating shape', 'RESULT_1=$(${CDKL} invoke Fn --no-pull 2>/dev/null | tail -1)'],
    ['spaced /dev/null', 'R=$(${CDKL} invoke Fn 2> /dev/null | tail -1)'],
    ['head as the line picker', 'R=$(${CDKL} invoke Fn 2>/dev/null | head -1)'],
    ['env-prefixed', 'R=$(AWS_REGION=x AWS_DEFAULT_REGION=x ${CDKL} invoke Fn 2>/dev/null | tail -1)'],
    ['inside an if condition (the retry-loop shape)', 'if out=$(${CLI} invoke "${args[@]}" 2>/dev/null | tail -1) && echo x; then :; fi'],
    ['&> /dev/null', 'R=$(${CDKL} invoke Fn &>/dev/null | tail -1)'],
    ['a second pipe stage before tail', 'R=$(${CDKL} invoke Fn 2>/dev/null | grep x | tail -1)'],
    ['the strict-idiom ordering, silenced then piped', 'R=$(${CDKL} invoke Fn 2>&1 >/dev/null | tail -1)'],
  ])('flags: %s', (_label, stmt) => {
    const c = classifyCaptureShape(`${PIPEFAIL}${stmt}\n`);
    expect(c.setsPipefail).toBe(true);
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([3]);
  });

  it.each([
    ['a pipe at the line end', 'R=$(${CDKL} invoke Fn 2>/dev/null |\n  tail -1)'],
    ['an open $( at the line end', 'R=$(\n  ${CDKL} invoke Fn 2>/dev/null | tail -1\n)'],
    ['a comment line inside the open substitution', 'R=$(${CDKL} invoke Fn 2>/dev/null |\n  # pick the response\n  tail -1)'],
  ])('flags a statement wrapped WITHOUT a backslash, at its first line: %s', (_label, stmt) => {
    const c = classifyCaptureShape(`${PIPEFAIL}${stmt}\necho after\n`);
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([3]);
  });

  it.each([
    ['&&', '[ -n "$X" ] &&\n  R=$(x 2>/dev/null | tail -1)\n'],
    ['||', '[ -n "$X" ] ||\n  R=$(x 2>/dev/null | tail -1)\n'],
    ['|', 'printf x |\n  R=$(x 2>/dev/null | tail -1)\n'],
  ])('attributes a statement joined after a `%s`-ending line to that line, not the next', (_op, body) => {
    // Assert the line number: the open-`$(` arm already joins a wrapped pipe, so only the line
    // exposes this arm.
    const c = classifyCaptureShape(`${PIPEFAIL}${body}`);
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([3]);
  });

  it('a heredoc opened on a CONTINUATION line inside an open $( is blanked where it starts', () => {
    const body = ['V="$(', "  python3 - <<'PY'", 'ls 2>/dev/null | tail -1', 'PY', ')"', 'R=$(x 2>/dev/null | tail -1)', ''].join('\n');
    expect(classifyCaptureShape(`${PIPEFAIL}${body}`).abortShapedCaptures.map((f) => f.line)).toEqual([8]);
  });

  it('a heredoc opened inside an open $( is blanked in place and the join resumes after its terminator', () => {
    const body = [
      `V="$(python3 - <<'PY'`,
      'print(1)',
      'PY',
      ')"',
      'R=$(x 2>/dev/null | tail -1)',
      `W="$(python3 - <<'PY'`,
      'print(2)',
      'PY',
      ')"',
      '',
    ].join('\n');
    expect(classifyCaptureShape(`${PIPEFAIL}${body}`).abortShapedCaptures.map((f) => f.line)).toEqual([7]);
    const inBody = `V="$(bash <<'SH'\nls 2>/dev/null | tail -1\nSH\n)"\n`;
    expect(classifyCaptureShape(`${PIPEFAIL}${inBody}`).abortShapedCaptures).toEqual([]);
  });

  it('flags a backslash-continued statement at its FIRST physical line', () => {
    const c = classifyCaptureShape(
      `${PIPEFAIL}R=$(AWS_ACCESS_KEY_ID=a \\\n  AWS_REGION=us-east-1 \\\n  \${CDKL} invoke-agentcore T --sigv4 2>/dev/null | tail -1)\n`,
    );
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([3]);
  });

  it.each([
    ['the capture form', 'R=$(capture ${CDKL} invoke Fn --no-pull)'],
    ['env-prefixed capture form', 'R=$(AWS_REGION=x capture ${CDKL} invoke Fn)'],
    ['stderr kept in a file (retry loop)', 'if out=$(${CLI} invoke "${args[@]}" 2>"${err}" | tail -1); then :; fi'],
    ['stderr merged into the capture', 'R=$(${CDKL} invoke Fn 2>&1 | tail -1)'],
    ['tail without a silenced stderr', 'R=$(${CDKL} invoke Fn | tail -1)'],
    ['silenced but no line picker', 'R=$(${CDKL} invoke Fn 2>/dev/null)'],
    ['the shape quoted in a comment line', '#     VAR=$(${CDKL} invoke ... 2>/dev/null | tail -1)'],
    ['the shape inside a heredoc body', 'cat <<EOF\nR=$(x 2>/dev/null | tail -1)\nEOF'],
    ['tail outside the substitution', 'R=$(${CDKL} invoke Fn 2>/dev/null); echo "$R" | tail -1'],
    ['a fallback after the picker (the caller checks the empty value -- #1120 class)', 'T=$(ls cdk.out/*.template.json 2>/dev/null | head -1 || true)'],
    ['the word capture in a banner is not a call', 'echo "==> Phase 2: capture + confirm the policy"'],
    ['a here-string is not a heredoc (the line AFTER it still counts)', 'read -r x <<< foo\necho ok'],
  ])('does not flag: %s', (_label, stmt) => {
    const c = classifyCaptureShape(`${PIPEFAIL}${stmt}\n`);
    expect(c.abortShapedCaptures).toEqual([]);
  });

  it('tells a capture CALL from the word in prose, env prefix included', () => {
    expect(classifyCaptureShape(`${PIPEFAIL}R=$(capture x)\n`).callsCapture).toBe(true);
    expect(classifyCaptureShape(`${PIPEFAIL}R=$(AWS_REGION=x capture x)\n`).callsCapture).toBe(true);
    expect(classifyCaptureShape(`${PIPEFAIL}echo "==> Phase 2: capture + confirm"\n`).callsCapture).toBe(false);
  });

  it.each([
    ['a bare-word here-string', 'read -r x <<< foo\nR=$(x 2>/dev/null | tail -1)\n'],
    ['a quoted here-string', "read -r x <<< 'foo'\nR=$(x 2>/dev/null | tail -1)\n"],
    ['a heredoc whose terminator never comes', 'echo "<<EOF"\nR=$(x 2>/dev/null | tail -1)\n'],
    // The word must reappear on its own line, or the unterminated-heredoc guard hides a broken
    // `<<<` exclusion.
    ['a here-string whose word later closes a would-be heredoc', 'for w in a; do\n  read -r x <<< done\n  R=$(x 2>/dev/null | tail -1)\ndone\n'],
  ])('does not blank the rest of the file after %s', (_label, body) => {
    const c = classifyCaptureShape(`${PIPEFAIL}${body}`);
    const expected = body.split('\n').findIndex((l) => l.includes('2>/dev/null')) + 3;
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([expected]);
  });

  it('attributes a nested substitution\'s redirections to the inner body only', () => {
    const c = classifyCaptureShape(`${PIPEFAIL}R=$(echo "$(x 2>/dev/null | tail -1)" | tr a b)\n`);
    expect(c.abortShapedCaptures).toHaveLength(1);
    expect(c.abortShapedCaptures[0]!.body).toBe('x 2>/dev/null | tail -1');
  });

  it('reads pipefail from any of its spellings, and its absence', () => {
    expect(classifyCaptureShape('set -euo pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -o pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -eu\nset -o pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -e -o pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -o errexit -o pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -eEuo pipefail\n').setsPipefail).toBe(true);
    expect(classifyCaptureShape('set -eu\n').setsPipefail).toBe(false);
    expect(classifyCaptureShape('# set -euo pipefail\n').setsPipefail).toBe(false);
  });

  it('recognizes the canonical block, a definition, and a call', () => {
    const c = classifyCaptureShape(`${PIPEFAIL}${CANONICAL_CAPTURE}R=$(capture true)\n`);
    expect(c.definesCapture).toBe(true);
    expect(c.hasCanonicalCaptureBlock).toBe(true);
    expect(c.callsCapture).toBe(true);
    const drifted = CANONICAL_CAPTURE.replace('tail -20', 'tail -10');
    const d = classifyCaptureShape(`${PIPEFAIL}${drifted}R=$(capture true)\n`);
    expect(d.definesCapture).toBe(true);
    expect(d.hasCanonicalCaptureBlock).toBe(false);
  });

  it('recognises a capture-like helper definition in any spelling (the sibling-definition fence)', () => {
    const names = (src: string) => [...src.matchAll(CAPTURE_LIKE_DEFINITION)].map((m) => m[1]);
    expect(names('capture() {\nmyCapture () {\nCapture(){\ncapture_all() {\n')).toEqual(['capture', 'myCapture', 'Capture', 'capture_all']);
    expect(names('echo "capture() {"\n  capture() {\n')).toEqual([]);
  });

  it('does not read the definition line as a call', () => {
    const c = classifyCaptureShape(`${PIPEFAIL}${CANONICAL_CAPTURE}`);
    expect(c.definesCapture).toBe(true);
    expect(c.callsCapture).toBe(false);
  });
});

describe('codeLines / substitutionBodies', () => {
  it('keeps the physical line count while blanking comments and heredoc bodies', () => {
    const lines = codeLines('a\n# c\ncat <<EOF\nbody\nEOF\nb \\\n  c\nd\n');
    expect(lines.map((l) => [l.line, l.text])).toEqual([
      [1, 'a'],
      [2, ''],
      [3, 'cat <<EOF'],
      [4, ''],
      [5, ''],
      [6, 'b  c'],
      [8, 'd'],
      [9, ''],
    ]);
  });

  it('balances parentheses through JMESPath calls', () => {
    expect(substitutionBodies('N=$(aws x --query "length(Items)" 2>/dev/null | tail -1)')).toEqual([
      'aws x --query "length(Items)" 2>/dev/null | tail -1',
    ]);
  });
});

describe('tree-wide (issue #733)', () => {
  const fixtures = readFixtures();

  it('sees the corpus (coverage floors)', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(55);
    expect(fixtures.filter((f) => f.setsPipefail).length).toBeGreaterThanOrEqual(55);
  });

  it('every verify.sh sets pipefail (the shape is out of scope without it, so none may slip out)', () => {
    expect(fixtures.filter((f) => !f.setsPipefail).map((f) => f.name)).toEqual([]);
  });

  it('no verify.sh under pipefail carries an abort-shaped capture', () => {
    const violations = fixtures
      .filter((f) => f.setsPipefail)
      .flatMap((f) => f.abortShapedCaptures.map((v) => `${f.name}/verify.sh:${v.line}: $(${v.body})`));
    expect(
      violations,
      'Under `set -euo pipefail`, `$(cmd 2>/dev/null | tail -1)` aborts the script at the assignment with no diagnostic. Use the `capture` helper (copy CANONICAL_CAPTURE from this file, with its trap-held CDKL_STDERR): `VAR=$(capture cmd ...)`. In a retry loop, route stderr to a file (`2>"${err}"`) and print its tail on the failure paths.',
    ).toEqual([]);
  });

  it('the capture-defining fixtures are exactly the pinned set, each carrying the canonical block byte-for-byte', () => {
    const defining = fixtures.filter((f) => f.definesCapture).map((f) => f.name).sort();
    expect(defining).toEqual(CAPTURE_FIXTURES);
    const drifted = fixtures.filter((f) => f.definesCapture && !f.hasCanonicalCaptureBlock).map((f) => f.name);
    expect(drifted, 'a fixture\'s capture() differs from CANONICAL_CAPTURE -- update the constant AND every copy together').toEqual([]);
  });

  it('the two sibling helpers carry the same failure contract, byte-identical to their constants', () => {
    const byName = new Map(fixtures.map((f) => [f.name, f.content]));
    expect(byName.get('local-invoke-agentcore')!.includes(CANONICAL_CAPTURE_ALL)).toBe(true);
    expect(byName.get('local-invoke-assume-role')!.includes(CANONICAL_INVOKE_CAPTURE)).toBe(true);
    for (const block of [CANONICAL_CAPTURE, CANONICAL_CAPTURE_ALL, CANONICAL_INVOKE_CAPTURE]) {
      expect(block).toContain('[verify] last stdout line:');
      expect(block).toContain('return 0');
      expect(block.indexOf('return 0')).toBeLessThan(block.lastIndexOf("printf '%s"));
    }
    const others = fixtures
      .flatMap((f) => [...f.content.matchAll(CAPTURE_LIKE_DEFINITION)].map((m) => `${f.name}:${m[1]}`))
      .filter((x) => !/:(capture|capture_all|invoke_capture)$/.test(x));
    expect(others).toEqual([]);
  });

  it('every fixture that calls capture defines it, and every one that defines it calls it', () => {
    expect(fixtures.filter((f) => f.callsCapture && !f.definesCapture).map((f) => f.name)).toEqual([]);
    expect(fixtures.filter((f) => f.definesCapture && !f.callsCapture).map((f) => f.name)).toEqual([]);
  });

  it('no heredoc opener line ends in a continuation (the scanner\'s stated assumption)', () => {
    const offenders = fixtures.flatMap((f) =>
      f.content
        .split('\n')
        .map((l, k) => [l, k + 1] as const)
        .filter(([l]) => !/^\s*#/.test(l) && HEREDOC_OPENER.test(l) && /(\\|\||&&)\s*$/.test(l))
        .map(([, k]) => `${f.name}/verify.sh:${k}`),
    );
    expect(offenders).toEqual([]);
  });

  it('every EXIT trap re-armed after CDKL_STDERR is created still removes it (the trap-held file has no per-call rm)', () => {
    const offenders: string[] = [];
    for (const f of fixtures.filter((x) => x.definesCapture || /invoke_capture\(\)/.test(x.content))) {
      const lines = f.content.split('\n');
      const created = lines.findIndex((l) => /^\s*CDKL_STDERR="\$\(mktemp\)"/.test(l));
      expect(created, `${f.name}: CDKL_STDERR is never created`).toBeGreaterThanOrEqual(0);
      const removers = new Set(
        [...f.content.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{([^\n]*\}\s*$|\n[\s\S]*?\n\})/gm)]
          .filter((m) => /rm -f[^\n]*\$\{CDKL_STDERR\}/.test(m[2]!))
          .map((m) => m[1]!),
      );
      let armed = 0;
      lines.forEach((l, k) => {
        if (k <= created || /^\s*#/.test(l) || !/^\s*trap\s+/.test(l) || !/\bEXIT\b/.test(l) || /^\s*trap\s+-\s/.test(l)) return;
        armed++;
        const ok = /\$\{CDKL_STDERR\}/.test(l) || [...removers].some((fn) => new RegExp(`\\b${fn}\\b`).test(l));
        if (!ok) offenders.push(`${f.name}/verify.sh:${k + 1}: ${l.trim()}`);
      });
      if (armed === 0) offenders.push(`${f.name}/verify.sh: no EXIT trap armed after CDKL_STDERR is created`);
    }
    expect(offenders).toEqual([]);
  });

  it('the canonical function is the one local-invoke/verify.sh carries (the constant tracks a real file)', () => {
    const real = readFileSync(join(INTEG_ROOT, 'local-invoke', 'verify.sh'), 'utf8');
    expect(real.includes(CANONICAL_CAPTURE)).toBe(true);
  });
});

describe('real-code probes (issue #733)', () => {
  it('re-introducing the shape into local-invoke/verify.sh is flagged at that line', () => {
    const real = readFileSync(join(INTEG_ROOT, 'local-invoke', 'verify.sh'), 'utf8');
    const fixed = 'RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --no-pull)';
    expect(real.split(fixed)).toHaveLength(2);
    const broken = real.replace(
      fixed,
      'RESULT_1=$(${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --no-pull 2>/dev/null | tail -1)',
    );
    const line = broken.slice(0, broken.indexOf('RESULT_1=$(')).split('\n').length;
    const c = classifyCaptureShape(broken);
    expect(c.abortShapedCaptures.map((f) => f.line)).toEqual([line]);
    expect(classifyCaptureShape(real).abortShapedCaptures).toEqual([]);
  });

  it('re-wrapping a real site across two lines without a backslash is still flagged', () => {
    const real = readFileSync(join(INTEG_ROOT, 'local-invoke', 'verify.sh'), 'utf8');
    const fixed = 'RESULT_1=$(capture ${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --no-pull)';
    const broken = real.replace(
      fixed,
      'RESULT_1=$(${CDKL} invoke CdkLocalInvokeFixture/EchoHandler --no-pull 2>/dev/null |\n  tail -1)',
    );
    const line = broken.slice(0, broken.indexOf('RESULT_1=$(')).split('\n').length;
    expect(classifyCaptureShape(broken).abortShapedCaptures.map((f) => f.line)).toEqual([line]);
  });

  it('re-introducing the retry-loop shape into local-invoke-from-cfn-stack/verify.sh is flagged', () => {
    const real = readFileSync(join(INTEG_ROOT, 'local-invoke-from-cfn-stack', 'verify.sh'), 'utf8');
    const fixed = 'if out=$(${CLI} invoke "${args[@]}" 2>"${err}" | tail -1) && \\';
    expect(real.split(fixed)).toHaveLength(2);
    const broken = real.replace(fixed, 'if out=$(${CLI} invoke "${args[@]}" 2>/dev/null | tail -1) && \\');
    const line = broken.slice(0, broken.indexOf(fixed.replace('2>"${err}"', '2>/dev/null'))).split('\n').length;
    expect(classifyCaptureShape(broken).abortShapedCaptures.map((f) => f.line)).toEqual([line]);
    expect(classifyCaptureShape(real).abortShapedCaptures).toEqual([]);
  });
});

describe('bash behavior (the convention itself, not the scanner)', () => {
  const STUB = 'stub() { echo "partial"; echo "boom: the real cause" >&2; return 7; }\n';
  const PRELUDE = 'CDKL_STDERR="$(mktemp)"\ntrap \'rm -f "${CDKL_STDERR}"\' EXIT\n';

  function runScript(body: string) {
    const dir = mkdtempSync(join(tmpdir(), 'cdkl-733-'));
    try {
      const script = join(dir, 'verify.sh');
      writeFileSync(script, `set -euo pipefail\n${STUB}${PRELUDE}${body}`);
      const r = spawnSync('bash', [script], { encoding: 'utf8' });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('the banned shape dies at the assignment with no diagnostic', () => {
    const r = runScript('R=$(stub 2>/dev/null | tail -1)\necho "reached assertion: [$R]"\n');
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('reached assertion');
    expect(r.stderr).not.toContain('boom');
  });

  it('capture reaches the assertion with the status, last stdout line and stderr tail in the log, and emits nothing', () => {
    const r = runScript(`${CANONICAL_CAPTURE}R=$(capture stub)\necho "reached assertion: [$R]"\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('reached assertion: []');
    expect(r.stderr).toContain('[verify] command exited 7: stub');
    expect(r.stderr).toContain('[verify] last stdout line: partial');
    expect(r.stderr).toContain('boom: the real cause');
  });

  it("a good-looking last line does NOT pass a failed invoke (the property the old shape had; #577's helper let it through)", () => {
    const r = runScript(
      `${CANONICAL_CAPTURE}bad() { echo '{"greeting":"hello"}'; echo "teardown failed" >&2; return 1; }\n` +
        'R=$(capture bad)\necho "$R" | grep -q \'"greeting":"hello"\' && echo PASSED || echo FAILED-AS-IT-SHOULD\n',
    );
    expect(r.stdout).toContain('FAILED-AS-IT-SHOULD');
    expect(r.stdout).not.toContain('PASSED');
    expect(r.stderr).toContain('last stdout line: {"greeting":"hello"}');
  });

  it('capture_all and invoke_capture keep the same contract', () => {
    const all = runScript(`${CANONICAL_CAPTURE_ALL}R=$(capture_all stub)\necho "got: [$R]"\n`);
    expect(all.stdout).toContain('got: []');
    expect(all.stderr).toContain('last stdout line: partial');
    const ok = runScript(`${CANONICAL_CAPTURE_ALL}two() { echo one; echo two; }\nR=$(capture_all two)\necho "got: [$R]"\n`);
    expect(ok.stdout).toContain('got: [one\ntwo]');
    const inv = runScript(`CLI=stubcli\nstubcli() { shift; stub; }\n${CANONICAL_INVOKE_CAPTURE}R=$(invoke_capture Fn)\necho "got: [$R]"\n`);
    expect(inv.stdout).toContain('got: []');
    expect(inv.stderr).toContain('cdkl invoke exited 7');
    expect(inv.stderr).toContain('last stdout line: partial');
  });

  it('on success capture emits the last stdout line and nothing on stderr', () => {
    const r = runScript(`${CANONICAL_CAPTURE}ok() { echo one; echo two; }\nR=$(capture ok)\necho "got: [$R]"\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('got: [two]');
    expect(r.stderr).toBe('');
  });

  it('an env prefix before capture reaches the command', () => {
    const r = runScript(`${CANONICAL_CAPTURE}show() { echo "region=\${AWS_REGION:-unset}"; }\nR=$(AWS_REGION=US-EAST-1 capture show)\necho "got: [$R]"\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('got: [region=US-EAST-1]');
  });
});
