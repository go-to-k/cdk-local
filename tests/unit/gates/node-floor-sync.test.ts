import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import { parse as parseYaml } from 'yaml';

/**
 * FLOOR is deliberately not read from package.json, which is itself one of the files checked
 * against it.
 */

const FLOOR = '22.12.0';
const FLOOR_MAJOR = Number(FLOOR.split('.')[0]);
function shortOf(floor: string): string {
  const [major, minor] = floor.split('.');
  return minor === '0' ? major! : `${major}.${minor}`;
}
const FLOOR_SHORT = shortOf(FLOOR);
const FLOOR_SHORT_RE = FLOOR_SHORT.replace('.', String.raw`\.`);
const FLOOR_RE = FLOOR.replace(/\./g, String.raw`\.`);

const OLDEST_EVER_SHIPPED_MAJOR = 18;
function oldFloorSpellings(majors: ReadonlyArray<number>): ReadonlyArray<RegExp> {
  return majors.flatMap((m) => {
    const v = String.raw`v?${m}(?:\.\d+)*(?:\.x)?(?:\s+LTS)?`;
    return [
      String.raw`Node(?:\.js)?\s+${v}\s+(?:or|and)\s+(?:later|higher|newer|up)`,
      String.raw`Node(?:\.js)?\s+${v}\+`,
      String.raw`Node\s+${v}\s+runtime`,
      String.raw`Node\s+${v}\s+\(the\s+(?:runtime|exact\s+floor)`,
      String.raw`v${m}(?:\.\d+)*(?:\.x)?\x60?\s+or\s+(?:later|higher|newer|up)`,
      String.raw`(?:Node(?:\.js)?\**|engines)[\s\S]{0,40}>=\s?${v}(?!\d)`,
    ].map((src) => new RegExp(src));
  });
}
const OLD_FLOOR_SPELLINGS = oldFloorSpellings(
  Array.from(
    { length: FLOOR_MAJOR - OLDEST_EVER_SHIPPED_MAJOR },
    (_, i) => OLDEST_EVER_SHIPPED_MAJOR + i
  )
);

const DOCS_STATING_THE_FLOOR: ReadonlyArray<readonly [file: string, statement: RegExp]> = [
  ['README.md', new RegExp(String.raw`\*\*Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+later\*\*`)],
  ['CONTRIBUTING.md', new RegExp(String.raw`targets\s+\*\*Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+later\*\*`)],
  ['CONTRIBUTING.md', new RegExp(String.raw`on\s+Node\s+${FLOOR_SHORT_RE}\s+\(the\s+exact\s+floor\)`)],
  ['docs/getting-started.md', new RegExp(String.raw`\*\*Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+later\*\*`)],
  ['docs/getting-started.md', new RegExp(String.raw`\x60v${FLOOR_RE}\x60\s+or\s+higher`)],
  ['AGENTS.md', new RegExp(String.raw`engines\s+declares\s+\x60>=${FLOOR_RE}\x60`)],
];

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), 'utf8');
}

