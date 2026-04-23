import { runCompetingWriter, runSoloWriter } from './engineer.js';
import { runReviewer } from './reviewer.js';
import { runVerification, FileChange } from './verify.js';
import { Logger } from '../infra/logger.js';
import { getModelsForTier, getModelForRole } from '../infra/models.js';
import { AIProvider } from '../infra/providers.js';
import { TOOLS, getToolNames } from '../office/tools.js';
import { NORTH_STAR_SUMMARY, buildAgentGuidance } from '../infra/agentGuidance.js';

export async function runEngineeringPipeline(
    task: string,
    brief: string,
    tier: 'EASY' | 'MEDIUM' | 'HARD',
    workspaceRoot: string,
    logger: Logger,
    checkCancelled: () => boolean = () => false,
    onProgress?: (message: string) => void,
    signal?: AbortSignal,
    investigation?: string,
    architectureSynthesis?: string,
    allowWebSearch: boolean = false,
) {
    if (checkCancelled()) return null;

    if (onProgress) onProgress('Running baseline verification...');
    const baseline = await runVerification([], workspaceRoot);
    await logger.logVerification({ phase: 'baseline', ...baseline });

    const planFiles = Array.from(new Set(brief.match(/[\w/-]+\.\w+/g) || []))
        .filter(f => !f.includes('node_modules') && f.includes('.'));
    let diagOutput = "";
    if (planFiles.length > 0) {
        if (onProgress) onProgress('Checking diagnostics...');
        const diagnosticResults = await Promise.all(
            planFiles.map(async (f) => {
                const diag = await TOOLS.get_diagnostics.fn(f);
                return (diag && diag !== "VS Context Missing") ? `File: ${f}\n${diag}` : null;
            })
        );
        diagOutput = diagnosticResults.filter(Boolean).join('\n\n');
    }

    const writerTier = tier === 'HARD' ? 'hardWriter' : tier === 'EASY' ? 'easyWriter' : 'mediumWriter';
    const reviewerRole = tier === 'HARD' ? 'hardReviewer' : tier === 'EASY' ? 'easyReviewer' : 'mediumReviewer';
    const models = getModelsForTier(writerTier);
    const reviewerModel = getModelForRole(reviewerRole);

    if (onProgress) onProgress(`Two engineers competing (${models[0]} vs ${models[1] || models[0]})...`);
    const results = await Promise.all([
        runCompetingWriter(task, brief, investigation, models[0], architectureSynthesis, diagOutput, signal, 0.2, allowWebSearch),
        runCompetingWriter(task, brief, investigation, models[1] || models[0], architectureSynthesis, diagOutput, signal, 0.45, allowWebSearch)
    ]);
    if (onProgress) onProgress(`Reviewing competing drafts with ${reviewerModel}...`);
    const competitiveReview = await runReviewer(task, brief, results, signal, reviewerModel, allowWebSearch);

    let code: string;
    if (isApprovedReview(competitiveReview)) {
        code = stripApprovedReview(competitiveReview);
    } else {
        const winnerIndex = parseWinnerIndex(competitiveReview);
        const winningModel = models[winnerIndex] || models[0];
        const winningTemperature = winnerIndex === 0 ? 0.2 : 0.45;
        const revisionBrief = `${brief}

Reviewer feedback:
${competitiveReview}

Revise the winning draft and fix every issue the reviewer identified.

Current winning draft:
${results[winnerIndex] || results[0]}`;

        if (onProgress) onProgress(`Reviewer requested revision from ${winningModel}...`);
        const revisedCode = await runCompetingWriter(
            task,
            revisionBrief,
            investigation,
            winningModel,
            architectureSynthesis,
            diagOutput,
            signal,
            winningTemperature,
            allowWebSearch
        );

        if (onProgress) onProgress(`Re-reviewing revised draft with ${reviewerModel}...`);
        const revisedReview = await runReviewer(task, brief, revisedCode, signal, reviewerModel, allowWebSearch);

        if (isApprovedReview(revisedReview)) {
            code = stripApprovedReview(revisedReview);
        } else {
            const escalationReviewer = getModelForRole('escalationReviewer');
            if (onProgress) onProgress(`Escalating review to ${escalationReviewer}...`);
            const escalationReview = await runReviewer(task, brief, revisedCode, signal, escalationReviewer, allowWebSearch);

            if (isApprovedReview(escalationReview)) {
                code = stripApprovedReview(escalationReview);
            } else {
                const finalEscalation = getModelForRole('finalEscalation');
                const finalEscalationReview = finalEscalation === escalationReviewer
                    ? escalationReview
                    : await (async () => {
                        if (onProgress) onProgress(`Escalating review to ${finalEscalation}...`);
                        return await runReviewer(task, brief, revisedCode, signal, finalEscalation, allowWebSearch);
                    })();

                if (isApprovedReview(finalEscalationReview)) {
                    code = stripApprovedReview(finalEscalationReview);
                } else {
                    const rejectionVerification = createReviewRejectedVerification(
                        baseline.projectRoot,
                        finalEscalationReview
                    );
                    await logger.logVerification(rejectionVerification);
                    await logger.setResult('failed', [], {
                        baseline: { phase: 'baseline', ...baseline },
                        final: rejectionVerification
                    });
                    return {
                        plan: brief,
                        code: revisedCode,
                        baseline,
                        verification: rejectionVerification,
                        newlyBroken: false,
                        baselineWasRed: !baseline.success,
                        success: false
                    };
                }
            }
        }
    }

    if (checkCancelled()) return null;

    if (onProgress) onProgress('Verifying generated files with workspace tools...');
    const files: FileChange[] = parseCodeBlocks(code);

    if (files.length === 0 && code.length > 200) {
        logger.log(`No files extracted from model output. Snippet: ${code.substring(0, 500)}`, 'warn');
    }

    const verification = await runVerification(files, workspaceRoot);
    await logger.logVerification({ phase: 'final', ...verification });
    const newlyBroken = !verification.success && baseline.success;
    const baselineWasRed = !baseline.success;
    const resultStatus = verification.success ? 'shipped' : (newlyBroken ? 'failed' : 'revision_needed');
    await logger.setResult(resultStatus, files.map(f => f.path), {
        baseline: { phase: 'baseline', ...baseline },
        final: { phase: 'final', ...verification }
    });

    return {
        plan: brief,
        code,
        baseline,
        verification,
        newlyBroken,
        baselineWasRed,
        success: verification.success
    };
}

