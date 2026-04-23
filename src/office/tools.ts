import * as fs from 'fs/promises';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { runInvestigation } from '../investigate/droidrage.js';
import type { RunIndex } from '../infra/logger.js';

const execAsync = promisify(exec);
const EXEC_MAX_BUFFER = 8 * 1024 * 1024;
export const SEARCH_OUTPUT_CHAR_LIMIT = 120_000;
const SEARCH_RESULT_LIMIT = 200;
const GREP_MATCH_LIMIT_PER_FILE = 500;
export const SEARCH_EXCLUDED_DIRS = [
    'node_modules',
    '.git',
    'logs',
    'out',
    'dist',
    'build',
    'coverage',
    '.vscode-test',
    'backup_*'
] as const;
const SEARCH_EXCLUDED_FILES = ['*.vsix'] as const;
const TRACEABLE_SOURCE_GLOBS = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mts', '*.cts'] as const;

type LogDirResolver = () => string;
type WorkspaceRootResolver = () => string;
type RuntimeOptionsResolver = () => { allowWebSearch: boolean };

let logDirResolver: LogDirResolver | null = null;
let workspaceRootResolver: WorkspaceRootResolver | null = null;
let runtimeOptionsResolver: RuntimeOptionsResolver | null = null;

export function setLogDirResolver(resolver: LogDirResolver) {
    logDirResolver = resolver;
}

export function setWorkspaceRootResolver(resolver: WorkspaceRootResolver) {
    workspaceRootResolver = resolver;
}

export function setRuntimeOptionsResolver(resolver: RuntimeOptionsResolver) {
    runtimeOptionsResolver = resolver;
}

function resolveLogDir(logDir?: string) {
    const canonical = logDirResolver?.();
    if (canonical) {
        return path.isAbsolute(canonical) ? canonical : path.resolve(process.cwd(), canonical);
    }

    if (logDir && path.isAbsolute(logDir)) {
        return logDir;
    }

    return path.resolve(process.cwd(), logDir?.trim() || 'logs');
}