describe('the published Node.js floor is one number across every surface', () => {
  it('names a real major, and the derived spellings are non-vacuous', () => {
    expect(Number.isInteger(FLOOR_MAJOR)).toBe(true);
    expect(FLOOR_MAJOR).toBeGreaterThan(OLDEST_EVER_SHIPPED_MAJOR);
    expect(OLD_FLOOR_SPELLINGS.length).toBeGreaterThan(0);
    expect(shortOf('22.12.0')).toBe('22.12');
    expect(shortOf('24.0.0')).toBe('24');
    expect(DOCS_STATING_THE_FLOOR.map(([file]) => file)).toEqual([
      'README.md',
      'CONTRIBUTING.md',
      'CONTRIBUTING.md',
      'docs/getting-started.md',
      'docs/getting-started.md',
      'AGENTS.md',
    ]);
  });

  it('the retired-spelling generator fires on floor claims and not on notes about a version', () => {
    const patterns = oldFloorSpellings([20]);
    const fires = (text: string): boolean => patterns.some((p) => p.test(text));
    for (const claim of [
      'Node.js 20 or later',
      'Node 20+',
      'Node.js 20.19 and later',
      'Node.js 20.x or later',
      'Node.js v20 or later',
      'Node 20 LTS or later',
      'Node.js 20 or newer',
      'Node 20 or up',
      'Node.js 20+',
      'runs on v20.x or later',
      'must report `v20.19.0` or higher',
      'with a Node 20 runtime target',
      'on Node 20.19 (the exact floor) and 24',
      'engines >= 20.0.0',
      'engines\n  declares `>=20`',
    ]) {
      expect(fires(claim), `"${claim}" is a floor claim and must fire`).toBe(true);
    }
    for (const note of [
      'Node.js 20 is past end of life',
      'Node 20 or earlier is past end of life and no longer supported',
      'On Node 20 / 22 the runtime swallows it silently',
      'measured >= 2026-09-14',
      'across >= 200 fixtures',
      'the nodejs20.x Lambda runtime',
      'Docker >= 20.10 for --add-host',
    ]) {
      expect(fires(note), `"${note}" claims no floor and must not fire`).toBe(false);
    }
  });

  describe('the retired-spelling generator would catch every CURRENT floor sentence at the next bump', () => {
    for (const [doc, statement] of DOCS_STATING_THE_FLOOR) {
      it(`${doc}: ${statement}`, () => {
        const sentence = read(doc).match(statement)?.[0] ?? '';
        expect(sentence, `${doc} has no floor sentence to probe`).not.toBe('');
        expect(
          oldFloorSpellings([FLOOR_MAJOR]).some((p) => p.test(sentence)),
          `${doc}: "${sentence}" would survive the next bump`
        ).toBe(true);
      });
    }
  });

  it('package.json engines.node declares exactly >=FLOOR', () => {
    const pkg = JSON.parse(read('package.json')) as { engines?: { node?: string } };
    expect(pkg.engines?.node, 'package.json has no engines.node').toBeDefined();
    expect(pkg.engines?.node, 'package.json engines.node is not the floor').toBe(`>=${FLOOR}`);
  });

  it('vite.config.ts pack target is the floor major, declared exactly once', () => {
    const matches = [...read('vite.config.ts').matchAll(/target:\s*'node(\d+)'/g)];
    expect(
      matches.length,
      `expected exactly one \`target: 'node<N>'\` in vite.config.ts, found ${matches.length}`
    ).toBe(1);
    expect(Number(matches[0]![1])).toBe(FLOOR_MAJOR);
  });

  describe('.github/workflows/ci.yml', () => {
    const ci = () =>
      parseYaml(read('.github/workflows/ci.yml')) as {
        jobs?: Record<string, { strategy?: { matrix?: { 'node-version'?: unknown } } }>;
      };

    it('runtime-compat smoke-tests the EXACT floor first and nothing older', () => {
      const versions = ci().jobs?.['runtime-compat']?.strategy?.matrix?.['node-version'];
      expect(Array.isArray(versions), 'runtime-compat has no node-version matrix').toBe(true);
      const rows = versions as unknown[];
      // Do not coerce rows: YAML reads an unquoted 22.10 as the float 22.1.
      for (const row of rows) {
        expect(typeof row, `non-string matrix row ${String(row)}`).toBe('string');
        expect(row as string).toMatch(/^\d+(\.\d+)?$/);
      }
      expect(rows[0]).toBe(FLOOR_SHORT);
      const majors = rows.map((v) => Number((v as string).split('.')[0]));
      expect(Math.min(...majors)).toBe(FLOOR_MAJOR);
      expect(majors.every((m) => m >= FLOOR_MAJOR)).toBe(true);
      const devPinMajor = Number(read('.node-version').trim().split('.')[0]);
      expect(majors).toContain(devPinMajor);
    });

    it("ci-ok's worked example names an expanded job that exists", () => {
      const text = read('.github/workflows/ci.yml');
      expect(text).toContain(`runtime-compat (${FLOOR_SHORT})`);
      expect(text).not.toMatch(
        new RegExp(String.raw`runtime-compat \((?!${FLOOR_SHORT_RE}\))[\d.]+\)`)
      );
    });
  });

  describe('user-facing prose states the floor and nothing older', () => {
    for (const [doc, statement] of DOCS_STATING_THE_FLOOR) {
      it(`${doc} carries ${statement} and no older floor claim`, () => {
        const text = read(doc);
        expect(text, `${doc} no longer carries its floor statement ${statement}`).toMatch(
          statement
        );
        for (const old of OLD_FLOOR_SPELLINGS) {
          expect(text, `${doc} still says ${old}`).not.toMatch(old);
        }
      });
    }
  });
});
