import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('release-please v0 fence', () => {
  it('bump-minor-pre-major keeps breaking changes below 1.0.0', () => {
    const config = JSON.parse(readFileSync(join(repoRoot, 'release-please-config.json'), 'utf8'));
    const pkg = config.packages?.['.'];
    expect(pkg).toBeDefined();
    expect(pkg['release-type']).toBe('node');
    expect(pkg['bump-minor-pre-major']).toBe(true);
  });

  it('release PR titles keep the chore(release) convention', () => {
    const config = JSON.parse(readFileSync(join(repoRoot, 'release-please-config.json'), 'utf8'));
    const pattern = config.packages?.['.']?.['pull-request-title-pattern'];
    expect(pattern).toMatch(/^chore\(release\): /);
    expect(pattern).toContain('${version}');
  });

  it('the tracked versions are still 0.x', () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, '.release-please-manifest.json'), 'utf8'),
    );
    expect(manifest['.']).toMatch(/^0\./);
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.version).toMatch(/^0\./);
  });

  /**
   * release-please inserts before the first `\n###? v?[0-9[]`: CHANGELOG.md needs a top title
   * block and H2 version headers.
   */
  it('release-please splices the next entry at the TOP of CHANGELOG.md', () => {
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    // Copy of release-please's version-header regex (`s` flag); re-check it when the action pin in
    // release.yml is bumped.
    const spliceAt = changelog.search(/\n###? v?[0-9[]/s);
    const firstHeaderAt = changelog.search(/^#{1,3} v?[0-9[]/m);
    expect(spliceAt, 'release-please found no insertion point at all').toBeGreaterThan(-1);
    expect(firstHeaderAt, 'CHANGELOG.md carries no version header').toBeGreaterThan(-1);
    expect(
      spliceAt + 1,
      'the next release would be spliced below the newest entry, not above it',
    ).toBe(firstHeaderAt);
  });

  it('every version header is the H2 form release-please emits', () => {
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    expect(
      changelog.match(/^# v?[0-9[].*$/gm) ?? [],
      'H1 version headers are invisible to release-please\'s `###?` search',
    ).toEqual([]);
    expect((changelog.match(/^## v?[0-9[].*$/gm) ?? []).length).toBeGreaterThan(240);
  });

  it('the publish job refuses a non-0 major before npm publish', () => {
    const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
    const publishJobIndex = workflow.indexOf('\n  publish:');
    expect(publishJobIndex, 'publish job missing from release.yml').toBeGreaterThan(-1);
    const afterHeader = workflow.slice(publishJobIndex + '\n  publish:'.length);
    const nextJobHeader = afterHeader.match(/\n  [\w-]+:\n/);
    const publishJob = nextJobHeader
      ? workflow.slice(
          publishJobIndex,
          publishJobIndex + '\n  publish:'.length + nextJobHeader.index!,
        )
      : workflow.slice(publishJobIndex);

    expect(
      publishJob,
      'publish job `if:` must gate on exactly release_created == true',
    ).toMatch(/^    if: \$\{\{ needs\.release-please\.outputs\.release_created == 'true' \}\}$/m);

    expect(publishJob, 'publish job must carry id-token: write').toMatch(
      /^      id-token: write$/m,
    );
    expect(publishJob, 'publish job must run in npm-publish').toMatch(
      /^    environment: npm-publish$/m,
    );
    expect(workflow, 'release-please job must expose its sha').toMatch(
      /^      sha: \$\{\{ steps\.release\.outputs\.sha \}\}$/m,
    );
    expect(publishJob, 'publish must check out the release sha').toMatch(
      /^          ref: \$\{\{ needs\.release-please\.outputs\.sha \}\}$/m,
    );
    expect(publishJob, 'tag-commit guard must refuse a mismatch').toMatch(
      /if \[ "\$tagged" != "\$SHA" \]; then\n +echo [^\n]*\n +exit 1\n +fi\n/,
    );

    // Bound each arm at its own terminator, or a neighbouring arm's `exit 1` can satisfy the
    // check.
    const pkgArm = publishJob.match(
      /if \[ "\$PKG_VERSION" != "\$VERSION" \]; then\n([^]*?)\n\s*fi\n/,
    );
    expect(pkgArm, 'PKG_VERSION mismatch arm missing').not.toBeNull();
    expect(pkgArm![1], 'PKG_VERSION mismatch arm must hard-fail').toContain('exit 1');

    const majorArm = publishJob.match(/if \[ "\$MAJOR" != "0" \]; then\n([^]*?)\n\s*fi\n/);
    expect(majorArm, 'MAJOR != 0 arm missing').not.toBeNull();
    expect(majorArm![1], 'MAJOR != 0 arm must hard-fail').toContain('exit 1');

    expect(publishJob).toContain('0.*)');
    const caseArm = publishJob.match(/\*\)\n([^]*?)\n\s*;;/);
    expect(caseArm, 'case default arm missing').not.toBeNull();
    expect(caseArm![1], 'case default arm must hard-fail').toContain('exit 1');

    // Staged, never a direct publish: the version must wait for a maintainer's 2FA approval.
    const publishIndex = publishJob.search(/^        run: npm stage publish$/m);
    expect(
      publishIndex,
      'no step whose run is exactly `npm stage publish` (a flag change must update this pin)',
    ).toBeGreaterThan(-1);
    expect(publishJob, 'a direct `npm publish` bypasses the staged approval').not.toMatch(
      /^\s+run: npm publish/m,
    );
    const guardIndex = publishJob.indexOf('"$MAJOR" != "0"');
    expect(guardIndex, 'v0 guard must run before npm publish').toBeLessThan(publishIndex);
  });

  it('the release-please action is pinned to a full commit sha', () => {
    const workflow = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
    expect(workflow).toMatch(/uses: googleapis\/release-please-action@[0-9a-f]{40}( |$)/m);
  });
});
