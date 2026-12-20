import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { loadConfig } from './core/config.js';
import { PstateError, formatError } from './core/errors.js';
import { formatInitSummary, initProject } from './core/init.js';
import { readManifest } from './core/manifest.js';
import { statePaths } from './core/paths.js';
import { buildResume } from './core/resume.js';
import { summarizeProject } from './core/summarize.js';
import { describeDryRun, syncProject } from './core/sync.js';
import { startUiServer } from './core/uiServer.js';

export const PSTATE_VERSION = '0.2.0';

interface CliIO {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

function writeOut(io: CliIO, text: string): void {
  (io.stdout ?? process.stdout).write(text.endsWith('\n') ? text : `${text}\n`);
}

function writeErr(io: CliIO, text: string): void {
  (io.stderr ?? process.stderr).write(text.endsWith('\n') ? text : `${text}\n`);
}

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new PstateError(`Invalid ${flag} value "${raw}".`, `Pass a positive integer, e.g. ${flag} 10.`);
  }
  return value;
}

function isInteractive(io: CliIO): boolean {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  return Boolean(stdin.isTTY && (stdout as NodeJS.WriteStream).isTTY);
}

async function askQuestions(
  io: CliIO,
  questions: Array<{ key: string; prompt: string }>,
): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  if (!questions.length) return answers;
  const rl = readline.createInterface({ input: io.stdin ?? process.stdin, output: io.stdout ?? process.stdout });
  try {
    for (const q of questions) {
      const answer = (await rl.question(q.prompt)).trim();
      answers[q.key] = answer;
    }
  } finally {
    rl.close();
  }
  return answers;
}