function resolveWorkspacePath(targetPath?: string) {
    const base = workspaceRootResolver?.() || process.cwd();
    const trimmed = targetPath?.trim();

    if (!trimmed || trimmed === '.') {
        return base;
    }

    return path.isAbsolute(trimmed) ? trimmed : path.resolve(base, trimmed);
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncateText(text: string, limit: number = SEARCH_OUTPUT_CHAR_LIMIT): string {
    if (text.length <= limit) {
        return text;
    }

    const omitted = text.length - limit;
    return `${text.slice(0, limit)}\n...[TRUNCATED ${omitted} chars omitted. Narrow the query or read specific files.]...`;
}

function truncateList(items: string[], limit: number = SEARCH_RESULT_LIMIT): string[] {
    if (items.length <= limit) {
        return items;
    }

    const omitted = items.length - limit;
    return [
        ...items.slice(0, limit),
        `...[TRUNCATED ${omitted} more results. Narrow the query.]...`
    ];
}

async function execBuffered(command: string, cwd: string, options: { timeout?: number } = {}) {
    return await execAsync(command, {
        cwd,
        timeout: options.timeout,
        maxBuffer: EXEC_MAX_BUFFER
    });
}

function isNoMatchExecError(error: any): boolean {
    return Number(error?.code) === 1;
}

function buildGrepExclusionFlags() {
    return [
        ...SEARCH_EXCLUDED_DIRS.map(dir => `--exclude-dir=${shellQuote(dir)}`),
        ...SEARCH_EXCLUDED_FILES.map(file => `--exclude=${shellQuote(file)}`)
    ].join(' ');
}

function buildSourceIncludeFlags() {
    return TRACEABLE_SOURCE_GLOBS.map(glob => `--include=${shellQuote(glob)}`).join(' ');
}

function buildFindPruneExpression() {
    return SEARCH_EXCLUDED_DIRS
        .map(dir => `-name ${shellQuote(dir)}`)
        .join(' -o ');
}

function buildSearchFilesCommand(query: string) {
    return `find . \\( -type d \\( ${buildFindPruneExpression()} \\) -prune \\) -o -type f -iname ${shellQuote(`*${query}*`)} -print`;
}

function buildGrepCommand(pattern: string) {
    return `grep -rnI -m ${GREP_MATCH_LIMIT_PER_FILE} ${buildGrepExclusionFlags()} -e ${shellQuote(pattern)} .`;
}

function buildFindSymbolCommand(symbolName: string) {
    const escapedSymbol = escapeRegex(symbolName);
    const pattern = `\\b(function|class|type|const|let|var|interface|enum)\\s+${escapedSymbol}\\b|export\\s+\\{[^}]*\\b${escapedSymbol}\\b`;
    return `grep -rnE -m ${GREP_MATCH_LIMIT_PER_FILE} ${buildGrepExclusionFlags()} ${buildSourceIncludeFlags()} -e ${shellQuote(pattern)} .`;
}

function normalizeImportPath(importPath: string) {
    return importPath.replace(/\\/g, '/');
}

function buildReverseImportPattern(resolvedFilePath: string, rootDir: string) {
    const relativePath = normalizeImportPath(path.relative(rootDir, resolvedFilePath));
    const withoutExtension = relativePath.replace(/\.[^.]+$/, '');
    const basename = path.basename(withoutExtension);
    const candidates = Array.from(new Set([
        withoutExtension,
        withoutExtension.replace(/^src\//, ''),
        basename
    ].filter(Boolean)));
    const candidatePattern = candidates
        .sort((a, b) => b.length - a.length)
        .map(candidate => escapeRegex(candidate))
        .join('|');

    return `(?:from\\s+['"]|import\\s+['"]|require\\(\\s*['"])[^'"\\n]*(?:${candidatePattern})(?:/index)?(?:\\.[A-Za-z0-9]+)?['"]`;
}

function parseImportsFromContent(content: string): string[] {
    const importRegex = /import\s+[\s\S]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
    const imports: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = importRegex.exec(content)) !== null) {
        const value = match[1] || match[2] || match[3];
        if (value) {
            imports.push(value);
        }
    }
    return truncateList(Array.from(new Set(imports)), 100);
}

