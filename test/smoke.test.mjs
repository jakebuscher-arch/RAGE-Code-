import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { OfficeManager } from '../out/office/officeManager.js';
import { AIProvider } from '../out/infra/providers.js';
import { Logger } from '../out/infra/logger.js';
import { TOOLS, SEARCH_OUTPUT_CHAR_LIMIT } from '../out/office/tools.js';
import { runInvestigation } from '../out/investigate/droidrage.js';

async function makeTempDir(prefix) {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function readOnlyRunLog(logDir) {
  const entries = await fs.readdir(logDir);
  const runFile = entries.find((entry) => /^run_[^.]+\.json$/i.test(entry));
  assert.ok(runFile, 'expected a run log to be written');
  return JSON.parse(await fs.readFile(path.join(logDir, runFile), 'utf8'));
}

test('OfficeManager greeting path marks successful non-engineering runs as shipped', { concurrency: false }, async () => {
  const workspaceRoot = await makeTempDir('rage-office-');
  const logDir = path.join(workspaceRoot, 'logs');

  const originalCallStreaming = AIProvider.callStreaming;
  AIProvider.callStreaming = async () => 'Hello from the office manager.';

  try {
    const officeManager = new OfficeManager(undefined, { workspaceRoot, logDir });
    const response = await officeManager.handleUserMessage('hi');

    assert.equal(response, 'Hello from the office manager.');

    const runLog = await readOnlyRunLog(logDir);
    assert.equal(runLog.result, 'shipped');
    assert.deepEqual(runLog.files_changed, []);
  } finally {
    AIProvider.callStreaming = originalCallStreaming;
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('DroidRage survives captain, consolidation, and synthesis failures and still returns a fallback report', { concurrency: false }, async () => {
  const workspaceRoot = await makeTempDir('rage-droidrage-');
  const logDir = path.join(workspaceRoot, 'logs');
  await fs.mkdir(path.join(workspaceRoot, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(workspaceRoot, 'src', 'example.ts'),
    `export function explode() {\n  throw new Error('boom');\n}\n`
  );

  const originalCall = AIProvider.call;
  const originalCallWithTools = AIProvider.callWithTools;
  const attemptedCaptainModels = [];

  AIProvider.setLogger(new Logger(logDir));

  AIProvider.call = async (options) => {
    if (options.role === 'investigator-q2') {
      return 'The problem likely involves src/example.ts and explode().';
    }
    if (options.role === 'investigation-synthesis') {
      throw new Error(`synthesis unavailable for ${options.model}`);
    }
    return `stub response for ${options.role}`;
  };

  AIProvider.callWithTools = async (options) => {
    if (options.role === 'investigation-captain') {
      attemptedCaptainModels.push(options.model);
      throw new Error(`captain unavailable for ${options.model}`);
    }
    if (options.role === 'investigation-consolidation') {
      throw new Error(`consolidation unavailable for ${options.model}`);
    }
    if (String(options.role).startsWith('investigator-')) {
      return `Observed src/example.ts:1 during ${options.role}.`;
    }
    return `tool stub for ${options.role}`;
  };

  try {
    const report = await runInvestigation('Please investigate why explode() crashes.', workspaceRoot);

    assert.match(report, /## ROOT CAUSE/i);
    assert.match(report, /## EVIDENCE/i);
    assert.match(report, /src\/example\.ts/i);
    assert.ok(attemptedCaptainModels.length >= 2, 'expected captain fallback chain to try multiple models');
  } finally {
    AIProvider.call = originalCall;
    AIProvider.callWithTools = originalCallWithTools;
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('search-heavy tools ignore noisy directories and truncate broad grep output', { concurrency: false }, async () => {
  const workspaceRoot = await makeTempDir('rage-tools-');
  await fs.mkdir(path.join(workspaceRoot, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'logs'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'dist'), { recursive: true });

  await fs.writeFile(path.join(workspaceRoot, 'src', 'match-target.ts'), 'export const needle = 1;\n');
  await fs.writeFile(path.join(workspaceRoot, 'src', 'consumer.ts'), 'import { needle } from "./match-target.js";\nconsole.log(needle);\n');
  await fs.writeFile(path.join(workspaceRoot, 'node_modules', 'pkg', 'match-target.ts'), 'export const needle = 2;\n');
  await fs.writeFile(path.join(workspaceRoot, 'logs', 'match-target.ts'), 'needle from logs\n');
  await fs.writeFile(path.join(workspaceRoot, 'dist', 'match-target.ts'), 'needle from dist\n');
  const noisyLiteral = 'needle '.repeat(80).trim();
  await fs.writeFile(
    path.join(workspaceRoot, 'src', 'huge.ts'),
    Array.from({ length: 12000 }, (_, index) => `export const needle_${index} = "${noisyLiteral}";`).join('\n')
  );

  try {
    const fileMatches = await TOOLS.search_files.fn('match-target', workspaceRoot);
    assert.ok(fileMatches.some((entry) => entry.includes('src/match-target.ts')));
    assert.ok(!fileMatches.some((entry) => entry.includes('node_modules')));
    assert.ok(!fileMatches.some((entry) => entry.includes('/logs/')));
    assert.ok(!fileMatches.some((entry) => entry.includes('/dist/')));

    const grepResult = await TOOLS.grep_codebase.fn('needle', workspaceRoot);
    assert.match(grepResult, /src\/match-target\.ts/);
    assert.doesNotMatch(grepResult, /node_modules/);
    assert.doesNotMatch(grepResult, /\/logs\//);
    assert.doesNotMatch(grepResult, /\/dist\//);
    assert.ok(grepResult.length <= SEARCH_OUTPUT_CHAR_LIMIT + 200);
    assert.match(grepResult, /TRUNCATED/);

    const traceResult = await TOOLS.trace_imports.fn(path.join(workspaceRoot, 'src', 'match-target.ts'), workspaceRoot);
    assert.deepEqual(traceResult.imports, []);
    assert.ok(traceResult.importedBy.some((entry) => entry.includes('src/consumer.ts')));
    assert.ok(!traceResult.importedBy.some((entry) => entry.includes('node_modules')));
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});
