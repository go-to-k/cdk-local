import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `process.arch` is the Node process's arch, not the Docker daemon's (Rosetta Node or a foreign
 * DOCKER_HOST differ).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INTEG_ROOT = path.join(REPO_ROOT, 'tests', 'integration');

/**
 * Emulated Lambda base images fault intermittently, so fixtures must declare the host
 * architecture.
 */
const HOST_ARCH_DECL =
  "const HOST_ARCHITECTURE = process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;";

const LAMBDA_CTORS = new Map<string, string>([
  ['new lambda.Function(', 'architecture: HOST_ARCHITECTURE'],
  ['new lambda.CfnFunction(', 'architectures: [HOST_ARCHITECTURE.name]'],
  ['new lambda.DockerImageFunction(', 'architecture: HOST_ARCHITECTURE'],
]);

/**
 * Not Lambdas with an architecture to set: `CfnWebFunction` is arm64-only and has no
 * `Architectures` property.
 */
const NON_LAMBDA_CTORS = new Set<string>(['new cloudfront.Function(', 'new CfnWebFunction(']);

const HOST_ARCHITECTURE_STACKS = [
  'tests/integration/local-from-cfn-stack-getatt/lib/getatt-stack.ts',
  'tests/integration/local-invoke-aws-emulator-mixed-state/lib/mixed-state-stack.ts',
  'tests/integration/local-start-api/lib/local-start-api-stack.ts',
  'tests/integration/local-start-api-websocket/lib/stack.ts',
  'tests/integration/local-invoke/lib/local-invoke-stack.ts',
  'tests/integration/local-invoke-stage/lib/local-invoke-stage-stack.ts',
  'tests/integration/local-invoke-assume-role/lib/local-invoke-assume-role-stack.ts',
  'tests/integration/local-invoke-layers/lib/local-invoke-layers-stack.ts',
  'tests/integration/local-invoke-python/lib/local-invoke-python-stack.ts',
  'tests/integration/local-invoke-ruby/lib/local-invoke-ruby-stack.ts',
  'tests/integration/local-invoke-java/lib/local-invoke-java-stack.ts',
  'tests/integration/local-invoke-dotnet/lib/local-invoke-dotnet-stack.ts',
  'tests/integration/local-invoke-buildkit/lib/local-invoke-buildkit-stack.ts',
  'tests/integration/local-invoke-container/lib/local-invoke-container-stack.ts',
  'tests/integration/local-invoke-from-cfn-stack/lib/local-invoke-from-cfn-stack-stack.ts',
  'tests/integration/local-invoke-from-cfn-stack-large-stack/lib/local-invoke-from-cfn-stack-large-stack-stack.ts',
  'tests/integration/local-invoke-from-cfn-stack-multi-stack/lib/consumer-stack.ts',
  'tests/integration/local-invoke-nested-stack-from-cfn-stack/lib/local-invoke-nested-stack-from-cfn-stack-stack.ts',
  'tests/integration/local-list/lib/local-list-stack.ts',
  'tests/integration/local-nested-stack/lib/local-nested-stack-stack.ts',
  'tests/integration/local-start-api-all-stacks/lib/stack-a.ts',
  'tests/integration/local-start-api-all-stacks/lib/stack-b.ts',
  'tests/integration/local-start-api-cognito-jwt/lib/local-start-api-cognito-jwt-stack.ts',
  'tests/integration/local-start-api-container/lib/local-start-api-container-stack.ts',
  'tests/integration/local-start-api-from-cfn-stack/lib/local-start-api-from-cfn-stack-stack.ts',
  'tests/integration/local-start-api-rest-v1-non-proxy/lib/local-start-api-rest-v1-non-proxy-stack.ts',
  'tests/integration/local-start-api-user-pool-authorizer/lib/local-start-api-user-pool-authorizer-stack.ts',
  'tests/integration/local-start-api-watch/lib/watch-stack.ts',
  'tests/integration/local-start-alb-lambda/lib/local-start-alb-lambda-stack.ts',
  'tests/integration/local-start-alb-websocket/lib/local-start-alb-websocket-stack.ts',
  'tests/integration/local-start-cloudfront-lambda-url/lib/local-start-cloudfront-lambda-url-stack.ts',
  'tests/integration/local-start-cloudfront-lambda-url-from-cfn-stack/lib/local-start-cloudfront-lambda-url-from-cfn-stack-stack.ts',
  'tests/integration/local-studio/lib/local-studio-stack.ts',
  'tests/integration/local-start-cloudfront-edge/lib/local-start-cloudfront-edge-stack.ts',
];

