import { generateCodeMap, type CodeMap } from './codeMap.js';
import { AIProvider } from '../infra/providers.js';
import { getModelChainForRole, getModelForRole } from '../infra/models.js';
import { getToolNames } from '../office/tools.js';
import { NORTH_STAR_SUMMARY, buildAgentGuidance } from '../infra/agentGuidance.js';
import type { InvestigationEvidence } from '../infra/logger.js';

type CaptainAssignments = {
    mercury1: string;
    mercury2: string;
    nemotron: string;
    flashLite: string;
};

type LikelyFile = {
    file: string;
    functions: string[];
    classes: string[];
    score: number;
};

export async function runInvestigation(
    problem: string,
    workspaceRoot: string,
    signal?: AbortSignal,
    onProgress?: (message: string) => void,
    depth: 'quick' | 'normal' | 'deep' = 'normal',
    allowWebSearch: boolean = false
): Promise<string> {
    const agentTimeMs = {
        quick: 120_000,
        normal: 240_000,
        deep: 600_000,
    }[depth];
    const toolNames = getToolNames(['investigate']);

    onProgress?.('DroidRage: scanning workspace');
    const codeMap = await generateCodeMap(workspaceRoot);
    const codeMapStr = JSON.stringify(codeMap, null, 2);

    onProgress?.(`DroidRage: interpreting code map with ${getModelForRole('q2Interpreter')}`);
    let interpretation: string;
    try {
        interpretation = await AIProvider.callWithFallback({
            models: getModelChainForRole('q2Interpreter'),
            prompt: `You are an investigator. Analyze this code map and problem.

North star:
${NORTH_STAR_SUMMARY}
        
Workspace root: ${workspaceRoot}

Problem: ${problem}

Code Map:
${codeMapStr}

Where is the issue likely located? What files and functions are involved?`,
            role: 'investigator-q2',
            temperature: 0.2,
            signal
        });
    } catch (error: any) {
        interpretation = buildQ2FallbackInterpretation(problem, workspaceRoot, codeMap, error);
        onProgress?.('DroidRage: Q2 model unavailable, using local interpretation');
    }

    const captainModelChain = getModelChainForRole('q3Captain');
    const investigatorModelChain = getModelChainForRole('q3Investigators');
    const captainPrompt = `You are the lead investigator AND the captain of an investigation team.

PROBLEM: ${problem}

WORKSPACE ROOT: ${workspaceRoot}

EVIDENCE SO FAR:
${interpretation}

PHASE 1 — YOUR INVESTIGATION:
${buildAgentGuidance(toolNames, allowWebSearch, [
    'Investigate in service of execution. Your job is to reduce uncertainty enough for the team to move faster and safer, not to maximize analysis for its own sake.',
])}

	Use your tools. Read the relevant files. Grep for patterns. Trace imports.
	Investigate the most likely explanation yourself first.

PHASE 2 — ASSIGN ANGLES:
You have 4 agents. Each has a different investigation style. Give each one
a SPECIFIC starting point — name files you found, functions you suspect,
patterns you noticed. But don't limit what they can discover.

- Mercury-1 (chaos hunter): the weirdest possibility — where to start looking
- Mercury-2 (devil's advocate): what to try to disprove and where the contradicting evidence might be
- Nemotron (deep tracer): a specific call chain to follow — starting function and file, ending function and file
- Flash-Lite (evidence collector): specific facts to verify — imports, types, tests, configs, git changes

Be specific about WHERE to start. Name files and functions you found.
The agents will take it from there.

Format:
## ASSIGNMENTS
MERCURY-1: [starting point and what weird thing to look for]
MERCURY-2: [the obvious theory and where to find contradicting evidence]
NEMOTRON: [call chain start point → end point with file names]
FLASH-LITE: [specific facts to check: imports, tests, config values, git changes]`;

    onProgress?.(`DroidRage: captain investigation with ${captainModelChain[0]}`);
    let captainInvestigation: string;
    let captainFailed = false;
    try {
        captainInvestigation = await AIProvider.callWithToolsWithFallback({
            models: captainModelChain,
            prompt: captainPrompt,
            tools: toolNames,
            role: 'investigation-captain',
            temperature: 0.3,
            reasoningEffort: 'high',
            timeoutMs: agentTimeMs * 2,
            allowWebSearch,
            signal
        });
    } catch (error: any) {
        captainFailed = true;
        captainInvestigation = buildCaptainFallbackReport(problem, interpretation, codeMap, error);
        onProgress?.('DroidRage: captain models failed, using deterministic assignments');
    }

    const assignments = parseCaptainAssignments(captainInvestigation, buildDefaultAssignments(problem, interpretation, codeMap));
    const modelForAgent = (index: number) => investigatorModelChain[index] || investigatorModelChain[0];
    const modelChainForAgent = (index: number) => rotateModelChain(modelForAgent(index), investigatorModelChain);

    const agents = [
        {
            model: modelForAgent(0),
            chain: modelChainForAgent(0),
            role: 'investigator-mercury-1',
            temp: 0.6,
            assignment: assignments.mercury1
        },
        {
            model: modelForAgent(1),
            chain: modelChainForAgent(1),
            role: 'investigator-mercury-2',
            temp: 0.7,
            assignment: assignments.mercury2
        },
        {
            model: modelForAgent(2),
            chain: modelChainForAgent(2),
            role: 'investigator-nemotron',
            temp: 0.4,
            assignment: assignments.nemotron
        },
        {
            model: modelForAgent(3),
            chain: modelChainForAgent(3),
            role: 'investigator-flashlite',
            temp: 0.5,
            assignment: assignments.flashLite
        },
    ];

    const agentPrompts: Record<string, string> = {
        'investigator-mercury-1': `You are a chaos investigator. Hunt for the UNLIKELY
explanation that everyone else will miss.

Your assignment: ${agents[0].assignment}
Problem: ${problem}
Workspace: ${workspaceRoot}

Start by reading the obvious files. Then look for what DOESN'T make sense —
race conditions, import cycles, environment mismatches, stale caches, wrong
file versions. Chase every weird thing you find.

You MUST use your tools aggressively. Read files. Grep patterns. Run commands.
Trace imports. Do NOT speculate without evidence. Every claim needs a file name
and line number. A report with no tool calls is a failed investigation.
${buildAgentGuidance(toolNames, allowWebSearch)}`,

        'investigator-mercury-2': `You are a devil's advocate investigator. Your job is
to DISPROVE the most obvious explanation.

Your assignment: ${agents[1].assignment}
Problem: ${problem}
Workspace: ${workspaceRoot}

Assume the obvious fix is WRONG. Read the code around the suspected area, then
read what CALLS it, then what calls THAT. Follow the chain outward until you
find evidence that contradicts the obvious theory. Check git blame to see who
changed what and when — recent changes are prime suspects.

You MUST use your tools aggressively. Read files. Trace imports. Check git history.
Run tests. Do NOT just theorize — every claim needs evidence from actual code.
A report with no tool calls is a failed investigation.
${buildAgentGuidance(toolNames, allowWebSearch)}`,

        'investigator-nemotron': `You are a deep-trace investigator. Follow the FULL
execution path from input to failure.

Your assignment: ${agents[2].assignment}
Problem: ${problem}
Workspace: ${workspaceRoot}

Start at the entry point. Read the function. Find what it calls. Read THAT
function. Keep going until you reach the failure point. At each step check:
what data is passed? What could be null, wrong type, missing, or stale?

You MUST use your tools aggressively. Use trace_imports and find_symbol to
follow the chain. Read every file in the path — don't skip steps. The bug
is usually in the boring middle of the chain, not at the endpoints. Map the
full call chain with file:line at every step.

A report with no tool calls is a failed investigation.
${buildAgentGuidance(toolNames, allowWebSearch)}`,

        'investigator-flashlite': `You are an evidence collector. Gather HARD FACTS
that can be verified, not theorized about.

Your assignment: ${agents[3].assignment}
Problem: ${problem}
Workspace: ${workspaceRoot}

Focus on things with binary answers:
- Do the imports resolve? Read the target files and confirm.
- Do the types match at boundaries? Check interfaces vs usages.
- Do the tests pass? Run them and report exact output.
- Does the config match what the code expects? Read both.
- What does git blame say? When did the relevant lines last change?
- Are there compiler warnings? Check diagnostics.

You MUST use your tools. Run actual commands. Read actual files. Report what
you OBSERVED, not what you think. Raw facts with file:line references.
${buildAgentGuidance(toolNames, allowWebSearch)}`,

    };

    onProgress?.(`DroidRage: deploying swarm (${investigatorModelChain.join(', ')})`);
    const agentReports = await Promise.allSettled(
        agents.map(async agent => {
            const label = agent.role.replace(/^investigator-/, '').toUpperCase();
            onProgress?.(`DroidRage: starting ${label} (${agent.model})`);
            const result = await AIProvider.callWithToolsWithFallback({
                models: agent.chain,
                prompt: agentPrompts[agent.role],
                tools: toolNames,
                role: agent.role,
                temperature: agent.temp,
                timeoutMs: agentTimeMs,
                allowWebSearch,
                signal
            });
            onProgress?.(`DroidRage: finished ${label}`);
            return result;
        })
    );

    const resolvedAgentReports = agentReports.map((result, index) => {
        if (result.status === 'fulfilled') {
            return result.value;
        }

        const agent = agents[index];
        const reason = result.reason instanceof Error
            ? result.reason.message
            : String(result.reason);

        return `## ${agent.role.toUpperCase()} FAILED\n${reason}`;
    });

    onProgress?.(`DroidRage: consolidating reports with ${captainModelChain[0]}`);
    let consolidation: string;
    try {
        consolidation = await AIProvider.callWithToolsWithFallback({
            models: captainModelChain,
            prompt: `You are the lead investigator. Your agents have reported back. 
Consolidate everything into a single evidence package.

Workspace root: ${workspaceRoot}

YOUR OWN FINDINGS:
${captainInvestigation}

MERCURY-1 REPORT:
${resolvedAgentReports[0]}

MERCURY-2 REPORT:
${resolvedAgentReports[1]}

NEMOTRON REPORT:
${resolvedAgentReports[2]}

FLASH-LITE REPORT:
${resolvedAgentReports[3]}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'Consolidate only the evidence that helps the team move toward the fix fastest. Call out contradictions clearly.',
])}

Consolidate: What do the findings agree on? What contradicts? What's the 
strongest evidence? Package this for the synthesizer.`,
            tools: toolNames,
            role: 'investigation-consolidation',
            temperature: 0.2,
            timeoutMs: agentTimeMs * 1.5,
            allowWebSearch,
            signal
        });
    } catch (error: any) {
        consolidation = buildFallbackEvidenceBundle(captainInvestigation, resolvedAgentReports, error, captainFailed);
        onProgress?.('DroidRage: consolidation models failed, bundling raw evidence');
    }

    onProgress?.(`DroidRage: synthesizing report with ${getModelForRole('officeManager')}`);
    let synthesis: string;
    try {
        synthesis = await AIProvider.callWithFallback({
            models: getModelChainForRole('officeManager'),
            prompt: `You are synthesizing an investigation report for the engineering team.

ORIGINAL PROBLEM:
${problem}

WORKSPACE ROOT:
${workspaceRoot}

Q1/Q2 EVIDENCE:
${interpretation}

CONSOLIDATED INVESTIGATION:
${consolidation}

North star:
${NORTH_STAR_SUMMARY}

Read this carefully and synthesize the evidence into a clear, actionable report.
Do not use tools. Then produce:

## ROOT CAUSE
What is causing the problem and why, with file:line evidence.

## CONFIDENCE
How certain are you, and what could change your mind.

## BUG CLASS
Use one short label like regression, type-error, missing import, runtime-error,
test-failure, build-failure, api-contract, or unknown.

## RECOMMENDED FIX
What the engineering team should do, specifically.

## WATCH OUT
Risks or side effects the fix might cause.

## FILES INVOLVED
Every file that matters, with the relevant functions.

## EVIDENCE
Give one bullet per important clue using this exact format:
- file: src/example.ts | line: 42 | claim: ... | evidence: ... | confidence: high

This report goes directly to the engineers. Be specific. Be actionable.`,
            role: 'investigation-synthesis',
            temperature: 0.2,
            signal
        });
    } catch (error: any) {
        synthesis = buildFallbackInvestigationReport(problem, workspaceRoot, interpretation, captainInvestigation, resolvedAgentReports, consolidation, codeMap, error);
        onProgress?.('DroidRage: synthesis models failed, returning fallback report');
    }

    const evidence = parseEvidenceBlock(synthesis);
    const bugClass = extractSectionValue(synthesis, 'BUG CLASS') || inferBugClass(synthesis);
    const logger = AIProvider.getLogger();
    if (logger) {
        await logger.logInvestigation(problem, synthesis, evidence, bugClass);
    }

    onProgress?.('DroidRage: complete');
    return synthesis;
}