export const TOOLS = {
    read_file: {
        fn: async (filePath: string) => await fs.readFile(resolveWorkspacePath(filePath), 'utf-8'),
        description: 'Read the full content of a file.',
        parameters: { filePath: 'Relative path to file' }
    },
    list_directory: {
        fn: async (dirPath: string) => {
            const resolvedDir = resolveWorkspacePath(dirPath);
            const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
            return entries.map(e => ({ name: e.name, isDirectory: e.isDirectory(), path: path.join(resolvedDir, e.name) }));
        },
        description: 'List contents of a directory.',
        parameters: { dirPath: 'Path to directory' }
    },
    search_files: {
        fn: async (query: string, rootDir: string) => {
            const resolvedRoot = resolveWorkspacePath(rootDir);
            const { stdout } = await execBuffered(buildSearchFilesCommand(query), resolvedRoot);
            return truncateList(stdout.split('\n').filter(Boolean));
        },
        description: 'Search for files by name snippet.',
        parameters: { query: 'File name part', rootDir: 'Root directory to search in' }
    },
    grep_codebase: {
        fn: async (pattern: string, rootDir: string) => {
            try {
                const { stdout } = await execBuffered(buildGrepCommand(pattern), resolveWorkspacePath(rootDir));
                return truncateText(stdout);
            } catch (e: any) {
                if (typeof e?.stdout === 'string' && e.stdout) {
                    return truncateText(e.stdout);
                }
                if (isNoMatchExecError(e)) {
                    return '';
                }
                return `Error searching codebase: ${e.message}`;
            }
        },
        description: 'Search for text patterns inside files (grep).',
        parameters: { pattern: 'Regex or string to find', rootDir: 'Project root' }
    },
    run_command: {
        fn: async (cmd: string, cwd: string, background: string | boolean = 'false', timeout: number = 30000) => {
            const resolvedCwd = resolveWorkspacePath(cwd);
            const bg = background === 'true' || background === true;
            if (bg) {
                const logFile = `/tmp/rage-proc-${Date.now()}.log`;
                exec(`${cmd} > ${logFile} 2>&1 &`, { cwd: resolvedCwd });
                return { stdout: `Process started. Logs: ${logFile}`, logFile };
            }
            try {
                const { stdout, stderr } = await execBuffered(cmd, resolvedCwd, { timeout });
                return {
                    stdout: truncateText(stdout, SEARCH_OUTPUT_CHAR_LIMIT),
                    stderr: truncateText(stderr, SEARCH_OUTPUT_CHAR_LIMIT)
                };
            } catch (err: any) {
                return {
                    stdout: truncateText(err.stdout || '', SEARCH_OUTPUT_CHAR_LIMIT),
                    stderr: truncateText(err.stderr || err.message, SEARCH_OUTPUT_CHAR_LIMIT)
                };
            }
        },
        description: 'Run any shell command — unrestricted bash. Use for anything your other tools don\'t cover: curl, tail, lsof, diff, test runners, git, docker, etc. Set background=true for servers; output goes to the returned logFile path.',
        parameters: {
            cmd: 'The full shell command',
            cwd: 'Working directory',
            background: 'true for long-running processes (default: false)',
            timeout: 'Timeout in ms for foreground commands (default: 30000)'
        }
    },
    write_file: {
        fn: async (filePath: string, content: string) => {
            const resolvedFilePath = resolveWorkspacePath(filePath);
            await fs.mkdir(path.dirname(resolvedFilePath), { recursive: true });
            await fs.writeFile(resolvedFilePath, content, 'utf-8');
            return `Successfully wrote to ${resolvedFilePath}`;
        },
        description: 'Create or overwrite a file with specific content.',
        parameters: { filePath: 'Relative path', content: 'Full file content' }
    },
    find_symbol: {
        fn: async (symbolName: string, rootDir: string) => {
            try {
                const { stdout } = await execBuffered(buildFindSymbolCommand(symbolName), resolveWorkspacePath(rootDir));
                return truncateText(stdout);
            } catch (e: any) {
                if (typeof e?.stdout === 'string' && e.stdout) {
                    return truncateText(e.stdout);
                }
                if (isNoMatchExecError(e)) {
                    return '';
                }
                return `Symbol not found or error: ${e.message}`;
            }
        },
        description: 'Find where a function, class, type, or variable is defined.',
        parameters: { symbolName: 'Name of the symbol to find', rootDir: 'Project root' }
    },
    trace_imports: {
        fn: async (filePath: string, rootDir: string) => {
            try {
                const resolvedRoot = resolveWorkspacePath(rootDir);
                const resolvedFilePath = resolveWorkspacePath(filePath);
                const content = await fs.readFile(resolvedFilePath, 'utf-8');
                const imports = parseImportsFromContent(content);
                const reversePattern = buildReverseImportPattern(resolvedFilePath, resolvedRoot);

                let importedBy: string[] = [];
                try {
                    const { stdout } = await execBuffered(
                        `grep -rlE ${buildGrepExclusionFlags()} ${buildSourceIncludeFlags()} -e ${shellQuote(reversePattern)} .`,
                        resolvedRoot
                    );
                    importedBy = stdout
                        .split('\n')
                        .filter(Boolean)
                        .filter((item: string) => path.resolve(resolvedRoot, item) !== resolvedFilePath);
                } catch (e: any) {
                    if (typeof e?.stdout === 'string' && e.stdout) {
                        importedBy = e.stdout
                            .split('\n')
                            .filter(Boolean)
                            .filter((item: string) => path.resolve(resolvedRoot, item) !== resolvedFilePath);
                    } else if (!isNoMatchExecError(e)) {
                        throw e;
                    }
                }

                return { imports, importedBy: truncateList(importedBy) };
            } catch (e: any) { return `Error tracing imports: ${e.message}`; }
        },
        description: 'Show what a file imports and what files import it.',
        parameters: { filePath: 'Path to the file', rootDir: 'Project root' }
    },
    lookup_prior_runs: {
        fn: async (query: string, logDir: string) => {
            try {
                const resolvedLogDir = resolveLogDir(logDir);
                const index = await loadRunIndex(resolvedLogDir);
                const indexedMatches = index ? searchIndexedRuns(index, query) : [];
                if (indexedMatches.length > 0) {
                    return indexedMatches;
                }

                return await scanRunLogs(resolvedLogDir, query);
            } catch (e: any) { return `Error: ${e.message}`; }
        },
        description: 'Search previous pipeline run logs by keyword.',
        parameters: { query: 'Search term', logDir: 'Logs directory path' }
    },
    read_run_log: {
        fn: async (runId: string, logDir: string) => {
            try {
                const resolvedLogDir = resolveLogDir(logDir);
                const json = await fs.readFile(path.join(resolvedLogDir, `run_${runId}.json`), 'utf-8');
                const markdownPath = path.join(resolvedLogDir, `run_${runId}.md`);
                try {
                    const markdown = await fs.readFile(markdownPath, 'utf-8');
                    return `${markdown}\n\n--- JSON ---\n${json}`;
                } catch {
                    return json;
                }
            } catch (e: any) { return `Error: ${e.message}`; }
        },
        description: 'Read the full log from a specific pipeline run.',
        parameters: { runId: 'Run ID', logDir: 'Logs directory path' }
    },
    fetch_raw_file: {
        fn: async (filePath: string) => await fs.readFile(resolveWorkspacePath(filePath), 'utf-8'),
        description: 'Read a file with no size limits. Use for large files.',
        parameters: { filePath: 'Path to file' }
    },
    get_diagnostics: {
        fn: async (filePath: string) => await vsCodeContext?.getDiagnostics(resolveWorkspacePath(filePath)) || 'VS Context Missing',
        description: 'Get all compiler errors and warnings for a file from VS Code\'s language server.',
        parameters: { filePath: 'Path to the file' }
    },
    get_active_file: {
        fn: async () => await vsCodeContext?.getActiveFile() || 'VS Context Missing',
        description: 'Get the file the developer currently has open, including any selected text.',
        parameters: {}
    },
    git_diff: {
        fn: async (rootDir: string) => {
            try {
                const resolvedRoot = resolveWorkspacePath(rootDir);
                const { stdout: stat } = await execBuffered('git diff HEAD --stat', resolvedRoot);
                const { stdout: diff } = await execBuffered('git diff HEAD', resolvedRoot);
                const { stdout: log } = await execBuffered('git log --oneline -10', resolvedRoot);
                return {
                    stat: truncateText(stat, SEARCH_OUTPUT_CHAR_LIMIT),
                    diff: truncateText(diff, SEARCH_OUTPUT_CHAR_LIMIT),
                    log: truncateText(log, SEARCH_OUTPUT_CHAR_LIMIT)
                };
            } catch (e: any) { return `Git error: ${e.message}`; }
        },
        description: 'Show recent git changes — what files changed, the diff, and last 10 commits.',
        parameters: { rootDir: 'Project root' }
    },
    git_blame: {
        fn: async (filePath: string) => {
            try {
                const resolvedFilePath = resolveWorkspacePath(filePath);
                const resolvedRoot = resolveWorkspacePath('.');
                const relativeFilePath = path.relative(resolvedRoot, resolvedFilePath) || path.basename(resolvedFilePath);
                const { stdout } = await execBuffered(`git blame ${shellQuote(relativeFilePath)}`, resolvedRoot);
                return truncateText(stdout, SEARCH_OUTPUT_CHAR_LIMIT);
            } catch (e: any) { return `Blame error: ${e.message}`; }
        },
        description: 'Show who changed each line of a file and when.',
        parameters: { filePath: 'Path to the file' }
    },
    open_files: {
        fn: async () => await vsCodeContext?.getOpenFiles() || 'VS Context Missing',
        description: 'List all files the developer currently has open in VS Code.',
        parameters: {}
    },
    investigate: {
        fn: async (problem: string, rootDir: string) => {
            const runtimeOptions = runtimeOptionsResolver?.() || { allowWebSearch: false };
            return await runInvestigation(problem, rootDir, undefined, undefined, 'normal', runtimeOptions.allowWebSearch);
        },
        description: 'Launch a DroidRage investigation to understand a problem before fixing it.',
        parameters: { problem: 'Description of the problem', rootDir: 'Project root' }
    },
    undo_last_change: {
        fn: async (rootDir: string) => {
            try {
                const resolvedRoot = resolveWorkspacePath(rootDir);
                const { stdout: diff } = await execBuffered('git diff --stat HEAD', resolvedRoot);
                if (!diff.trim()) {
                    const { stdout: log } = await execBuffered('git log --oneline -1', resolvedRoot);
                    await execBuffered('git revert HEAD --no-edit', resolvedRoot);
                    return `Reverted last commit: ${truncateText(log, SEARCH_OUTPUT_CHAR_LIMIT)}`;
                }
                await execBuffered('git checkout -- .', resolvedRoot);
                return `Reverted uncommitted changes:\n${truncateText(diff, SEARCH_OUTPUT_CHAR_LIMIT)}`;
            } catch (e: any) {
                return `Undo failed: ${e.message}`;
            }
        },
        description: 'Undo the last set of file changes using git. Reverts uncommitted changes or the last commit.',
        parameters: { rootDir: 'Project root' }
    }
};

