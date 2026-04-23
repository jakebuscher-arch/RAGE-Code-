import { exec } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import * as fs from 'fs/promises';
import type { CommandSnapshot } from '../infra/logger.js';

const execAsync = promisify(exec);

export interface FileChange {
    path: string;
    content: string;
}

export interface VerificationOutcome {
    success: boolean;
    projectRoot: string;
    buildCommand: string | null;
    testCommand: string | null;
    build: CommandSnapshot;
    test: CommandSnapshot;
    compile: string;
    tests: string;
    stdout: string;
    stderr: string;
    error?: string;
}

export async function runVerification(files: FileChange[], workspaceRoot: string): Promise<VerificationOutcome> {
    const projectRoot = await resolveProjectRoot(files, workspaceRoot);

    if (files.length === 0) {
        // Baseline check - just run build/test, don't write anything.
        return await runBuildAndTest(projectRoot);
    }

    // Stash any uncommitted work before touching files.
    let stashed = false;
    try {
        const { stdout } = await execAsync('git stash --include-untracked', { cwd: projectRoot });
        stashed = !stdout.includes('No local changes');
    } catch {
        // Not a git repo or no changes - fine.
    }

    // Write the files.
    for (const file of files) {
        const fullPath = path.isAbsolute(file.path)
            ? file.path
            : path.join(workspaceRoot, file.path);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, file.content, 'utf-8');
    }

    const result = await runBuildAndTest(projectRoot);

    if (stashed) {
        try {
            await execAsync('git stash pop', { cwd: projectRoot });
        } catch {
            // Best effort.
        }
    }

    return result;
}

async function runBuildAndTest(projectRoot: string): Promise<VerificationOutcome> {
    const buildCommand = await detectBuildCommand(projectRoot);
    const testCommand = await detectTestCommand(projectRoot);

    const build = buildCommand
        ? await runCommandSnapshot(buildCommand, projectRoot)
        : createSkippedCommandSnapshot('No build script found - skipped.');

    let test = createSkippedCommandSnapshot('No test script found - skipped.');
    if (testCommand) {
        if (build.success) {
            test = await runCommandSnapshot(testCommand, projectRoot);
        } else {
            test = createSkippedCommandSnapshot('Skipped because build failed.', testCommand);
        }
    }

    const success = build.success && test.success;
    const stdout = [build.stdout, test.stdout].filter(Boolean).join('\n\n');
    const stderr = [build.stderr, test.stderr].filter(Boolean).join('\n\n');
    const error = success
        ? undefined
        : (!build.success
            ? build.stderr || build.reason || 'Build failed.'
            : test.stderr || test.reason || 'Test failed.');

    return {
        success,
        buildCommand,
        testCommand,
        build,
        test,
        projectRoot,
        compile: build.stdout,
        tests: test.stdout,
        stdout,
        stderr,
        error
    };
}

async function runCommandSnapshot(command: string, cwd: string): Promise<CommandSnapshot> {
    try {
        const { stdout, stderr } = await execAsync(command, { cwd });
        return {
            command,
            success: true,
            exitCode: 0,
            stdout,
            stderr
        };
    } catch (error: any) {
        return {
            command,
            success: false,
            exitCode: typeof error.code === 'number' ? error.code : null,
            stdout: error.stdout || '',
            stderr: error.stderr || error.message || '',
            reason: error.message || 'Command failed.'
        };
    }
}

function createSkippedCommandSnapshot(reason: string, command: string | null = null): CommandSnapshot {
    return {
        command,
        success: true,
        exitCode: null,
        stdout: '',
        stderr: '',
        skipped: true,
        reason
    };
}

async function detectBuildCommand(projectRoot: string): Promise<string | null> {
    // Check package.json scripts.
    try {
        const pkg = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf-8'));
        if (pkg.scripts?.compile) return 'npm run compile';
        if (pkg.scripts?.build) return 'npm run build';
        if (pkg.scripts?.tsc) return 'npm run tsc';

        // Has package.json but no build script - check for tsconfig.
        try {
            await fs.access(path.join(projectRoot, 'tsconfig.json'));
            return 'npx tsc --noEmit';
        } catch {
            return null;
        }
    } catch {
        // No package.json.
    }

    // Other build systems.
    if (await fileExists(path.join(projectRoot, 'Cargo.toml'))) return 'cargo build';
    if (await fileExists(path.join(projectRoot, 'go.mod'))) return 'go build ./...';
    if (await fileExists(path.join(projectRoot, 'Makefile'))) return 'make';
    if (await fileExists(path.join(projectRoot, 'pyproject.toml'))) return 'python -m py_compile';

    return null;
}

async function detectTestCommand(projectRoot: string): Promise<string | null> {
    try {
        const pkg = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf-8'));
        if (pkg.scripts?.test && pkg.scripts.test !== 'echo "Error: no test specified" && exit 1') {
            return 'npm test';
        }
    } catch {
        // Fall through to non-package-manager test detection.
    }

    if (await fileExists(path.join(projectRoot, 'Cargo.toml'))) return 'cargo test';
    if (await fileExists(path.join(projectRoot, 'go.mod'))) return 'go test ./...';

    return null;
}

async function fileExists(filePath: string): Promise<boolean> {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function resolveProjectRoot(files: FileChange[], workspaceRoot: string): Promise<string> {
    if (files.length === 0) return workspaceRoot;

    // Look for nearest package.json for the first file.
    let currentDir = path.dirname(path.join(workspaceRoot, files[0].path));

    while (currentDir !== path.dirname(workspaceRoot)) {
        try {
            await fs.access(path.join(currentDir, 'package.json'));
            return currentDir;
        } catch {
            currentDir = path.dirname(currentDir);
        }
    }

    return workspaceRoot;
}