function buildQ2FallbackInterpretation(problem: string, workspaceRoot: string, codeMap: CodeMap, error?: unknown): string {
    const likelyFiles = selectLikelyFiles(problem, codeMap, 8);
    const header = error
        ? `Q2 interpreter models failed. Falling back to the local code-map scan. Error: ${formatError(error)}`
        : 'Q2 interpreter models failed. Falling back to the local code-map scan.';

    if (likelyFiles.length === 0) {
        return `${header}

Workspace root: ${workspaceRoot}
Problem: ${problem}

No likely files could be inferred from the code map. Use the workspace scan and the problem statement as the starting point.`;
    }

    return [
        header,
        '',
        `Workspace root: ${workspaceRoot}`,
        `Problem: ${problem}`,
        '',
        'Likely files from the local scan:',
        ...likelyFiles.map(item => {
            const functions = item.functions.slice(0, 4).join(', ') || 'none noted';
            const classes = item.classes.slice(0, 3).join(', ') || 'none noted';
            return `- ${item.file} | functions: ${functions} | classes: ${classes} | local-score: ${item.score}`;
        }),
        '',
        'Start with the highest-scoring files, then trace callers, imports, config, and tests around them.'
    ].join('\n');
}

function buildDefaultAssignments(problem: string, interpretation: string, codeMap: CodeMap): CaptainAssignments {
    const likelyFiles = extractLikelyFiles(`${interpretation}\n${problem}`).slice(0, 6);
    const fallbackFiles = selectLikelyFiles(problem, codeMap, 6).map(item => item.file);
    const files = Array.from(new Set([...(likelyFiles.length > 0 ? likelyFiles : []), ...fallbackFiles])).slice(0, 6);
    const primary = files[0] || 'the most likely entry-point file from the workspace scan';
    const secondary = files[1] || primary;
    const tertiary = files[2] || secondary;
    const fileList = files.join(', ') || 'the files surfaced by the workspace scan';

    return {
        mercury1: `Start in ${primary}. Hunt for the weird explanation: stale generated output, wrong file version, race conditions, environment mismatch, or an import that resolves differently than expected. Expand outward to ${secondary} if the first clue looks too obvious. Problem focus: ${truncateText(problem, 220)}.`,
        mercury2: `Assume the obvious culprit in ${primary} is wrong. Read its callers and neighboring config/tests, especially ${secondary} and ${tertiary}. Look for evidence that contradicts the first theory and for recent changes that shifted behavior.`,
        nemotron: `Follow the concrete execution path starting at ${primary} and trace into ${secondary} and ${tertiary}. Map the boring middle of the call chain, the data passed between functions, and the first place where the observed behavior can diverge.`,
        flashLite: `Verify hard facts around ${fileList}: imports resolve, types line up at boundaries, tests and build output are consistent, configs match runtime expectations, and git history reveals any recent regression.`
    };
}