export interface VSCodeContext {
    getDiagnostics: (filePath: string) => Promise<any>;
    getActiveFile: () => Promise<any>;
    getOpenFiles: () => Promise<string[]>;
}

let vsCodeContext: VSCodeContext | null = null;
export function setVSCodeContext(ctx: VSCodeContext) { vsCodeContext = ctx; }

export type ToolName = keyof typeof TOOLS;

export function getToolNames(exclusions: ToolName[] = []): ToolName[] {
    const names = Object.keys(TOOLS) as ToolName[];
    return exclusions.length > 0
        ? names.filter(name => !exclusions.includes(name))
        : names;
}

async function loadRunIndex(logDir: string): Promise<RunIndex | null> {
    try {
        const content = await fs.readFile(path.join(logDir, 'index.json'), 'utf-8');
        return JSON.parse(content) as RunIndex;
    } catch {
        return null;
    }
}

function searchIndexedRuns(index: RunIndex, query: string) {
    const needle = query.toLowerCase();
    const results: Array<{
        id: string;
        task: string;
        result: string;
        files: string[];
        time: string;
        summary?: string;
        matchedOn: string[];
        tests?: string[];
        bugClasses?: string[];
    }> = [];

    for (const run of index.runs) {
        const matchedOn: string[] = [];
        if (run.task.toLowerCase().includes(needle)) matchedOn.push('task');
        if ((run.summary || '').toLowerCase().includes(needle)) matchedOn.push('summary');
        if (run.files.some(file => file.toLowerCase().includes(needle))) matchedOn.push('file');
        if (run.symbols.some(symbol => symbol.toLowerCase().includes(needle))) matchedOn.push('symbol');
        if (run.tests.some(test => test.toLowerCase().includes(needle))) matchedOn.push('test');
        if (run.bugClasses.some(bugClass => bugClass.toLowerCase().includes(needle))) matchedOn.push('bugClass');

        if (matchedOn.length > 0) {
            results.push({
                id: run.id,
                task: run.task,
                result: run.result,
                files: run.files,
                time: run.timestamp,
                summary: run.summary,
                matchedOn,
                tests: run.tests,
                bugClasses: run.bugClasses
            });
        }
    }

    return results;
}

