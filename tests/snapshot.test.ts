import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/core/init.js';
import { buildResume } from '../src/core/resume.js';
import { describeDryRun, syncProject } from '../src/core/sync.js';
import { cleanEnv, makeTempProject, readState, writeFiles } from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

const INIT_NOW = new Date('2026-12-20T07:00:00.000Z');
const SYNC_NOW = new Date('2026-12-20T09:30:00.000Z');
const RESUME_NOW = new Date('2026-12-21T08:00:00.000Z');

describe('deterministic snapshots (no network, no LLM, fixed clock)', () => {
  it('PROJECT.md, STATE.md, cost bill, dry-run plan and resume brief stay stable for a fixed fixture', async () => {
    const project = makeTempProject('pstate-snapshot-');
    cleanup.push(project.cleanup);
    const root = project.root;
    writeFiles(root, {
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({ name: 'snapshot-fixture', version: '1.0.0', description: 'Snapshot fixture app', main: 'src/auth/login.ts' }, null, 2),
      'README.md': '# Snapshot fixture\n\nA small login app used for deterministic snapshots.\n',
      'src/auth/README.md': '# Auth\n\nHandles login and logout for users. Exports: login, logout.\n',
      'src/auth/login.ts': [
        '/** Auth exports login and logout. */',
        'export function login(username: string, password: string): string { return username || password; }',
        'export function logout(): void {}',
        '',
      ].join('\n'),
      'src/ui/button.ts': 'export function Button(label: string): string { return label; }\n',
      'tests/auth.test.ts': "import { login } from '../src/auth/login';\ntest('login works', () => { expect(login('a', 'b')).toBeTruthy(); });\n",
    });

    const init = await initProject({
      cwd: root,
      goal: 'Deliver a correct login flow',
      current: 'Finish login error handling',
      done: 'npm test',
      noLlm: true,
      maxModules: 10,
      env: cleanEnv(),
      now: () => INIT_NOW,
    });
    expect(init.warnings).toEqual([]);

    const sync = await syncProject({ cwd: root, noLlm: true, env: cleanEnv(), now: () => SYNC_NOW });
    const dry = await syncProject({ cwd: root, noLlm: true, dryRun: true, env: cleanEnv(), now: () => SYNC_NOW });
    const resume = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });

    expect(init.billText).toMatchSnapshot('init bill');
    expect(sync.billText).toMatchSnapshot('no-change sync bill');
    expect(describeDryRun(dry)).toMatchSnapshot('dry-run plan');
    expect(readState(root, 'PROJECT.md')).toMatchSnapshot('PROJECT.md');
    expect(readState(root, 'STATE.md')).toMatchSnapshot('STATE.md');
    expect(resume.brief).toMatchSnapshot('resume brief');
    expect(resume.printPrompt).toMatchSnapshot('resume --print prompt');
  });
});