function buildCaptainFallbackReport(problem: string, interpretation: string, codeMap: CodeMap, error: unknown): string {
    const assignments = buildDefaultAssignments(problem, interpretation, codeMap);
    return [
        `Captain models failed. Using deterministic assignments derived from Q2 and the local workspace scan. Error: ${formatError(error)}`,
        '',
        '## CAPTAIN NOTES',
        truncateText(interpretation, 4000),
        '',
        '## ASSIGNMENTS',
        `MERCURY-1: ${assignments.mercury1}`,
        `MERCURY-2: ${assignments.mercury2}`,
        `NEMOTRON: ${assignments.nemotron}`,
        `FLASH-LITE: ${assignments.flashLite}`,
    ].join('\n');
}

function parseCaptainAssignments(report: string, fallback: CaptainAssignments): CaptainAssignments {
    return {
        mercury1: extractAssignment(report, ['MERCURY-1', 'MERCURY 1', 'MERCURY1']) || fallback.mercury1,
        mercury2: extractAssignment(report, ['MERCURY-2', 'MERCURY 2', 'MERCURY2']) || fallback.mercury2,
        nemotron: extractAssignment(report, ['NEMOTRON']) || fallback.nemotron,
        flashLite: extractAssignment(report, ['FLASH-LITE', 'FLASH LITE', 'FLASHLITE']) || fallback.flashLite,
    };
}