/**
 * Only for artifacts that dictate the arch: a prebuilt executable, or an image that cannot be
 * built for the host.
 */
const PINNED_STACKS = [
  {
    relPath: 'tests/integration/local-invoke-provided/lib/local-invoke-provided-stack.ts',
    pin: 'architecture: lambda.Architecture.X86_64',
    why:
      'its verify.sh cross-compiles the bootstrap with GOARCH=amd64, so the declared ' +
      'architecture must match the BINARY, not the host; converting it to ' +
      'HOST_ARCHITECTURE would hand an arm64 base image an amd64 executable and RIE ' +
      'would fail with `exec format error`',
  },
];

const NOT_YET_CONVERTED: string[] = [];

const NON_LAMBDA_ONLY = [
  'tests/integration/local-start-cloudfront/lib/local-start-cloudfront-stack.ts',
  'tests/integration/local-start-cloudfront-kvs-from-cfn-stack/lib/local-start-cloudfront-kvs-from-cfn-stack-stack.ts',
  'tests/integration/local-start-web-function/lib/local-start-web-function-stack.ts',
  'tests/integration/local-start-web-function-from-cfn/lib/local-start-web-function-from-cfn-stack.ts',
];

const ANY_FUNCTION_CTOR = /new\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)*[\w$]*Function\s*\(/g;

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        out += ch + (next ?? '');
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function normalizeCtor(spelling: string): string {
  return spelling.replace(/\s+/g, '').replace('new', 'new ');
}

function constructorCalls(source: string, needle: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start === -1) break;
    let depth = 0;
    let end = start + needle.length - 1;
    for (let i = start + needle.length - 1; i < source.length; i++) {
      const ch = source[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    calls.push(source.slice(start, end + 1));
    from = end + 1;
  }
  return calls;
}

function scanOwnProps(call: string): { text: string; index: number[] } {
  const text: string[] = [];
  const index: number[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = -1;

  for (let i = call.indexOf('('); i < call.length; i++) {
    const c = call[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '{' && depth === 1) {
      start = i;
      break;
    }
  }
  if (start === -1) return { text: '', index: [] };

  let d = 0;
  quote = null;
  for (let i = start; i < call.length; i++) {
    const c = call[i];
    if (quote) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      if (d === 1) {
        text.push(c);
        index.push(i);
      }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      if (d === 1) {
        text.push(c);
        index.push(i);
      }
      continue;
    }
    if (c === '{' || c === '(' || c === '[') {
      d++;
      if (d === 1) continue;
    } else if (c === '}' || c === ')' || c === ']') {
      d--;
      if (d === 0) break;
    }
    if (d === 1) {
      text.push(c);
      index.push(i);
    }
  }
  return { text: text.join(''), index };
}

function ownPropsText(call: string): string {
  return scanOwnProps(call).text;
}

function ownPropValue(call: string, key: string): string | undefined {
  const { text, index } = scanOwnProps(call);
  const m = new RegExp(`(^|[^\\w$])${key}\\s*:`).exec(text);
  if (!m) return undefined;
  const colonInText = m.index + m[0].length - 1;
  let i = index[colonInText] + 1;

  let depth = 0;
  let quote: string | null = null;
  let out = '';
  for (; i < call.length; i++) {
    const c = call[i];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += call[++i] ?? '';
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0) break;
    out += c;
  }
  return out.trim();
}