function findWebAssetsDir(): string | null {
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'web'),
    path.resolve(process.cwd(), 'dist', 'web'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

export function buildProgram(io: CliIO = {}): Command {
  const program = new Command();
  program
    .name('pstate')
    .description('Incremental project-state sync for AI agents: pay for what is new, not for repo size.')
    .version(PSTATE_VERSION, '-V, --version', 'print version')
    .option('-C, --cwd <dir>', 'run as if pstate was started in <dir>')
    .showHelpAfterError('(run `pstate --help` for usage)')
    .configureOutput({
      writeOut: (str) => (io.stdout ?? process.stdout).write(str),
      writeErr: (str) => (io.stderr ?? process.stderr).write(str),
    })
    .exitOverride();

  const cwdOf = (command: Command): string => {
    const opts = command.optsWithGlobals<{ cwd?: string }>();
    return path.resolve(opts.cwd ?? process.cwd());
  };

  program
    .command('init')
    .description('scan the project, ask 3 questions, sample entry/churn modules and write .project-state/')
    .option('--goal <text>', 'project goal in one sentence')
    .option('--current <text>', 'what is currently being worked on')
    .option('--done <text>', 'how completion is verified (verification command)')
    .option('--budget <tokens>', 'upper bound for init LLM input tokens (default: 60000)')
    .option('--max-modules <n>', 'max hot modules to sample (default: 10)')
    .option('--no-llm', 'never call an LLM; use harvest or skeleton placeholders')
    .option('--no-ai', 'alias of --no-llm for init')
    .option('--force', 'rebuild existing state (history/ is preserved)')
    .action(async (opts, command) => {
      const root = cwdOf(command);
      const budget = parsePositiveInt(opts.budget, '--budget');
      const maxModules = parsePositiveInt(opts.maxModules, '--max-modules');
      const answers: { goal?: string; current?: string; done?: string } = {
        goal: opts.goal,
        current: opts.current,
        done: opts.done,
      };
      const missing: Array<{ key: 'goal' | 'current' | 'done'; prompt: string }> = [];
      if (answers.goal === undefined) missing.push({ key: 'goal', prompt: '1/3 项目目标（一句话）：' });
      if (answers.current === undefined) missing.push({ key: 'current', prompt: '2/3 当前在做什么：' });
      if (answers.done === undefined) missing.push({ key: 'done', prompt: '3/3 怎么算完成（验证命令）：' });

      if (missing.length && isInteractive(io)) {
        writeOut(io, 'pstate init 需要三个答案（直接回车使用默认值；之后可改 STATE.md / PROJECT.md）：');
        const picked = await askQuestions(io, missing);
        for (const q of missing) answers[q.key] = picked[q.key] ?? '';
      } else if (missing.length) {
        writeOut(
          io,
          'Note: non-interactive init; unanswered questions use defaults (pass --goal/--current/--done to set them).',
        );
      }

      const result = await initProject({
        cwd: root,
        goal: answers.goal,
        current: answers.current,
        done: answers.done,
        budget,
        maxModules,
        noLlm: opts.llm === false || opts.ai === false,
        force: Boolean(opts.force),
      });
      writeOut(io, formatInitSummary(result));
      for (const warning of result.warnings) writeErr(io, `Warning: ${warning}`);
    });

  program
    .command('sync')
    .description('incrementally sync project state (zero LLM calls when nothing changed)')
    .option('--dry-run', 'show which modules would be rebuilt and why; write nothing')
    .option('--no-llm', 'never call an LLM in this run (harvest still runs)')
    .action(async (opts, command) => {
      const root = cwdOf(command);
      const result = await syncProject({
        cwd: root,
        dryRun: Boolean(opts.dryRun),
        noLlm: opts.llm === false,
      });
      if (result.dryRun) {
        writeOut(io, describeDryRun(result));
        return;
      }
      writeOut(io, result.billText);
      for (const warning of result.warnings) writeErr(io, `Warning: ${warning}`);
      writeOut(io, `Next: pstate resume`);
    });

  program
    .command('summarize')
    .description('archive a checkpoint, reset the baseline, and optionally refresh summaries (manual only)')
    .option('--no-ai', 'mechanical archive + baseline reset only; never call an LLM')
    .option('--clear-next', 'confirm the next step is completed and clear it')
    .option('--clear-current', 'confirm the current task is completed and clear it')
    .option('--set-current <text>', 'replace current task text (empty string clears it)')
    .option('--set-next <text>', 'replace next step text (empty string clears it)')
    .action(async (opts, command) => {
      const root = cwdOf(command);
      let clearNext = Boolean(opts.clearNext);
      let clearCurrent = Boolean(opts.clearCurrent);
      const explicitTaskEdit =
        opts.clearNext || opts.clearCurrent || opts.setCurrent !== undefined || opts.setNext !== undefined;

      if (isInteractive(io) && !explicitTaskEdit) {
        const manifest = readManifest(statePaths(root, loadConfig(root)));
        if (manifest.task.next) {
          const answer = await askQuestions(io, [
            {
              key: 'clear',
              prompt: `下一步「${manifest.task.next}」已完成？归档后清除 [y/N]：`,
            },
          ]);
          if (/^(y|yes|是)$/i.test(answer.clear ?? '')) clearNext = true;
        } else if (manifest.task.current) {
          const answer = await askQuestions(io, [
            {
              key: 'clear',
              prompt: `当前任务「${manifest.task.current}」已完成？归档后清除 [y/N]：`,
            },
          ]);
          if (/^(y|yes|是)$/i.test(answer.clear ?? '')) clearCurrent = true;
        }
      }

      const result = await summarizeProject({
        cwd: root,
        noAi: opts.ai === false,
        clearNext,
        clearCurrent,
        newCurrent: opts.setCurrent === undefined ? undefined : String(opts.setCurrent),
        newNext: opts.setNext === undefined ? undefined : String(opts.setNext),
      });
      const calls = `${result.llmCalls} ${result.llmCalls === 1 ? 'call' : 'calls'}`;
      writeOut(io, `pstate summarize: archived checkpoint ${result.historyRelPath}`);
      writeOut(io, `LLM: ${calls}, ~${result.tokensUsed} tokens.`);
      if (result.cleared.length) writeOut(io, `Cleared: ${result.cleared.join(', ')}`);
      if (result.staleModules.length) writeOut(io, `Stale modules: ${result.staleModules.join(', ')}`);
      const target = result.baselineCommit ? `commit ${result.baselineCommit.slice(0, 7)}` : 'workspace snapshot';
      writeOut(io, `Baseline reset to current workspace (${target}).`);
      for (const warning of result.warnings) writeErr(io, `Warning: ${warning}`);
      if (result.staleModules.length) {
        writeErr(
          io,
          'Warning: summaries marked stale were NOT regenerated (mechanical reset). Run without --no-ai, or run `pstate sync` after changing those modules.',
        );
      }
      writeOut(io, 'Next: pstate resume');
    });

  program
    .command('resume')
    .description('print a <=300-line handoff brief (or a <=30-line generic agent prompt with --print)')
    .option('--print', 'print only the generic startup prompt (reading order + verification commands)')
    .action((opts, command) => {
      const root = cwdOf(command);
      const result = buildResume({ cwd: root });
      writeOut(io, opts.print ? result.printPrompt : result.brief);
    });

  program
    .command('ui')
    .description('start the local web console (127.0.0.1) for an interactive dashboard, sync, brief and history')
    .option('--port <port>', 'port to listen on (default 4318; 0 picks a free port)')
    .option('--no-open', 'do not open the browser automatically')
    .action(async (opts, command) => {
      const root = cwdOf(command);
      let port = 4318;
      if (opts.port !== undefined) {
        const parsed = Number(opts.port);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new PstateError(
            `Invalid --port value "${opts.port}".`,
            'Pass an integer between 0 and 65535, e.g. --port 4318.',
          );
        }
        port = parsed;
      }
      const assetsDir = findWebAssetsDir();
      if (!assetsDir) {
        throw new PstateError(
          'Web UI assets are missing.',
          'Run `npm run build` in the pstate source repo (or reinstall the package), then retry `pstate ui`.',
        );
      }
      const ui = await startUiServer({
        root,
        assetsDir,
        port,
        openBrowser: opts.open !== false,
      });
      writeOut(io, `pstate ui: ${ui.url}`);
      writeOut(io, `Project: ${root}`);
      writeOut(io, 'Local only (127.0.0.1). Press Ctrl+C to stop.');
    });

  return program;
}

export async function runCli(argv: string[], io: CliIO = {}): Promise<number> {
  const program = buildProgram(io);
  try {
    await program.parseAsync(argv, { from: 'node' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }
    writeErr(io, `pstate: ${formatError(error)}`);
    if (error instanceof PstateError) return error.exitCode;
    return 1;
  }
}

/* c8 ignore next 3 -- executed only when this file is run as the CLI entry */
if (process.argv[1] && /(?:^|[\\/])cli\.(?:js|ts)$/.test(process.argv[1])) {
  runCli(process.argv).then((code) => {
    process.exitCode = code;
  });
}