function extractAssignment(report: string, labels: string[]): string | undefined {
    const labelPattern = labels
        .map(label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s-]*').replace(/-/g, '[\\s-]*'))
        .join('|');
    const boundary = '(?:MERCURY[\\s-]*1|MERCURY[\\s-]*2|NEMOTRON|FLASH[\\s-]*LITE)';
    const regex = new RegExp(`(?:^|\\n)\\s*(?:${labelPattern})\\s*:\\s*([\\s\\S]*?)(?=\\n\\s*(?:${boundary})\\s*:|$)`, 'i');
    const match = report.match(regex);
    return match?.[1]?.trim();
}

function rotateModelChain(primary: string, models: string[]): string[] {
    const ordered = [primary, ...models.filter(model => model !== primary)];
    return Array.from(new Set(ordered.filter(Boolean)));
}

function buildFallbackEvidenceBundle(
    captainInvestigation: string,
    agentReports: string[],
    error: unknown,
    captainFailed: boolean
): string {
    const successfulReports = agentReports.filter(report => !/^##\s+[A-Z0-9-]+\s+FAILED/im.test(report));
    const failedReports = agentReports.filter(report => /^##\s+[A-Z0-9-]+\s+FAILED/im.test(report));
    const combined = [captainInvestigation, ...successfulReports].join('\n\n');
    const likelyFiles = extractLikelyFiles(combined).slice(0, 8);

    return [
        `Consolidation models failed. Using a deterministic evidence bundle instead. Error: ${formatError(error)}`,
        '',
        '## STRONGEST SIGNALS',
        captainFailed
            ? '- Captain models were unavailable, so the swarm started from deterministic Q2-derived assignments.'
            : '- Captain investigation completed, but the consolidation step failed.',
        ...(likelyFiles.length > 0
            ? likelyFiles.map(file => `- Repeatedly referenced file: ${file}`)
            : ['- No file repeated strongly enough in the available reports.']),
        '',
        '## AVAILABLE REPORTS',
        successfulReports.length > 0
            ? successfulReports.map((report, index) => `### REPORT ${index + 1}\n${truncateText(report, 5000)}`).join('\n\n')
            : 'No successful agent reports were returned.',
        '',
        '## FAILED REPORTS',
        failedReports.length > 0
            ? failedReports.map(report => truncateText(report, 1500)).join('\n\n')
            : 'None.',
        '',
        '## CAPTAIN CONTEXT',
        truncateText(captainInvestigation, 5000)
    ].join('\n');
}

function buildFallbackInvestigationReport(
    problem: string,
    workspaceRoot: string,
    interpretation: string,
    captainInvestigation: string,
    agentReports: string[],
    consolidation: string,
    codeMap: CodeMap,
    error: unknown
): string {
    const combinedText = [interpretation, captainInvestigation, consolidation, ...agentReports].join('\n\n');
    const likelyFiles = Array.from(new Set([
        ...extractLikelyFiles(combinedText),
        ...selectLikelyFiles(problem, codeMap, 6).map(item => item.file)
    ])).slice(0, 8);
    const successfulAgents = agentReports.filter(report => !/^##\s+[A-Z0-9-]+\s+FAILED/im.test(report)).length;
    const failedAgents = agentReports.length - successfulAgents;
    const bugClass = inferBugClass(combinedText) || 'unknown';
    const rootCause = buildFallbackNarrative(
        [consolidation, captainInvestigation, interpretation],
        'Model-based synthesis was unavailable, but the surviving investigation output still narrows the issue to the files and execution path listed below. Treat this as a best-effort evidence bundle rather than a polished final diagnosis.'
    );
    const confidence = successfulAgents > 1
        ? 'medium — multiple investigation steps completed, but the final synthesis model failed so the report is stitched together deterministically.'
        : successfulAgents === 1
            ? 'low-to-medium — at least one investigation report succeeded, but captain/consolidation/synthesis failures limit confidence.'
            : 'low — this fallback is driven mostly by the code-map scan and whichever partial reports survived.';
    const recommendation = likelyFiles.length > 0
        ? `Inspect ${likelyFiles.slice(0, 3).join(', ')} first. Re-run targeted reads, diagnostics, and tests around that path, then implement the smallest fix that addresses the repeated evidence.`
        : 'Re-run a targeted investigation around the most likely entry path, then implement the smallest fix that addresses the observed failure.';
    const filesInvolved = likelyFiles.length > 0
        ? likelyFiles.map(file => {
            const detail = codeMap.files[file];
            const functions = detail?.functions?.slice(0, 4).join(', ') || 'functions unknown';
            return `- ${file} | functions: ${functions}`;
        }).join('\n')
        : '- No file surfaced strongly enough in the fallback evidence.';
    const evidenceLines = buildFallbackEvidenceLines(problem, likelyFiles, [interpretation, captainInvestigation, consolidation, ...agentReports]);

    return [
        `Fallback report: synthesis models failed. Error: ${formatError(error)}`,
        '',
        '## ROOT CAUSE',
        rootCause,
        '',
        '## CONFIDENCE',
        confidence,
        '',
        '## BUG CLASS',
        bugClass,
        '',
        '## RECOMMENDED FIX',
        recommendation,
        '',
        '## WATCH OUT',
        `This report was generated after one or more investigation models failed (${failedAgents} agent failure${failedAgents === 1 ? '' : 's'}). Verify the top files directly before making a broad change.`,
        '',
        '## FILES INVOLVED',
        filesInvolved,
        '',
        '## EVIDENCE',
        evidenceLines.join('\n'),
        '',
        '## FALLBACK CONTEXT',
        `Workspace root: ${workspaceRoot}`,
        `Problem: ${problem}`,
        `Successful agent reports: ${successfulAgents}`,
        `Failed agent reports: ${failedAgents}`,
    ].join('\n');
}

function buildFallbackNarrative(candidates: string[], fallback: string): string {
    for (const candidate of candidates) {
        const cleaned = candidate
            .replace(/^#+\s*/gm, '')
            .replace(/\n{2,}/g, '\n')
            .replace(/\s+/g, ' ')
            .trim();
        if (!cleaned) continue;
        if (/failed\.?(?:\s|$)/i.test(cleaned) && cleaned.length < 120) continue;
        return truncateText(cleaned, 600);
    }
    return fallback;
}

function buildFallbackEvidenceLines(problem: string, likelyFiles: string[], texts: string[]): string[] {
    const joined = texts.join('\n\n');
    if (likelyFiles.length === 0) {
        return [
            `- file: unknown | line: unknown | claim: The workspace scan produced only partial evidence. | evidence: The fallback report was generated because one or more investigation models failed while analyzing "${sanitizeEvidenceText(problem)}". | confidence: low`
        ];
    }

    return likelyFiles.slice(0, 8).map((file, index) => {
        const line = extractLineHint(joined, file) || 'unknown';
        const mentions = countMentions(joined, file);
        const confidence = mentions >= 3 ? 'high' : mentions >= 2 ? 'medium' : 'low';
        const source = mentions >= 2
            ? `This file surfaced repeatedly across the surviving investigation output.`
            : `This file surfaced in the local scan or partial investigation output.`;
        const evidence = mentions >= 2
            ? `Referenced ${mentions} times in Q2, captain, consolidation, or agent reports while investigating "${sanitizeEvidenceText(problem)}".`
            : `Referenced while investigating "${sanitizeEvidenceText(problem)}" after fallback synthesis was required.`;
        return `- file: ${file} | line: ${line} | claim: ${source} | evidence: ${evidence} | confidence: ${index === 0 && confidence === 'medium' ? 'high' : confidence}`;
    });
}

function selectLikelyFiles(problem: string, codeMap: CodeMap, limit: number): LikelyFile[] {
    const tokens = tokenize(problem);
    const entries = Object.entries(codeMap.files).map(([file, details]) => {
        const haystack = `${file} ${details.functions.join(' ')} ${details.classes.join(' ')} ${details.imports.join(' ')} ${details.exports.join(' ')}`.toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0)
            + Math.min(details.functions.length, 4)
            + Math.min(details.classes.length, 2);
        return {
            file,
            functions: details.functions,
            classes: details.classes,
            score
        };
    });

    return entries
        .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
        .slice(0, limit)
        .filter((item, index, array) => item.score > 0 || index < Math.min(limit, Math.max(1, array.length)));
}

function tokenize(problem: string): string[] {
    return Array.from(new Set(
        problem
            .toLowerCase()
            .split(/[^a-z0-9_./-]+/)
            .map(token => token.trim())
            .filter(token => token.length >= 3)
    ));
}

function extractLikelyFiles(text: string): string[] {
    const matches = text.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|yaml|yml)/g) || [];
    return Array.from(new Set(matches.map(match => match.replace(/[),.;:]+$/, ''))));
}