async function scanRunLogs(logDir: string, query: string) {
    const needle = query.toLowerCase();
    const files = (await fs.readdir(logDir)).filter(f => /^run_[^.]+\.json$/i.test(f));
    const results: Array<{
        id: string;
        task: string;
        result: string;
        files: string[];
        time: string;
        summary?: string;
        matchedOn: string[];
        tests?: string[];
        bugClasses?: string[];
    }> = [];

    for (const file of files) {
        try {
            const content = await fs.readFile(path.join(logDir, file), 'utf-8');
            const log = JSON.parse(content) as any;
            const rawFiles = Array.isArray(log.files_changed) ? log.files_changed : [];
            const summary = String(log.summary || log.markdownSummary || '');
            const searchSpace = [
                String(log.task || ''),
                summary,
                rawFiles.join('\n'),
                JSON.stringify(log.verification || {}),
                JSON.stringify(log.steps || []),
                JSON.stringify(log.toolEvents || []),
                JSON.stringify(log.investigations || [])
            ].join('\n');

            if (!searchSpace.toLowerCase().includes(needle)) {
                continue;
            }

            const matchedOn = [
                String(log.task || '').toLowerCase().includes(needle) ? 'task' : null,
                summary.toLowerCase().includes(needle) ? 'summary' : null,
                rawFiles.some((filePath: string) => filePath.toLowerCase().includes(needle)) ? 'file' : null,
                JSON.stringify(log.verification || {}).toLowerCase().includes(needle) ? 'verification' : null,
                JSON.stringify(log.steps || []).toLowerCase().includes(needle) ? 'step' : null,
                JSON.stringify(log.toolEvents || []).toLowerCase().includes(needle) ? 'tool' : null,
                JSON.stringify(log.investigations || []).toLowerCase().includes(needle) ? 'investigation' : null,
            ].filter(Boolean) as string[];

            results.push({
                id: String(log.id || file.replace(/^run_|\.json$/g, '')),
                task: String(log.task || ''),
                result: String(log.result || 'failed'),
                files: rawFiles,
                time: String(log.timestamp || ''),
                summary,
                matchedOn,
                tests: collectTestStringsFromRawLog(log),
                bugClasses: collectBugClassesFromRawLog(log)
            });
        } catch {
            // Skip malformed run logs.
        }
    }

    return results;
}

