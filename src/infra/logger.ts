import * as fs from 'fs/promises';
import * as path from 'path';

export type RunResult = 'shipped' | 'revision_needed' | 'failed';

export interface ToolEvent {
    role: string;
    model: string;
    tool: string;
    args: Record<string, unknown>;
    result: string;
    timestamp: Date;
    success: boolean;
    error?: string;
}

export interface StepLog {
    role: string;
    model: string;
    prompt: string;
    response: string;
    timestamp: Date;
    tools?: ToolEvent[];
}

export interface CommandSnapshot {
    command: string | null;
    success: boolean;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    skipped?: boolean;
    reason?: string;
}

export interface VerificationSnapshot {
    phase: 'baseline' | 'final';
    success: boolean;
    projectRoot: string;
    buildCommand: string | null;
    testCommand: string | null;
    build: CommandSnapshot;
    test: CommandSnapshot;
    stdout?: string;
    stderr?: string;
    error?: string;
}

export interface InvestigationEvidence {
    file: string;
    line: number | string;
    claim: string;
    evidence: string;
    confidence: 'low' | 'medium' | 'high' | string;
    bugClass?: string;
}

export interface InvestigationLog {
    problem: string;
    report: string;
    evidence: InvestigationEvidence[];
    bugClass?: string;
    timestamp: Date;
}

export interface RunVerificationBundle {
    baseline?: VerificationSnapshot;
    final?: VerificationSnapshot;
}

export interface RunIndexEntry {
    id: string;
    timestamp: string;
    task: string;
    result: RunResult;
    summary: string;
    files: string[];
    symbols: string[];
    tests: string[];
    bugClasses: string[];
    investigationCount: number;
    toolCount: number;
}

export interface RunIndex {
    updatedAt: string;
    runs: RunIndexEntry[];
    byFile: Record<string, string[]>;
    bySymbol: Record<string, string[]>;
    byTest: Record<string, string[]>;
    byBugClass: Record<string, string[]>;
}

export interface RunLog {
    id: string;
    timestamp: Date;
    task: string;
    steps: StepLog[];
    toolEvents: ToolEvent[];
    investigations: InvestigationLog[];
    verifications: VerificationSnapshot[];
    verification?: any;
    index?: RunIndex;
    markdownSummary?: string;
    result: RunResult;
    files_changed: string[];
    cost: number;
    duration: number;
    summary?: string;
}

export class Logger {
    private currentRun?: RunLog;
    private logDir: string;

    constructor(logDir: string = path.resolve(process.cwd(), 'logs')) {
        this.logDir = path.isAbsolute(logDir) ? logDir : path.resolve(process.cwd(), logDir);
    }

    getLogDir() {
        return this.logDir;
    }

    async initRun(task: string) {
        this.currentRun = {
            id: Math.random().toString(36).substring(7),
            timestamp: new Date(),
            task,
            steps: [],
            toolEvents: [],
            investigations: [],
            verifications: [],
            result: 'failed',
            files_changed: [],
            cost: 0,
            duration: 0
        };
        await this.ensureLogDir();
    }

    private async ensureLogDir() {
        try {
            await fs.mkdir(this.logDir, { recursive: true });
        } catch {
            // Directory might already exist or permission denied - logger will fail gracefully on save.
        }
    }

    log(message: string, level: 'info' | 'error' | 'warn' = 'info') {
        console.log(`[${level.toUpperCase()}] ${message}`);
    }

    async logModelCall(model: string, prompt: string, response: string, role: string = 'unknown', tools: ToolEvent[] = []) {
        if (!this.currentRun) return;

        this.currentRun.steps.push({
            role,
            model,
            prompt,
            response,
            timestamp: new Date(),
            tools
        });

        await this.save();
    }

    async logToolEvent(event: Omit<ToolEvent, 'timestamp'>) {
        if (!this.currentRun) return;

        this.currentRun.toolEvents.push({
            ...event,
            timestamp: new Date()
        });

        await this.save();
    }

    async logInvestigation(problem: string, report: string, evidence: InvestigationEvidence[], bugClass?: string) {
        if (!this.currentRun) return;

        this.currentRun.investigations.push({
            problem,
            report,
            evidence,
            bugClass,
            timestamp: new Date()
        });

        await this.save();
    }

    async logVerification(snapshot: VerificationSnapshot) {
        if (!this.currentRun) return;

        const index = this.currentRun.verifications.findIndex(v => v.phase === snapshot.phase);
        if (index >= 0) {
            this.currentRun.verifications[index] = snapshot;
        } else {
            this.currentRun.verifications.push(snapshot);
        }

        if (snapshot.phase === 'final') {
            this.currentRun.verification = snapshot;
        }

        await this.save();
    }

