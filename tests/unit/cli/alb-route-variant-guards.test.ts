import { describe, expect, it } from 'vite-plus/test';
import { routeWithVariantGuards } from '../../../src/cli/commands/ecs-service-emulator.js';
import type { AlbPathRule } from '../../../src/local/alb-path-matcher.js';
import type { AuthCheck, RouteAction } from '../../../src/local/front-door-server.js';

const guard: AuthCheck = { realm: 'admin', check: async () => ({ allow: false }) };
const open: RouteAction = { kind: 'fixed-response', statusCode: 200, messageBody: 'open' };
const admin: RouteAction = { kind: 'fixed-response', statusCode: 200, messageBody: 'admin', auth: guard };
const rules: AlbPathRule<RouteAction>[] = [
  { priority: 1, pathPatterns: ['/admin', '/admin/*'], target: admin },
  { priority: 2, pathPatterns: ['/*'], target: open },
];

describe('routeWithVariantGuards', () => {
  it.each(['//admin', '/admin%2Fx', '/%61dmin', '/x/../admin', '//admin/panel'])(
    '%s takes the guarded rule auth',
    (path) => {
      expect(routeWithVariantGuards({ path }, rules, undefined)?.auth).toBe(guard);
    }
  );

  it('leaves a path no guarded rule matches in any spelling unguarded', () => {
    const r = routeWithVariantGuards({ path: '/public/x' }, rules, undefined);
    expect(r).toBe(open);
    expect(r?.auth).toBeUndefined();
  });

  it('keeps the own guard of a rule', () => {
    expect(routeWithVariantGuards({ path: '/admin' }, rules, undefined)).toBe(admin);
  });
});