function extractLineHint(text: string, file: string): number | string | undefined {
    const escaped = escapeRegex(file);
    const patterns = [
        new RegExp(`${escaped}[:#](\\d+)`, 'i'),
        new RegExp(`file:\\s*${escaped}\\s*\\|\\s*line:\\s*([^|\\n]+)`, 'i'),
        new RegExp(`${escaped}[^\\n]{0,80}?line\\s*(\\d+)`, 'i')
    ];

    for (const pattern of patterns) {
        const match = text.match(pattern);
        if (!match?.[1]) continue;
        const raw = match[1].trim();
        const numeric = Number(raw);
        return Number.isFinite(numeric) && `${numeric}` === raw ? numeric : raw;
    }

    return undefined;
}

function countMentions(text: string, file: string): number {
    const escaped = escapeRegex(file);
    const matches = text.match(new RegExp(escaped, 'gi'));
    return matches?.length || 0;
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

function truncateText(text: string, limit: number): string {
    if (text.length <= limit) {
        return text;
    }
    return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]...`;
}

function sanitizeEvidenceText(text: string): string {
    return text.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function extractSectionValue(report: string, section: string): string | undefined {
    const regex = new RegExp(`##\\s*${section}\\s*\\n([\\s\\S]*?)(?:\\n##\\s|$)`, 'i');
    const match = report.match(regex);
    if (!match) return undefined;
    const firstLine = match[1].trim().split('\n').find(line => line.trim().length > 0);
    return firstLine ? firstLine.trim() : undefined;
}

