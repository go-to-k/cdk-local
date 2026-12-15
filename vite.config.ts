import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ViteBuilder } from 'vite-plus';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};
// The test pool loads a native addon, so it is imported only when vitest runs
// this config (`VITEST` is set before the config loads). `vp build` and the
// npm release job never load it.
const testPool = process.env.VITEST
  ? (await import('vitest-pool-fastforks')).fastForks({
      fallback: process.env.GITHUB_ACTIONS ? 'error' : 'forks',
    })
  : undefined;
const sourceOnlyIgnorePatterns = ['**/*', '!src', '!src/**'];

const getVpCommand = (): string => {
  const localCommand = resolve(
    __dirname,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vp.cmd' : 'vp'
  );

  return existsSync(localCommand) ? localCommand : 'vp';
};

const isWatchBuild = (): boolean => process.argv.includes('--watch') || process.argv.includes('-w');

const runVpPack = (): void => {
  const result = spawnSync(getVpCommand(), ['pack', ...(isWatchBuild() ? ['--watch'] : [])], {
    cwd: __dirname,
    env: process.env,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }

  if (result.signal) {
    throw new Error(`vp pack was terminated by signal ${result.signal}`);
  }

  if (result.status !== 0) {
    throw new Error(`vp pack exited with code ${result.status ?? 1}`);
  }
};

const cdkLocalBuildPlugin: Plugin = {
  name: 'cdk-local:vp-build',
  async buildApp(builder: ViteBuilder) {
    runVpPack();

    for (const environment of Object.values(builder.environments)) {
      environment.isBuilt = true;
    }
  },
};

export default defineConfig({
  plugins: [cdkLocalBuildPlugin],

  staged: {
    '*': 'vp check --fix',
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },

  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    // Diagnostics for issue #402's "Worker exited unexpectedly" exit-1
    // variant: a forks worker exits non-zero AFTER all assertions pass, and
    // whether that races vitest's `emitUnexpectedExit` teardown decides
    // whether a green suite reports exit 1. Node's diagnostic report writes a
    // `report.*.json` (native + JS stack, open libuv handles) to cwd on a
    // fatal error or an uncaught exception, which CI dumps to the log on
    // failure (see `.github/workflows/ci.yml`). No overhead on a clean run.
    //
    // These MUST stay top-level: vitest 4 REMOVED `test.poolOptions` (it
    // warns `DEPRECATED \`test.poolOptions\` was removed in Vitest 4` and
    // ignores the block), so the `poolOptions.forks.execArgv` these lived in
    // until #402's root-cause pass never reached a worker at all — which is
    // why the CI dump step had been reporting "No Node diagnostic report
    // written" for every occurrence and the crash looked native when it was
    // an ordinary non-zero exit.
    //
    // `vitest-pool-fastforks` isolates each test file as `forks` does, but in
    // a fresh Node.js environment inside a REUSED child process instead of a
    // new process, so per-file startup is cheaper. It passes `execArgv` to
    // every child process, so the report flags above still arm (checked when
    // the pool was adopted: a test file under it sees them in `process.execArgv`).
    // It needs Node ^26.11 (`.node-version`); on an older Node it warns and
    // runs `forks`, so a contributor on Node 24 still gets a correct, slower
    // run. GitHub Actions refuses instead: a silent fallback there would lose
    // the speed-up with every check still green.
    pool: testPool,
    execArgv: ['--report-on-fatalerror', '--report-uncaught-exception'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.config.ts',
        '**/*.d.ts',
        'tests/**',
        'vite.config.ts',
      ],
    },
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    typecheck: {
      enabled: true,
      checker: 'tsc',
      tsconfig: './tsconfig.test.json',
      include: ['tests/**/*.test-d.ts', 'src/**/*.test-d.ts'],
    },
  },

  lint: {
    env: {
      node: true,
      es2022: true,
      vitest: true,
    },
    plugins: ['typescript', 'promise', 'vitest', 'eslint'],
    ignorePatterns: sourceOnlyIgnorePatterns,
    options: {
      typeAware: true,
      typeCheck: true,
    },
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      'no-console': 'off',
    },
  },

  fmt: {
    semi: true,
    trailingComma: 'es5',
    singleQuote: true,
    printWidth: 100,
    tabWidth: 2,
    useTabs: false,
    arrowParens: 'always',
    endOfLine: 'lf',
    sortPackageJson: false,
    ignorePatterns: sourceOnlyIgnorePatterns,
  },

  pack: {
    entry: {
      index: 'src/index.ts',
      internal: 'src/internal.ts',
      cli: 'src/cli/index.ts',
    },
    outDir: 'dist',
    platform: 'node',
    target: 'node22',
    format: 'esm',
    fixedExtension: false,
    dts: true,
    sourcemap: true,
    minify: false,
    // Package size, not behavior. The maps keep their mappings, so
    // `node --enable-source-maps` still reports `src/*.ts` line numbers; only
    // the embedded copy of every source file goes. JSDoc blocks are dropped
    // from the JS (legal and `@__PURE__`-style annotations stay). The emitted
    // tokens are unchanged, but a dropped block takes its lines with it, so
    // dist line numbers shift; source-mapped `src/*.ts` lines do not.
    outputOptions: {
      sourcemapExcludeSources: true,
      comments: { legal: true, annotation: true, jsdoc: false },
    },
    define: {
      __CDK_LOCAL_VERSION__: JSON.stringify(pkg.version),
    },
    deps: {
      neverBundle: [
        /^@aws-sdk\//,
        '@aws-cdk/toolkit-lib',
        'aws-cdk-lib',
        'constructs',
        'commander',
        'graphlib',
        'chokidar',
        'ws',
      ],
    },
  },

  run: {
    cache: {
      tasks: true,
    },
    tasks: {
      build: {
        command: 'vp build',
        cache: false,
      },
      dev: {
        command: 'vp pack --watch',
        cache: false,
      },
      check: {
        command: 'vp check',
      },
      test: {
        command: 'vp test run',
      },
      'test:watch': {
        command: 'vp test watch',
        cache: false,
      },
      'test:coverage': {
        command: 'vp test run --coverage',
        cache: false,
      },
      lint: {
        command: 'vp lint',
      },
      'lint:fix': {
        command: 'vp lint --fix',
        cache: false,
      },
      format: {
        command: 'vp fmt',
        cache: false,
      },
      'format:check': {
        command: 'vp fmt --check',
      },
      typecheck: {
        command: 'tsc --project tsconfig.json --noEmit',
      },
      verify: {
        // Kept in step with what `/check` runs (issue #630): `test:hooks` is
        // a SEPARATE task from `vp run test`, so an alias that stopped short
        // would hand back a green that never ran the shell hook suites.
        command: 'vp run check && vp run test && vp run test:hooks && vp run build',
        // `run.cache.tasks` is on, and an alias that REPLAYS is the same
        // false green one level up: a recorded exit code from before a
        // `.claude/hooks/**` edit would satisfy the very step added to catch
        // it. The links it chains keep their own caching.
        cache: false,
      },
      'test:hooks': {
        // Glob, not a hardcoded list: a new `.claude/hooks/*.test.sh` used to be
        // added and then never run by anything (go-to-k/cdk-local#542 review).
        // `tests/integration/_lib/*.test.sh` is in the same glob for the same
        // reason: the integ fixtures' shared shell helpers (go-to-k/cdk-local#582)
        // are bash, so they have no home under `tests/unit/**`, and a smoke test
        // nothing runs is a smoke test that rots.
        command:
          'for t in .claude/hooks/*.test.sh tests/integration/_lib/*.test.sh; do echo "== $t"; bash "$t" || exit 1; done',
        // Spawns throwaway git repos and a PATH-stubbed `gh`, so the result
        // depends on the hook script rather than on a tracked input set the
        // task runner can digest -- no caching.
        cache: false,
      },
      // `.codex/agents/*.toml` from the canonical `.claude/agents/*.md`; drift fails
      // tests/unit/scripts/codex-parity.test.ts.
      'gen:codex-agents': {
        command: 'node --experimental-strip-types scripts/gen-codex-agents.ts',
        cache: false,
      },
      // `src/local/credential-attributes.generated.ts` from cdkd's generated table
      // (go-to-k/cdk-local#1058); a hand edit fails tests/unit/local/credential-attributes.test.ts.
      'sync:credential-attributes': {
        command: 'node --experimental-strip-types scripts/sync-credential-attributes.ts',
        cache: false,
      },
      'runtime:smoke': {
        command: 'node dist/cli.js --version',
        dependsOn: ['build'],
        cache: false,
      },
    },
  },
});