function normalizeValue(value: string): string {
  return value.replace(/\s+/g, '').replace(/,+(?=[\]}])/g, '');
}

function constructId(call: string): string {
  return /^new\s+[\w$.]*\(\s*[\w$.]+\s*,\s*'([^']+)'/.exec(call)?.[1] ?? call.slice(0, 80).trim();
}

const read = (relPath: string): string =>
  stripComments(readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));

function discoverFixtureSources(): string[] {
  const found: string[] = [];
  for (const fixture of readdirSync(INTEG_ROOT, { withFileTypes: true })) {
    if (!fixture.isDirectory()) continue;
    for (const sub of ['lib', 'bin']) {
      const dir = path.join(INTEG_ROOT, fixture.name, sub);
      let entries: string[];
      try {
        entries = readdirSync(dir, { recursive: true }) as string[];
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.endsWith('.ts')) continue;
        const abs = path.join(dir, entry);
        const rel = path.relative(REPO_ROOT, abs);
        if (rel.includes('node_modules') || rel.includes('cdk.out')) continue;
        const source = stripComments(readFileSync(abs, 'utf8'));
        if (new RegExp(ANY_FUNCTION_CTOR.source).test(source)) found.push(rel);
      }
    }
  }
  return found.sort();
}

describe('integ fixture Lambdas run at the host architecture (issues #560, #569)', () => {
  describe('bucket bookkeeping', () => {
    it('discovers every fixture that constructs a *Function( and accounts for it in exactly one bucket', () => {
      const discovered = discoverFixtureSources();
      const accounted = [
        ...HOST_ARCHITECTURE_STACKS,
        ...PINNED_STACKS.map((p) => p.relPath),
        ...NOT_YET_CONVERTED,
        ...NON_LAMBDA_ONLY,
      ].sort();

      expect(
        discovered,
        'fixture sources constructing a *Function( must be listed in exactly one of ' +
          'HOST_ARCHITECTURE_STACKS / PINNED_STACKS / NOT_YET_CONVERTED / NON_LAMBDA_ONLY. ' +
          'A NEW fixture declares the host architecture from the start (see ' +
          '.agents/skills/create-integ/SKILL.md) and goes in HOST_ARCHITECTURE_STACKS -- ' +
          'NOT_YET_CONVERTED is the #569 backlog, not a landing spot for new work. ' +
          'A path here that no longer exists should be deleted from its bucket'
      ).toEqual(accounted);
    });

    it('puts each path in only one bucket', () => {
      const all = [
        ...HOST_ARCHITECTURE_STACKS,
        ...PINNED_STACKS.map((p) => p.relPath),
        ...NOT_YET_CONVERTED,
        ...NON_LAMBDA_ONLY,
      ];
      const dupes = all.filter((p, i) => all.indexOf(p) !== i);
      expect(dupes, 'these paths appear in more than one bucket').toEqual([]);
    });

    it('recognizes every constructor spelling in EVERY fixture, not just the converted ones', () => {
      const offenders: string[] = [];
      for (const relPath of discoverFixtureSources()) {
        for (const m of read(relPath).matchAll(ANY_FUNCTION_CTOR)) {
          const spelling = normalizeCtor(m[0]);
          if (!LAMBDA_CTORS.has(spelling) && !NON_LAMBDA_CTORS.has(spelling)) {
            offenders.push(`${relPath}: ${spelling}`);
          }
        }
      }
      expect(
        offenders,
        'constructor spelling(s) this fence does not understand. Write the call as one of ' +
          `[${[...LAMBDA_CTORS.keys()].join(', ')}], or add it to NON_LAMBDA_CTORS if the ` +
          'construct genuinely is not a Lambda. Left unlisted, the architecture check ' +
          'would silently skip it once this fixture is converted'
      ).toEqual([]);
    });

    it('keeps the pinned list exactly the reviewed set', () => {
      expect(
        PINNED_STACKS.map((p) => p.relPath),
        'PINNED_STACKS exempts a fixture from declaring the host architecture. Adding one ' +
          'is a claim that its handler is a PREBUILT binary compiled for a specific ' +
          'architecture -- update this assertion in the same commit so it is reviewed'
      ).toEqual([
        'tests/integration/local-invoke-provided/lib/local-invoke-provided-stack.ts',
      ]);
    });

    it('keeps the non-Lambda allowlist exactly the reviewed set', () => {
      expect(
        [...NON_LAMBDA_CTORS],
        'NON_LAMBDA_CTORS silences the architecture check for a constructor entirely. ' +
          'Adding one is a deliberate claim that the construct is not a Lambda and has ' +
          'no architecture -- update this assertion in the same commit so it is reviewed'
      ).toEqual(['new cloudfront.Function(', 'new CfnWebFunction(']);

      const lambdaish = [...NON_LAMBDA_CTORS].filter((c) => c.includes('lambda.'));
      expect(
        lambdaish,
        'these entries name the lambda namespace, so they are Lambdas and DO take an architecture'
      ).toEqual([]);
    });
  });

  describe('the fence helpers themselves', () => {
    const wrap = (body: string) => `class S { constructor() {${body}} }`;

    it('does not let a commented-out property satisfy the architecture check', () => {
      const src = stripComments(
        wrap(`new lambda.Function(this, 'A', {
          runtime: R,
          // architecture: HOST_ARCHITECTURE,
        });`)
      );
      const [call] = constructorCalls(src, 'new lambda.Function(');
      expect(call.includes('architecture: HOST_ARCHITECTURE')).toBe(false);
    });

    const missingFor = (call: string, key: string, required: string): string => {
      const actual = ownPropValue(call, key);
      const nested = call.includes(required);
      const want = required.slice(required.indexOf(':') + 1).trim();
      if (actual === undefined) return nested ? 'NESTED' : 'MISSING';
      return normalizeValue(actual) === normalizeValue(want) ? 'OK' : 'WRONG_VALUE';
    };
    const L2 = 'architecture: HOST_ARCHITECTURE';

    it('classifies a correct declaration as OK', () => {
      expect(
        missingFor(`new lambda.Function(this, 'A', { runtime: R, ${L2}, timeout: T })`, 'architecture', L2)
      ).toBe('OK');
    });

    it('classifies a genuinely absent declaration as MISSING, not NESTED', () => {
      expect(missingFor(`new lambda.Function(this, 'A', { runtime: R })`, 'architecture', L2)).toBe(
        'MISSING'
      );
    });

    it('classifies a RELOCATED declaration as NESTED', () => {
      const call = `new lambda.DockerImageFunction(this, 'A', {
        code: DockerImageCode.fromImageAsset(d, { ${L2} }),
      })`;
      expect(missingFor(call, 'architecture', L2)).toBe('NESTED');
    });

    it('rejects a depth-1 key whose VALUE is wrong even when the right text is nested', () => {
      const call = `new lambda.DockerImageFunction(this, 'A', {
        architecture: undefined,
        code: DockerImageCode.fromImageAsset(d, { ${L2} }),
      })`;
      expect(missingFor(call, 'architecture', L2)).toBe('WRONG_VALUE');
    });

    it('rejects a depth-1 key holding an indirect value', () => {
      expect(
        missingFor(`new lambda.Function(this, 'A', { architecture: props.arch })`, 'architecture', L2)
      ).toBe('WRONG_VALUE');
    });

    it('accepts a hand-wrapped L1 array with a trailing comma', () => {
      const req = 'architectures: [HOST_ARCHITECTURE.name]';
      const call = `new lambda.CfnFunction(this, 'A', {
        runtime: 'ruby3.3',
        architectures: [
          HOST_ARCHITECTURE.name,
        ],
      })`;
      expect(missingFor(call, 'architectures', req)).toBe('OK');
    });

    it('accepts a reformatted L2 value and still rejects a different one', () => {
      const call = `new lambda.Function(this, 'A', {
        architecture:
          HOST_ARCHITECTURE,
      })`;
      expect(missingFor(call, 'architecture', L2)).toBe('OK');
      expect(
        missingFor(`new lambda.Function(this, 'A', { architecture: OTHER })`, 'architecture', L2)
      ).toBe('WRONG_VALUE');
    });

    it('accepts the L1 array value and rejects a wrong one', () => {
      const req = 'architectures: [HOST_ARCHITECTURE.name]';
      expect(
        missingFor(`new lambda.CfnFunction(this, 'A', { runtime: 'r', ${req} })`, 'architectures', req)
      ).toBe('OK');
      expect(
        missingFor(`new lambda.CfnFunction(this, 'A', { architectures: ['x86_64'] })`, 'architectures', req)
      ).toBe('WRONG_VALUE');
    });

    it('names a construct scoped to a VARIABLE, not just to `this`', () => {
      const call = `new lambda.Function(crProvider, 'framework-onEvent', { runtime: R })`;
      expect(constructId(call)).toBe('framework-onEvent');
    });

    it('names the construct itself, not a nested one, when the id is not single-quoted', () => {
      const call = 'new lambda.Function(this, "Quoted", { role: new iam.Role(scope, \'FnRole\') })';
      expect(constructId(call)).not.toBe('FnRole');
    });

    it('is not fooled by a template-literal construct id', () => {
      const call = 'new lambda.Function(this, `${id}Fn`, { runtime: R, ' + L2 + ' })';
      expect(missingFor(call, 'architecture', L2)).toBe('OK');
    });

    it('is not fooled by an UNBALANCED brace inside a string-valued property', () => {
      // The brace must stay unbalanced: a balanced pair passes even without quote awareness.
      const call = `new lambda.Function(this, 'A', { description: '{', ${L2} })`;
      expect(missingFor(call, 'architecture', L2)).toBe('OK');
    });

    it('is not fooled by an unbalanced paren inside a string-valued property', () => {
      const call = `new lambda.Function(this, 'A', { description: '(', ${L2} })`;
      expect(missingFor(call, 'architecture', L2)).toBe('OK');
    });

    it('ownPropsText returns only the construct\'s OWN properties, not nested ones', () => {
      const call = `new lambda.DockerImageFunction(this, 'A', {
        code: lambda.DockerImageCode.fromImageAsset(dir, {
          architecture: HOST_ARCHITECTURE,
          target: 'final',
        }),
        timeout: T,
      })`;
      const own = ownPropsText(call);
      expect(own).toContain('code:');
      expect(own).toContain('timeout:');
      expect(own).not.toContain('architecture:');
      expect(own).not.toContain('target:');
    });

    it('ownPropsText finds the props object of a WRAPPED call', () => {
      const call = `new lambda.Function(
        this,
        'Wrapped',
        {
          runtime: R,
          architecture: HOST_ARCHITECTURE,
        }
      )`;
      expect(ownPropsText(call)).toContain('architecture:');
    });

    it('ownPropsText keeps an array-valued own property visible by key', () => {
      const call = `new lambda.CfnFunction(this, 'A', {
        runtime: 'ruby3.3',
        architectures: [HOST_ARCHITECTURE.name],
      })`;
      const own = ownPropsText(call);
      expect(own).toMatch(/(^|[^\w$])architectures\s*:/);
      expect(own).not.toContain('HOST_ARCHITECTURE.name');
    });

    it('ownPropsText does not confuse the L1 and L2 keys', () => {
      const l2 = ownPropsText(`new lambda.Function(this, 'A', { architecture: X })`);
      const l1 = ownPropsText(`new lambda.CfnFunction(this, 'A', { architectures: [X] })`);
      expect(l2).toMatch(/(^|[^\w$])architecture\s*:/);
      expect(l1).not.toMatch(/(^|[^\w$])architecture\s*:/);
      expect(l1).toMatch(/(^|[^\w$])architectures\s*:/);
    });

    it('ownPropsText returns empty for a call with no props object', () => {
      expect(ownPropsText(`new lambda.Function(this, 'A')`)).toBe('');
    });

    it('keeps a `//` inside a string literal', () => {
      expect(stripComments(`const u = 'https://example.com/x';`)).toContain('https://example.com/x');
    });

    it('detects a spaced constructor spelling through the count cross-check', () => {
      const src = wrap(`new lambda . Function (this, 'A', {});`);
      const hits = [...src.matchAll(ANY_FUNCTION_CTOR)];
      expect(hits).toHaveLength(1);
      expect(normalizeCtor(hits[0][0])).toBe('new lambda.Function(');
      expect(constructorCalls(src, 'new lambda.Function(')).toHaveLength(0);
    });

    it('matches a deeper namespace than one segment', () => {
      const hits = [...wrap(`new cdk.aws_lambda.Function(this, 'A', {});`).matchAll(ANY_FUNCTION_CTOR)];
      expect(hits).toHaveLength(1);
      expect(LAMBDA_CTORS.has(normalizeCtor(hits[0][0]))).toBe(false);
    });

    it('delimits two sibling calls separately rather than swallowing the second', () => {
      const src = wrap(`new lambda.Function(this, 'A', { code: f(g(1)) });
        new lambda.Function(this, 'B', {});`);
      const calls = constructorCalls(src, 'new lambda.Function(');
      expect(calls).toHaveLength(2);
      expect(calls.map(constructId)).toEqual(['A', 'B']);
    });

    it('names a wrapped call by its construct id', () => {
      const src = wrap(`new lambda.Function(
        this,
        'Wrapped',
        { runtime: R }
      );`);
      expect(constructorCalls(src, 'new lambda.Function(').map(constructId)).toEqual(['Wrapped']);
    });

    it('treats the CloudFront Function spelling as a non-Lambda', () => {
      const hits = [...wrap(`new cloudfront.Function(this, 'F', {});`).matchAll(ANY_FUNCTION_CTOR)];
      const spelling = normalizeCtor(hits[0][0]);
      expect(LAMBDA_CTORS.has(spelling)).toBe(false);
      expect(NON_LAMBDA_CTORS.has(spelling)).toBe(true);
    });
  });

  describe('converted fixtures', () => {
    for (const relPath of HOST_ARCHITECTURE_STACKS) {
      describe(relPath, () => {
        it('derives HOST_ARCHITECTURE from process.arch, mapping arm64 -> ARM_64 and everything else -> X86_64', () => {
          const normalized = read(relPath).replace(/\s+/g, ' ');
          expect(
            normalized,
            `${relPath} must contain exactly this declaration (whitespace-insensitive):\n\n` +
              `    ${HOST_ARCH_DECL}\n\n` +
              'Hardcoding either architecture only moves the emulation to the other host.'
          ).toContain(HOST_ARCH_DECL);
        });

        it('defines its Lambdas only via constructor spellings this fence understands', () => {
          const source = read(relPath);
          const found = [...source.matchAll(ANY_FUNCTION_CTOR)].map((m) => normalizeCtor(m[0]));
          const unknown = found.filter(
            (spelling) => !LAMBDA_CTORS.has(spelling) && !NON_LAMBDA_CTORS.has(spelling)
          );

          expect(
            unknown,
            `${relPath}: constructor spelling(s) this fence does not understand. Write the ` +
              `call as one of [${[...LAMBDA_CTORS.keys()].join(', ')}]. Only add to ` +
              `NON_LAMBDA_CTORS if the construct genuinely is not a Lambda`
          ).toEqual([]);
          expect(found.length, `${relPath} should declare at least one Lambda`).toBeGreaterThan(0);
        });

        it('declares the host architecture on every Lambda construct', () => {
          const source = read(relPath);
          const seen: string[] = [];
          const missing: string[] = [];

          for (const [ctor, requiredProp] of LAMBDA_CTORS) {
            const colon = requiredProp.indexOf(':');
            expect(colon, `LAMBDA_CTORS value ${requiredProp} must be "key: value"`).toBeGreaterThan(0);
            const key = requiredProp.slice(0, colon);
            const wantValue = requiredProp.slice(colon + 1).trim();

            for (const call of constructorCalls(source, ctor)) {
              seen.push(call);
              const actual = ownPropValue(call, key);
              const nestedSomewhere = call.includes(requiredProp);

              if (actual === undefined) {
                missing.push(
                  nestedSomewhere
                    ? `${constructId(call)} (has \`${key}\`, but NESTED inside another ` +
                        `object or call rather than on the construct's own props -- move it out)`
                    : `${constructId(call)} (needs \`${requiredProp}\`)`
                );
              } else if (normalizeValue(actual) !== normalizeValue(wantValue)) {
                missing.push(
                  `${constructId(call)} (declares \`${key}: ${actual}\` on its own props, ` +
                    `but needs \`${requiredProp}\`` +
                    (nestedSomewhere
                      ? ` -- the correct declaration is NESTED one level in and CDK never sees it`
                      : '') +
                    `)`
                );
              }
            }
          }

          const regexHits = [...source.matchAll(ANY_FUNCTION_CTOR)].filter((m) =>
            LAMBDA_CTORS.has(normalizeCtor(m[0]))
          ).length;
          expect(
            seen.length,
            `${relPath}: this fence found ${regexHits} Lambda constructor(s) but could only ` +
              `delimit ${seen.length} of them, so some went unchecked. This normally means a ` +
              'call is written with spaces inside the constructor name -- write it as ' +
              '`new lambda.Function(` (no spaces before the paren)'
          ).toBe(regexHits);
          expect(seen.length, `${relPath} should declare at least one Lambda`).toBeGreaterThan(0);

          expect(
            missing,
            `${relPath}: these Lambda constructs are missing their architecture ` +
              `declaration, which reintroduces issue #560 (amd64 emulation on arm64 ` +
              `hosts) for them`
          ).toEqual([]);
        });

        it('never hardcodes an architecture, which would only move the emulation to the other host', () => {
          const normalized = read(relPath).replace(/\s+/g, ' ');
          const withoutDecl = normalized.replace(HOST_ARCH_DECL, '');
          const offenders =
            withoutDecl.match(/(?:[\w$]+\.)?Architecture\.(?:ARM_64|X86_64)/g) ?? [];

          expect(
            offenders,
            `${relPath}: hardcoded architecture(s) found outside the HOST_ARCHITECTURE ` +
              `declaration. Hardcoding ARM_64 makes an amd64 CI runner emulate; hardcoding ` +
              `X86_64 is the default that caused #560 on arm64 hosts. If this fixture ` +
              `genuinely must pin an architecture to match a prebuilt binary, move it to ` +
              `PINNED_STACKS instead`
          ).toEqual([]);
        });

        it('does not set Architectures through an escape hatch the fence cannot read', () => {
          const flat = read(relPath).replace(/\s+/g, ' ');
          const escapes = [
            /add(?:Property)?Override\s*\(\s*['"`]Architectures/i,
            /addPropertyDeletionOverride\s*\(\s*['"`]Architectures/i,
            /addDeletionOverride\s*\(\s*['"`]Architectures/i,
            /\.architectures\s*=/i,
          ]
            .filter((re) => re.test(flat))
            .map((re) => re.source);

          expect(
            escapes,
            `${relPath}: an Architectures override or direct assignment bypasses the ` +
              'declared architecture. Set it on the constructor instead'
          ).toEqual([]);
        });

        it('does not pin a foreign platform in its Dockerfile', () => {
          const fixtureDir = path.join(REPO_ROOT, relPath.split('/').slice(0, 3).join('/'));
          let dockerfiles: string[] = [];
          try {
            dockerfiles = (readdirSync(fixtureDir, { recursive: true }) as string[]).filter((f) =>
              path.basename(f).startsWith('Dockerfile')
            );
          } catch {
            dockerfiles = [];
          }
          const pinned = dockerfiles.filter((f) =>
            /^\s*FROM\s+--platform=/im.test(readFileSync(path.join(fixtureDir, f), 'utf8'))
          );
          expect(
            pinned,
            `${relPath}: these Dockerfiles pin a --platform, which overrides the host ` +
              'architecture this fixture declares and puts the container back under ' +
              'emulation. Either drop the pin, or move the fixture to PINNED_STACKS ' +
              'because its image genuinely cannot be built for the host'
          ).toEqual([]);
        });
      });
    }
  });

  describe('fixtures pinned to a prebuilt binary', () => {
    for (const { relPath, pin, why } of PINNED_STACKS) {
      describe(relPath, () => {
        it('pins the architecture on EVERY L2 Lambda construct, not just one', () => {
          const source = read(relPath);
          const calls = constructorCalls(source, 'new lambda.Function(');
          expect(
            calls.length,
            `${relPath} should declare at least one lambda.Function`
          ).toBeGreaterThan(0);

          const unpinned = calls
            .filter((call) => !call.includes(pin))
            .map((call) => constructId(call));
          expect(unpinned, `${relPath}: these constructs lost \`${pin}\`: ${why}`).toEqual([]);
        });

        it('leaves its L1 CfnFunctions undeclared so they default to the pinned arch', () => {
          const source = read(relPath);
          const wrong = constructorCalls(source, 'new lambda.CfnFunction(')
            .filter((call) => {
              const v = ownPropValue(call, 'architectures');
              return v !== undefined && !v.includes('x86_64');
            })
            .map(constructId);
          expect(
            wrong,
            `${relPath}: these L1 constructs declare a non-x86_64 architecture, which ` +
              `contradicts the fixture's pin: ${why}`
          ).toEqual([]);
        });

        it('is not converted to HOST_ARCHITECTURE', () => {
          expect(
            read(relPath).includes('HOST_ARCHITECTURE'),
            `${relPath} must NOT be converted: ${why}`
          ).toBe(false);
        });
      });
    }
  });

  describe('the #569 backlog', () => {
    it('is empty, so every fixture Lambda declares the host architecture (#569 complete)', () => {
      expect(
        NOT_YET_CONVERTED,
        'NOT_YET_CONVERTED is the #569 backlog and it reached zero. A path appearing here ' +
          'again means a fixture Lambda went back to defaulting to x86_64, which emulates ' +
          'on arm64 hosts. A NEW fixture declares the host architecture from the start ' +
          '(see .agents/skills/create-integ/SKILL.md) and belongs in ' +
          'HOST_ARCHITECTURE_STACKS -- do not park it here to make a failure go away'
      ).toEqual([]);
    });

    it('lists only genuinely unconverted sources while it is non-empty', () => {
      const wrong = NOT_YET_CONVERTED.filter((relPath) => read(relPath).includes('HOST_ARCHITECTURE'));
      expect(
        wrong,
        'these define HOST_ARCHITECTURE, so they belong in HOST_ARCHITECTURE_STACKS where ' +
          'the per-construct assertions apply -- move them up rather than leaving them here'
      ).toEqual([]);
    });
  });

  describe('fixtures whose only *Function( constructs are not Lambdas', () => {
    for (const relPath of NON_LAMBDA_ONLY) {
      it(`${relPath} constructs no Lambda`, () => {
        const source = read(relPath);
        const lambdaHits = [...source.matchAll(ANY_FUNCTION_CTOR)]
          .map((m) => normalizeCtor(m[0]))
          .filter((spelling) => LAMBDA_CTORS.has(spelling));
        expect(
          lambdaHits,
          `${relPath} now constructs a Lambda, so it must move to NOT_YET_CONVERTED or ` +
            'HOST_ARCHITECTURE_STACKS'
        ).toEqual([]);
      });
    }
  });
});