function parseEvidenceBlock(report: string): InvestigationEvidence[] {
    const section = report.match(/##\s*EVIDENCE\s*\n([\s\S]*?)(?:\n##\s|$)/i);
    if (!section) return [];

    const evidence: InvestigationEvidence[] = [];
    for (const rawLine of section[1].split('\n')) {
        const line = rawLine.trim().replace(/^-+\s*/, '').replace(/^•\s*/, '');
        if (!line) continue;

        const parsed = line.match(
            /^file:\s*(.+?)\s*\|\s*line:\s*(.+?)\s*\|\s*claim:\s*(.+?)\s*\|\s*evidence:\s*(.+?)\s*\|\s*confidence:\s*(.+?)(?:\s*\|\s*bug class:\s*(.+?))?$/i
        );

        if (!parsed) continue;

        evidence.push({
            file: parsed[1].trim(),
            line: parseLineValue(parsed[2].trim()),
            claim: parsed[3].trim(),
            evidence: parsed[4].trim(),
            confidence: parsed[5].trim(),
            bugClass: parsed[6]?.trim()
        });
    }

    return evidence;
}

function parseLineValue(value: string): number | string {
    const parsed = Number(value);
    return Number.isFinite(parsed) && `${parsed}` === value ? parsed : value;
}

function inferBugClass(report: string): string | undefined {
    const lower = report.toLowerCase();
    if (/regress|baseline.*fail|newly broken/.test(lower)) return 'regression';
    if (/cannot find module|module not found|import.*not found|export .* not found/.test(lower)) return 'module-resolution';
    if (/typeerror|ts\d+|not assignable|typescript/.test(lower)) return 'type-error';
    if (/syntaxerror|unexpected token|parse error/.test(lower)) return 'syntax-error';
    if (/assert|expect\(|test failure|failed test|tests? failed/.test(lower)) return 'test-failure';
    if (/build failed|compile|compilation|tsc/.test(lower)) return 'build-failure';
    if (/cannot read properties|undefined is not|runtime|exception|crash|throw/.test(lower)) return 'runtime-error';
    if (/permission denied|eacces/.test(lower)) return 'permissions';
    return undefined;
}