    async save() {
        if (!this.currentRun) return;

        try {
            await this.ensureLogDir();

            const snapshot = this.snapshotRun();
            snapshot.summary = await this.generateSummary(snapshot);
            snapshot.markdownSummary = this.generateMarkdownSummary(snapshot);

            const jsonPath = path.join(this.logDir, `run_${snapshot.id}.json`);
            const mdPath = path.join(this.logDir, `run_${snapshot.id}.md`);

            await fs.writeFile(jsonPath, JSON.stringify(snapshot, null, 2));
            await fs.writeFile(mdPath, snapshot.markdownSummary, 'utf-8');
        } catch (error: any) {
            console.warn(`[WARN] Failed to save run log in ${this.logDir}: ${error?.message || error}`);
        }
    }

    async setResult(result: RunLog['result'], files_changed: string[], verification?: RunVerificationBundle | VerificationSnapshot) {
        if (!this.currentRun) return;

        this.currentRun.result = result;
        this.currentRun.files_changed = files_changed;

        if (verification) {
            this.currentRun.verification = verification;
            this.currentRun.verifications = normalizeVerificationBundle(verification);
        } else if (!this.currentRun.verifications.length && isVerificationSnapshot(this.currentRun.verification)) {
            this.currentRun.verifications = [this.currentRun.verification];
        }

        this.currentRun.duration = Date.now() - this.currentRun.timestamp.getTime();
        await this.save();
        await this.refreshIndex();
    }

    async generateSummary(run: RunLog | undefined = this.currentRun): Promise<string> {
        if (!run) return '';

        const stepFlow = run.steps.map(s => `${s.role} (${s.model})`).join(' -> ') || 'none';
        const baseline = run.verifications.find(v => v.phase === 'baseline');
        const final = run.verifications.find(v => v.phase === 'final') || (isVerificationSnapshot(run.verification) ? run.verification : undefined);
        const verificationBits = [
            baseline ? `baseline:${baseline.success ? 'pass' : 'fail'}` : null,
            final ? `final:${final.success ? 'pass' : 'fail'}` : null
        ].filter(Boolean).join(', ');
        const toolCount = run.toolEvents.length;
        const evidenceCount = run.investigations.reduce((sum, item) => sum + item.evidence.length, 0);

        return `Task: "${run.task}" | Flow: ${stepFlow} | Result: ${run.result}${verificationBits ? ` | Verification: ${verificationBits}` : ''} | Tools: ${toolCount} | Evidence: ${evidenceCount} | Files: ${run.files_changed.join(', ') || 'none'} | Duration: ${run.duration}ms`;
    }

    private generateMarkdownSummary(run: RunLog): string {
        const baseline = run.verifications.find(v => v.phase === 'baseline');
        const final = run.verifications.find(v => v.phase === 'final') || (isVerificationSnapshot(run.verification) ? run.verification : undefined);
        const bugClasses = unique(run.investigations.flatMap(item => [item.bugClass, ...item.evidence.map(e => e.bugClass)].filter(Boolean) as string[]));
        const topTools = unique(run.toolEvents.map(event => event.tool)).slice(0, 8);
        const evidenceCount = run.investigations.reduce((sum, item) => sum + item.evidence.length, 0);

        return [
            `# Run ${run.id}`,
            ``,
            `- Task: ${run.task}`,
            `- Result: ${run.result}`,
            `- Files changed: ${run.files_changed.join(', ') || 'none'}`,
            `- Duration: ${run.duration}ms`,
            `- Tool events: ${run.toolEvents.length}`,
            `- Investigation evidence: ${evidenceCount}`,
            `- Bug classes: ${bugClasses.join(', ') || 'none'}`,
            `- Tools used: ${topTools.join(', ') || 'none'}`,
            ``,
            `## Verification`,
            `- Baseline: ${baseline ? (baseline.success ? 'passed' : 'failed') : 'not recorded'}`,
            `- Final: ${final ? (final.success ? 'passed' : 'failed') : 'not recorded'}`,
            baseline ? `- Baseline build: ${snapshotCommand(baseline.build)}` : `- Baseline build: not recorded`,
            baseline ? `- Baseline tests: ${snapshotCommand(baseline.test)}` : `- Baseline tests: not recorded`,
            final ? `- Final build: ${snapshotCommand(final.build)}` : `- Final build: not recorded`,
            final ? `- Final tests: ${snapshotCommand(final.test)}` : `- Final tests: not recorded`,
            ``,
            `## Flow`,
            ...run.steps.map((step, index) => `- ${index + 1}. ${step.role} (${step.model})`)
        ].join('\n');
    }

    private snapshotRun(): RunLog {
        if (!this.currentRun) {
            throw new Error('No active run to snapshot.');
        }

        return JSON.parse(JSON.stringify(this.currentRun)) as RunLog;
    }

