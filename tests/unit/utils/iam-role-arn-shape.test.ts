import { describe, expect, it } from 'vite-plus/test';

import {
  IAM_ROLE_ARN_MAX_LENGTH,
  describeRejectedRoleArn,
  isIamRoleArn,
} from '../../../src/utils/role-arn.js';

const PARTITIONS = ['aws', 'aws-cn', 'aws-us-gov', 'aws-iso', 'aws-iso-b', 'aws-iso-e', 'aws-eusc'];

const ACCOUNTS = ['123456789012', '111', '0'];

const ROLE_TAILS = [
  'MyRole',
  'service-role/Foo',
  'aws-service-role/x.amazonaws.com/Bar',
  'cdk-hnb659fds-cfn-exec-role-123456789012-us-east-1',
  'My_Role+Tag=1,name.ext@example-x',
  'a',
];

const GENERATED_REJECTIONS = new Set<string>();

function generated(): string[] {
  const out: string[] = [];
  for (const partition of PARTITIONS) {
    for (const account of ACCOUNTS) {
      for (const tail of ROLE_TAILS) {
        out.push(`arn:${partition}:iam::${account}:role/${tail}`);
      }
    }
  }
  return out;
}

describe('isIamRoleArn — accepted population (cross-product, opt-out)', () => {
  const members = generated();

  it('generates the full cross-product (guards the guard)', () => {
    // Keep the literal count: a product of the array lengths shrinks with the arrays and cannot
    // fail.
    expect(members).toHaveLength(126);
    expect(PARTITIONS).toHaveLength(7);
    expect(ACCOUNTS).toHaveLength(3);
    expect(ROLE_TAILS).toHaveLength(6);
    expect(new Set(members).size).toBe(members.length);
  });

  it.each(members)('classifies %s', (value) => {
    expect(isIamRoleArn(value)).toBe(!GENERATED_REJECTIONS.has(value));
  });
});

const REJECTED: Array<[reason: string, value: string]> = [
  ['empty string', ''],
  ['a bare role name', 'MyRole'],
  ['no arn prefix at all', 'not-an-arn'],
  ['merely starts with arn: — the check this replaces', 'arn:anything-at-all'],
  ['merely starts with arn: and is long', `arn:${'x'.repeat(500)}`],
  ['a non-IAM service', 'arn:aws:lambda:us-east-1:123456789012:function:Fn'],
  ['an IAM ARN of the wrong resource type', 'arn:aws:iam::123456789012:user/foo'],
  ['an IAM ARN of the wrong resource type (policy)', 'arn:aws:iam::123456789012:policy/foo'],
  ['role prefix without a name', 'arn:aws:iam::123456789012:role/'],
  ['a region in the iam slot (IAM ARNs are global)', 'arn:aws:iam:us-east-1:123456789012:role/R'],
  ['a non-numeric account', 'arn:aws:iam::not-an-account:role/R'],
  ['a missing account', 'arn:aws:iam:::role/R'],
  ['leading whitespace', ' arn:aws:iam::123456789012:role/R'],
  ['trailing whitespace', 'arn:aws:iam::123456789012:role/R '],
  ['a space inside the role name', 'arn:aws:iam::123456789012:role/My Role'],
  ['a space inside the partition', 'arn:aw s:iam::123456789012:role/R'],
  ['an embedded newline and a forged second line', 'arn:aws:iam::1:role/R\nERROR: forged'],
  ['an embedded carriage return', 'arn:aws:iam::1:role/R\rERROR: forged'],
  ['a trailing NUL', 'arn:aws:iam::1:role/R\u0000'],
  ['a bidi override in the role name', 'arn:aws:iam::1:role/R\u202Eevil'],
  ['a non-ASCII role name', 'arn:aws:iam::1:role/R\u00F4le'],
  // 31 is the length of `arn:aws:iam::123456789012:role/`.
  [
    'one character over the ceiling',
    `arn:aws:iam::123456789012:role/${'A'.repeat(IAM_ROLE_ARN_MAX_LENGTH - 31 + 1)}`,
  ],
  ['far over the ceiling', `arn:aws:iam::123456789012:role/${'A'.repeat(100_000)}`],
];