function collectTestStringsFromRawLog(log: any): string[] {
    const results: string[] = [];
    for (const verification of collectVerificationSnapshots(log)) {
        if (!verification) continue;
        if (typeof verification.buildCommand === 'string') results.push(verification.buildCommand);
        if (typeof verification.testCommand === 'string') results.push(verification.testCommand);
    }
    for (const event of log.toolEvents || []) {
        const cmd = event?.args?.cmd || event?.args?.command;
        if (typeof cmd === 'string') results.push(cmd);
    }
    return Array.from(new Set(results.filter((value): value is string => Boolean(value))));
}

function collectBugClassesFromRawLog(log: any): string[] {
    const results: string[] = [];
    for (const investigation of log.investigations || []) {
        if (typeof investigation?.bugClass === 'string') results.push(investigation.bugClass);
        for (const evidence of investigation?.evidence || []) {
            if (typeof evidence?.bugClass === 'string') results.push(evidence.bugClass);
        }
    }
    const verificationText = JSON.stringify(collectVerificationSnapshots(log));
    const lower = verificationText.toLowerCase();
    if (/regress|baseline.*fail|newly broken/.test(lower)) results.push('regression');
    if (/cannot find module|module not found|import.*not found|export .* not found/.test(lower)) results.push('module-resolution');
    if (/typeerror|ts\d+|not assignable|typescript/.test(lower)) results.push('type-error');
    if (/syntaxerror|unexpected token|parse error/.test(lower)) results.push('syntax-error');
    if (/assert|expect\(|test failure|failed test|tests? failed/.test(lower)) results.push('test-failure');
    if (/build failed|compile|compilation|tsc/.test(lower)) results.push('build-failure');
    if (/cannot read properties|undefined is not|runtime|exception|crash|throw/.test(lower)) results.push('runtime-error');
    if (/permission denied|eacces/.test(lower)) results.push('permissions');
    return Array.from(new Set(results));
}

function collectVerificationSnapshots(log: any): any[] {
    const snapshots: any[] = [];
    if (Array.isArray(log.verifications)) {
        snapshots.push(...log.verifications);
    }

    if (log.verification) {
        if (typeof log.verification.phase === 'string') {
            snapshots.push(log.verification);
        } else {
            if (log.verification.baseline) snapshots.push(log.verification.baseline);
            if (log.verification.final) snapshots.push(log.verification.final);
        }
    }

    return snapshots;
}