export async function runTeamPipeline(
    task: string,
    brief: string,
    workspaceRoot: string,
    logger: Logger,
    checkCancelled: () => boolean = () => false,
    onProgress?: (message: string) => void,
    signal?: AbortSignal,
    investigation?: string,
    architectureSynthesis?: string,
    allowWebSearch: boolean = false,
    preparedPlan?: { plan: string; reviewPrompt: string },
    leadModel?: string,
    advisorModels?: string[],
) {
    if (checkCancelled()) return null;

    if (onProgress) onProgress('Running baseline verification...');
    const baseline = await runVerification([], workspaceRoot);
    await logger.logVerification({ phase: 'baseline', ...baseline });

    const planFiles = Array.from(new Set(brief.match(/[\w/-]+\.\w+/g) || []))
        .filter(f => !f.includes('node_modules') && f.includes('.'));
    let diagOutput = "";
    if (planFiles.length > 0) {
        if (onProgress) onProgress('Checking diagnostics...');
        const diagnosticResults = await Promise.all(
            planFiles.map(async (f) => {
                const diag = await TOOLS.get_diagnostics.fn(f);
                return (diag && diag !== "VS Context Missing") ? `File: ${f}\n${diag}` : null;
            })
        );
        diagOutput = diagnosticResults.filter(Boolean).join('\n\n');
    }

    const activeLeadModel = leadModel || getModelForRole('teamLeadDefault');
    const activeAdvisorModels = (advisorModels && advisorModels.length > 0
        ? advisorModels
        : getModelsForTier('teamAdvisorDefaults'))
        .filter(model => model !== activeLeadModel);
    const toolNames = getToolNames(['write_file']);

    let reviewPrompt = preparedPlan?.reviewPrompt?.trim() || '';
    let plan = preparedPlan?.plan?.trim() || '';

    if (!reviewPrompt || !plan) {
        if (onProgress) onProgress(`Team planning with ${activeLeadModel}...`);
        const planningResponse = await AIProvider.callWithTools({
            model: activeLeadModel,
            prompt: `You are preparing to implement this task yourself.

Developer request:
${task}

Office Manager brief:
${brief}

Investigation findings:
${investigation || 'None'}

Architecture synthesis:
${architectureSynthesis || 'None'}

Compiler diagnostics:
${diagOutput || 'None'}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'You are the only writer in this run. Right now you are planning and preparing a review request for the advisor models selected for this run.',
])}

Make a concrete implementation plan, then write the exact review request you want the advisor models to answer.

Return exactly in this format:
REVIEW_PROMPT:
[the review request for the other models]

            PLAN:
[your implementation plan]`,
            tools: toolNames,
            role: 'team-planner',
            temperature: 0.15,
            reasoningEffort: 'high',
            maxToolRounds: 0,
            allowWebSearch,
            signal
        });

        const parsed = parseTeamPlanResponse(planningResponse);
        reviewPrompt = parsed.reviewPrompt;
        plan = parsed.plan;
    }

    const advisorPrompt = reviewPrompt || buildFallbackTeamReviewPrompt(task, brief, plan, investigation, architectureSynthesis, diagOutput);

    if (checkCancelled()) return null;

    const reviews = activeAdvisorModels.length > 0
        ? await (async () => {
            if (onProgress) onProgress('Team advisors are reviewing the plan...');
            return await Promise.all(
                activeAdvisorModels.map((model, index) => AIProvider.callWithTools({
                    model,
                    prompt: `${advisorPrompt}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'You are reviewing the plan only. Challenge weak assumptions, verify or falsify ideas, and suggest changes only when they materially improve the result.',
    'Do not return final file contents.',
])}`,
                    tools: toolNames,
                    role: `team-advisor-${index + 1}`,
                    temperature: 0.15 + (index * 0.1),
                    reasoningEffort: 'high',
                    maxToolRounds: 0,
                    allowWebSearch,
                    signal
                }))
            );
        })()
        : [];

    if (checkCancelled()) return null;

    const reviewedPlan = `Original plan:
${plan}

Advisor reviews:
${reviews.length > 0
    ? reviews.map((review, index) => `Advisor ${index + 1} (${activeAdvisorModels[index]}):
${review}`).join('\n\n')
    : 'No advisor models were selected for this run.'}`;

    if (onProgress) onProgress(`${activeLeadModel} is implementing the reviewed plan...`);
    const code = await runSoloWriter(
        task,
        brief,
        reviewedPlan,
        investigation,
        activeLeadModel,
        architectureSynthesis,
        diagOutput,
        signal,
        0.2,
        allowWebSearch
    );

    if (checkCancelled()) return null;

    if (onProgress) onProgress('Verifying generated files with workspace tools...');
    const files: FileChange[] = parseCodeBlocks(code);

    if (files.length === 0 && code.length > 200) {
        logger.log(`No files extracted from team output. Snippet: ${code.substring(0, 500)}`, 'warn');
    }

    const verification = await runVerification(files, workspaceRoot);
    await logger.logVerification({ phase: 'final', ...verification });
    const newlyBroken = !verification.success && baseline.success;
    const baselineWasRed = !baseline.success;
    const resultStatus = verification.success ? 'shipped' : (newlyBroken ? 'failed' : 'revision_needed');
    await logger.setResult(resultStatus, files.map(f => f.path), {
        baseline: { phase: 'baseline', ...baseline },
        final: { phase: 'final', ...verification }
    });

    return {
        plan: reviewedPlan,
        code,
        baseline,
        verification,
        newlyBroken,
        baselineWasRed,
        success: verification.success
    };
}