describe('isIamRoleArn — rejected population', () => {
  it.each(REJECTED)('rejects %s', (_reason, value) => {
    expect(isIamRoleArn(value)).toBe(false);
  });

  it('accepts a value exactly AT the ceiling', () => {
    const prefix = 'arn:aws:iam::123456789012:role/';
    const atLimit = `${prefix}${'A'.repeat(IAM_ROLE_ARN_MAX_LENGTH - prefix.length)}`;
    expect(atLimit.length).toBe(IAM_ROLE_ARN_MAX_LENGTH);
    expect(isIamRoleArn(atLimit)).toBe(true);
  });

  it('uses the ceiling the receiving API documents', () => {
    expect(IAM_ROLE_ARN_MAX_LENGTH).toBe(2048);
  });
});

const NON_STRINGS: Array<[label: string, value: unknown]> = [
  ['undefined', undefined],
  ['null', null],
  ['a number', 42],
  ['a boolean', true],
  ['an object', {}],
  ['an array', ['arn:aws:iam::123456789012:role/R']],
  // eslint-disable-next-line no-new-wrappers
  ['a String object', new String('arn:aws:iam::123456789012:role/R')],
  ['a symbol', Symbol('arn:aws:iam::123456789012:role/R')],
  ['a function', () => 'arn:aws:iam::123456789012:role/R'],
  ['an object with a matching toString', { toString: () => 'arn:aws:iam::1:role/R' }],
  ['a null-prototype object', Object.create(null) as unknown],
];

describe('isIamRoleArn — non-string inputs', () => {
  it.each(NON_STRINGS)('rejects %s', (_label, value) => {
    expect(isIamRoleArn(value)).toBe(false);
  });
});