    private async refreshIndex() {
        try {
            await this.ensureLogDir();
            const entries = await fs.readdir(this.logDir);
            const runFiles = entries.filter(file => /^run_[^.]+\.json$/i.test(file));
            const runs: RunIndexEntry[] = [];

            for (const file of runFiles) {
                try {
                    const content = await fs.readFile(path.join(this.logDir, file), 'utf-8');
                    const log = JSON.parse(content) as Partial<RunLog>;
                    runs.push(buildIndexEntry(log));
                } catch {
                    // Skip malformed run logs.
                }
            }

            runs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

            const index: RunIndex = {
                updatedAt: new Date().toISOString(),
                runs,
                byFile: {},
                bySymbol: {},
                byTest: {},
                byBugClass: {}
            };

            for (const run of runs) {
                for (const file of run.files) addToIndex(index.byFile, file, run.id);
                for (const symbol of run.symbols) addToIndex(index.bySymbol, symbol, run.id);
                for (const test of run.tests) addToIndex(index.byTest, test, run.id);
                for (const bugClass of run.bugClasses) addToIndex(index.byBugClass, bugClass, run.id);
            }

            await fs.writeFile(path.join(this.logDir, 'index.json'), JSON.stringify(index, null, 2));
        } catch (error: any) {
            console.warn(`[WARN] Failed to refresh run index in ${this.logDir}: ${error?.message || error}`);
        }
    }
}

function normalizeVerificationBundle(bundle: RunVerificationBundle | VerificationSnapshot): VerificationSnapshot[] {
    if (isVerificationSnapshot(bundle)) {
        return [bundle];
    }

    return [bundle.baseline, bundle.final].filter((item): item is VerificationSnapshot => Boolean(item));
}

function isVerificationSnapshot(value: any): value is VerificationSnapshot {
    return Boolean(value && typeof value === 'object' && (value.phase === 'baseline' || value.phase === 'final'));
}

function snapshotCommand(command: CommandSnapshot): string {
    if (command.skipped) {
        return `skipped${command.reason ? ` (${command.reason})` : ''}`;
    }

    return `${command.command || 'none'} [${command.success ? 'pass' : 'fail'} | exit ${command.exitCode ?? 'n/a'}]`;
}

function unique(values: Array<string | undefined | null>): string[] {
    return Array.from(new Set(values.filter((value): value is string => Boolean(value)).map(value => value.trim()).filter(Boolean)));
}

function addToIndex(index: Record<string, string[]>, key: string, runId: string) {
    const normalized = key.trim().toLowerCase();
    if (!normalized) return;

    if (!index[normalized]) {
        index[normalized] = [];
    }

    if (!index[normalized].includes(runId)) {
        index[normalized].push(runId);
    }
}

function buildIndexEntry(run: Partial<RunLog>): RunIndexEntry {
    const timestamp = typeof run.timestamp === 'string'
        ? run.timestamp
        : run.timestamp instanceof Date
            ? run.timestamp.toISOString()
            : new Date().toISOString();

    const verifications = [
        ...(run.verifications || []),
        ...(isVerificationSnapshot(run.verification) ? [run.verification] : [])
    ];

    const files = unique([
        ...(run.files_changed || []),
        ...collectFilePathsFromText(run.task || ''),
        ...collectFilePathsFromText(run.summary || ''),
        ...collectFilePathsFromText(run.markdownSummary || ''),
        ...collectFilePathsFromText((run.steps || []).map(step => `${step.prompt}\n${step.response}`).join('\n')),
        ...collectFilePathsFromText((run.investigations || []).map(item => `${item.problem}\n${item.report}`).join('\n')),
        ...(run.investigations || []).flatMap(item => item.evidence.map(e => e.file)),
        ...collectFilePathsFromVerification(verifications)
    ]);

    const symbols = unique([
        ...collectSymbolsFromText(run.task || ''),
        ...collectSymbolsFromText(run.summary || ''),
        ...collectSymbolsFromText(run.markdownSummary || ''),
        ...collectSymbolsFromText((run.steps || []).map(step => `${step.prompt}\n${step.response}`).join('\n')),
        ...(run.toolEvents || []).flatMap(event => collectSymbolsFromToolEvent(event)),
        ...(run.investigations || []).flatMap(item => [
            ...collectSymbolsFromText(item.problem),
            ...collectSymbolsFromText(item.report),
            ...item.evidence.map(e => e.claim)
        ]),
    ]);

    const tests = unique([
        ...collectTestCommandsFromVerification(verifications),
        ...(run.toolEvents || []).flatMap(event => collectTestCommandsFromToolEvent(event)),
    ]);

    const bugClasses = unique([
        ...((run.investigations || []).flatMap(item => [item.bugClass, ...item.evidence.map(e => e.bugClass)].filter(Boolean) as string[])),
        ...collectBugClassesFromVerification(verifications),
    ]);

    return {
        id: run.id || 'unknown',
        timestamp,
        task: run.task || '',
        result: run.result || 'failed',
        summary: run.summary || run.markdownSummary || '',
        files,
        symbols,
        tests,
        bugClasses,
        investigationCount: (run.investigations || []).reduce((sum, item) => sum + item.evidence.length, 0),
        toolCount: (run.toolEvents || []).length,
    };
}