export function parseCodeBlocks(text: string): FileChange[] {
    // Robust parser to extract file paths and contents from markdown-like blocks
    // Expecting variants like:
    // File: src/example.ts
    // Filename: src/example.ts
    // # src/example.ts
    // ```typescript
    const files: FileChange[] = [];
    const regex = /(?:###?\s+)?(?:File|file|Filename|filename|Path|path|Target):\s*([^\n`#]+)\n(?:.*\n)?```[a-z]*\n([\s\S]*?)```/gi;
    let match;
    while ((match = regex.exec(text)) !== null) {
        files.push({
            path: match[1].trim(),
            content: match[2]
        });
    }
    return files;
}

function isApprovedReview(review: string): boolean {
    return /^APPROVED\b/i.test(review.trim());
}

function parseWinnerIndex(review: string): number {
    const match = review.match(/WINNER:\s*([12])/i);
    if (!match) return 0;
    return Number(match[1]) - 1;
}

function stripApprovedReview(review: string): string {
    return review
        .replace(/^APPROVED\b:?\s*/i, '')
        .replace(/^\s*WINNER:\s*[12]\s*$/im, '')
        .trim();
}

function createReviewRejectedVerification(projectRoot: string, review: string) {
    const reason = review.trim() || 'Review chain rejected the code.';
    return {
        phase: 'final' as const,
        success: false,
        projectRoot,
        buildCommand: null,
        testCommand: null,
        build: {
            command: null,
            success: true,
            exitCode: null,
            stdout: '',
            stderr: '',
            skipped: true,
            reason: 'Skipped because the review chain rejected the code.'
        },
        test: {
            command: null,
            success: true,
            exitCode: null,
            stdout: '',
            stderr: '',
            skipped: true,
            reason: 'Skipped because the review chain rejected the code.'
        },
        stdout: '',
        stderr: reason,
        error: reason
    };
}

function parseTeamPlanResponse(response: string): { reviewPrompt: string; plan: string } {
    const reviewMatch = response.match(/REVIEW_PROMPT:\s*([\s\S]*?)(?:\nPLAN:\s*|$)/i);
    const planMatch = response.match(/PLAN:\s*([\s\S]*)$/i);

    const reviewPrompt = reviewMatch?.[1]?.trim() || '';
    const plan = planMatch?.[1]?.trim() || response.trim();

    return { reviewPrompt, plan };
}

function buildFallbackTeamReviewPrompt(
    task: string,
    brief: string,
    plan: string,
    investigation?: string,
    architectureSynthesis?: string,
    diagnostics?: string,
): string {
    return `Review this implementation plan before the primary model writes code.

Developer request:
${task}

Office Manager brief:
${brief}

Current plan:
${plan}

Investigation findings:
${investigation || 'None'}

Architecture synthesis:
${architectureSynthesis || 'None'}

Compiler diagnostics:
${diagnostics || 'None'}

Check whether the plan is sound. Call out bad assumptions, missing work, risky shortcuts, or simpler better approaches. Offer concrete advice.`;
}

export async function runArchitecturePanel(task: string, brief: string, signal?: AbortSignal, allowWebSearch: boolean = false): Promise<string> {
    const panelModels = getModelsForTier('architecturePanel');
    const temperatures = [0.15, 0.35, 0.5];
    const toolNames = getToolNames();

    const proposals = await Promise.all(
        panelModels.slice(0, 3).map((model, i) => AIProvider.callWithTools({
            model,
            prompt: `You are on an architecture council. Three senior architects are independently 
proposing approaches to this task. Your proposal will be compared against 
two others and the best ideas will be synthesized.

The developer asked for:
${task}

The Office Manager's brief:
${brief}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'Architecture is a means to the north star, not an excuse to widen scope. Prefer the simplest durable design that helps the implementation team ship cleanly.',
])}

Propose your approach. Be specific about file structure, key interfaces, 
data flow, and implementation strategy. Explain your tradeoffs. Be bold — 
if you think this direction is wrong, say so and propose 
something better.`,
            tools: toolNames,
            temperature: temperatures[i] || 0.3,
            role: `architecture-panel-${i}`,
            reasoningEffort: 'high',
            allowWebSearch,
            signal
        }))
    );

    // Synthesize
    const synthesis = await AIProvider.call({
        model: panelModels[0],
        prompt: `Three architects proposed approaches to this task. Synthesize the best 
ideas into a single implementation plan.

${proposals.map((p, i) => `Proposal ${i + 1}: ${p}`).join('\n\n')}

North star:
${NORTH_STAR_SUMMARY}

Do not create a maximalist design. Pick the foundation that gets to a polished production result fastest without introducing avoidable fragility.

Take the strongest architecture. Don't merge conflicting approaches — 
pick the best foundation and enhance it with good ideas from the others. 
The engineering team will implement your synthesis.`,
        temperature: 0.2,
        role: 'architecture-synthesis',
        reasoningEffort: 'high',
        signal
    });

    return synthesis;
}