describe('isIamRoleArn — linearity', () => {
  const ADVERSARIAL = [
    `arn:${'a'.repeat(IAM_ROLE_ARN_MAX_LENGTH - 4)}`,
    `arn:${'a-'.repeat((IAM_ROLE_ARN_MAX_LENGTH - 4) / 2)}`,
    `arn:aws:iam::${'1'.repeat(IAM_ROLE_ARN_MAX_LENGTH - 13)}`,
    `arn:aws:iam::1:role/${'/'.repeat(IAM_ROLE_ARN_MAX_LENGTH - 20)}`,
    'arn:aws:iam::1:role'.repeat(107),
  ];

  it('the adversarial fixtures actually REACH the pattern', () => {
    for (const value of ADVERSARIAL) {
      expect(value.length).toBeLessThanOrEqual(IAM_ROLE_ARN_MAX_LENGTH);
    }
  });

  it('classifies adversarial near-misses in linear time', () => {
    const started = Date.now();
    for (let i = 0; i < 200; i++) {
      for (const value of ADVERSARIAL) isIamRoleArn(value);
    }
    // The time bound is deliberately loose so a slow CI box cannot flake it.
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('describeRejectedRoleArn', () => {
  it('shows a short rejected value verbatim, with its length', () => {
    expect(describeRejectedRoleArn('not-an-arn')).toBe('"not-an-arn" (10 characters)');
  });

  it('flattens control characters so a forged line cannot survive', () => {
    const described = describeRejectedRoleArn('arn:aws:iam::1:role/R\nERROR: forged');
    expect(described).not.toContain('\n');
    expect(described).toContain('ERROR: forged');
  });

  it('clamps an over-long value and names its true length', () => {
    const described = describeRejectedRoleArn('A'.repeat(5000));
    expect(described).toContain('(5000 characters)');
    expect(described.length).toBeLessThan(200);
    expect(described).toContain('...');
  });

  it('does not split a surrogate pair when clamping', () => {
    const described = describeRejectedRoleArn('\u{1F600}'.repeat(200));
    const LONE_SURROGATE =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(described).not.toMatch(LONE_SURROGATE);
    expect(described).toContain('(200 characters)');
  });

  it('the preview keeps the DISTINGUISHING tail of a realistic rejected ARN', () => {
    const name = 'MyStack-HandlerServiceRole1234ABCD-a1b2c3d4e5f6';
    const rejected = `arn:aws:iam::123456789012:role/${name} `;
    expect(isIamRoleArn(rejected)).toBe(false);
    const described = describeRejectedRoleArn(rejected);
    expect(described).toContain(name);
    expect(described).not.toContain('...');
    expect(described.length).toBeLessThan(400);
  });

  it('describes a non-string without interpolating it', () => {
    expect(describeRejectedRoleArn(42)).toBe('a non-string number value');
    expect(describeRejectedRoleArn(undefined)).toBe('a non-string undefined value');
    expect(describeRejectedRoleArn(null)).toBe('a non-string object value');
  });
});


/**
 * OLD_OPTIONS_REGEX is a frozen copy of the former `--assume-role` check; do not sync it with the
 * current predicate.
 */
const OLD_OPTIONS_REGEX = /^arn:[^:]+:iam::\d+:role\//;

describe('isIamRoleArn - differential vs the extracted origin/main predicate', () => {
  const COVERED_SPELLINGS = [
    'arn:aws:iam::123456789012:role/MyRole',
    'arn:aws:iam::123456789012:role/OtherRole',
    'arn:aws-cn:iam::123456789012:role/CnRole',
    'not-an-arn',
    'arn:aws:iam::123456789012:user/foo',
    'arn:aws:iam::111:role/Stack-AssumableExecRole-AAA',
    'arn:aws:iam::111:role/Stack-AgentRuntimeExecRole-AAA',
  ];

  it.each(COVERED_SPELLINGS)('agrees with the old regex on %s', (value) => {
    expect(isIamRoleArn(value)).toBe(OLD_OPTIONS_REGEX.test(value));
  });

  const TIGHTENINGS: Array<[what: string, value: string]> = [
    ['a forged second line after a well-formed prefix', 'arn:aws:iam::1:role/R\nERROR: forged'],
    ['a trailing NUL', 'arn:aws:iam::1:role/R\u0000'],
    ['a role prefix with no name after it', 'arn:aws:iam::123456789012:role/'],
    ['a space inside the partition', 'arn:a b:iam::1:role/R'],
    ['an unbounded value', `arn:aws:iam::1:role/${'A'.repeat(100_000)}`],
  ];

  it.each(TIGHTENINGS)('deliberately tightens (sample): %s', (_what, value) => {
    expect(OLD_OPTIONS_REGEX.test(value)).toBe(true);
    expect(isIamRoleArn(value)).toBe(false);
  });

  it('is a strict SUBSET of the old predicate — no input is newly accepted', () => {
    const corpus: unknown[] = [
      ...generated(),
      ...REJECTED.map(([, v]) => v),
      ...COVERED_SPELLINGS,
      ...TIGHTENINGS.map(([, v]) => v),
      ...NON_STRINGS.map(([, v]) => v),
    ];
    for (let code = 0; code < 256; code++) {
      const c = String.fromCharCode(code);
      corpus.push(
        `arn:aw${c}s:iam::123456789012:role/R`,
        `arn:aws:iam::12${c}34:role/R`,
        `arn:aws:iam::123456789012:role/R${c}`,
        `arn:aws:iam::123456789012:role/${c}R`,
        `${c}arn:aws:iam::123456789012:role/R`
      );
    }
    expect(corpus.length).toBeGreaterThan(1400);
    const newlyAccepted = corpus.filter(
      (v) => isIamRoleArn(v) && !(typeof v === 'string' && OLD_OPTIONS_REGEX.test(v))
    );
    expect(newlyAccepted).toEqual([]);
    const newlyRejected = corpus.filter(
      (v) => typeof v === 'string' && OLD_OPTIONS_REGEX.test(v) && !isIamRoleArn(v)
    );
    expect(newlyRejected.length).toBeGreaterThan(0);
  });
});