function collectFilePathsFromText(text: string): string[] {
    const results: string[] = [];
    const lineRegex = /(?:File|file|Filename|filename|Path|path|Target):\s*([^\n`#]+)/gi;
    const pathRegex = /(?:^|[\s"'(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s"'),;])/g;
    let match;

    while ((match = lineRegex.exec(text)) !== null) {
        results.push(match[1].trim());
    }

    while ((match = pathRegex.exec(text)) !== null) {
        results.push(match[1].trim());
    }

    return results;
}

function collectFilePathsFromVerification(verifications: VerificationSnapshot[]): string[] {
    const results: string[] = [];
    for (const verification of verifications) {
        results.push(...collectFilePathsFromText(verification.error || ''));
        results.push(...collectFilePathsFromText(verification.stdout || ''));
        results.push(...collectFilePathsFromText(verification.stderr || ''));
        results.push(...collectFilePathsFromText(verification.build.stdout));
        results.push(...collectFilePathsFromText(verification.build.stderr));
        results.push(...collectFilePathsFromText(verification.test.stdout));
        results.push(...collectFilePathsFromText(verification.test.stderr));
    }
    return results;
}

function collectSymbolsFromText(text: string): string[] {
    const results: string[] = [];
    const symbolRegex = /(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
    const quotedRegex = /`([A-Za-z_$][\w$]*)`/g;
    let match;

    while ((match = symbolRegex.exec(text)) !== null) {
        results.push(match[1].trim());
    }

    while ((match = quotedRegex.exec(text)) !== null) {
        results.push(match[1].trim());
    }

    return results;
}

function collectSymbolsFromToolEvent(event: ToolEvent): string[] {
    const results: string[] = [];
    if (event.tool === 'find_symbol') {
        const symbol = readStringArg(event.args, 'symbolName') || readStringArg(event.args, 'symbol');
        if (symbol) results.push(symbol);
    }
    results.push(...collectSymbolsFromText(JSON.stringify(event.args)));
    return results;
}

function collectTestCommandsFromToolEvent(event: ToolEvent): string[] {
    const cmd = readStringArg(event.args, 'cmd') || readStringArg(event.args, 'command');
    if (!cmd) return [];
    return looksLikeTestCommand(cmd) ? [cmd] : [];
}

function collectTestCommandsFromVerification(verifications: VerificationSnapshot[]): string[] {
    const results: string[] = [];
    for (const verification of verifications) {
        if (verification.buildCommand && looksLikeTestCommand(verification.buildCommand)) {
            results.push(verification.buildCommand);
        }
        if (verification.testCommand && looksLikeTestCommand(verification.testCommand)) {
            results.push(verification.testCommand);
        }
    }
    return results;
}

function collectBugClassesFromVerification(verifications: VerificationSnapshot[]): string[] {
    const results: string[] = [];
    for (const verification of verifications) {
        const text = [
            verification.error,
            verification.stdout,
            verification.stderr,
            verification.build.stdout,
            verification.build.stderr,
            verification.test.stdout,
            verification.test.stderr
        ].filter(Boolean).join('\n');
        const bugClass = classifyBugClass(text);
        if (bugClass) results.push(bugClass);
    }
    return results;
}

function classifyBugClass(text: string): string | undefined {
    const lower = text.toLowerCase();
    if (!lower.trim()) return undefined;
    if (/regress|baseline.*fail|newly broken/.test(lower)) return 'regression';
    if (/cannot find module|module not found|import.*not found|export .* not found/.test(lower)) return 'module-resolution';
    if (/typeerror|ts\d+|not assignable|types?cript/.test(lower)) return 'type-error';
    if (/syntaxerror|unexpected token|parse error/.test(lower)) return 'syntax-error';
    if (/assert|expect\(|test failure|failed test|tests? failed/.test(lower)) return 'test-failure';
    if (/build failed|compile|compilation|tsc/.test(lower)) return 'build-failure';
    if (/cannot read properties|undefined is not|runtime|exception|crash|throw/.test(lower)) return 'runtime-error';
    if (/permission denied|eacces/.test(lower)) return 'permissions';
    return undefined;
}

function readStringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    return typeof value === 'string' ? value : undefined;
}

function looksLikeTestCommand(command: string): boolean {
    const lower = command.toLowerCase();
    return lower.includes('test') || lower.includes('vitest') || lower.includes('jest') || lower.includes('mocha') || lower.includes('ava');
}
