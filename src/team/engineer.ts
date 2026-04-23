import { AIProvider } from '../infra/providers.js';
import { getModelForRole } from '../infra/models.js';
import { getToolNames } from '../office/tools.js';
import { buildAgentGuidance } from '../infra/agentGuidance.js';

export async function runCompetingWriter(task: string, brief: string, investigation?: string, specificModel?: string, architectureSynthesis?: string, diagnostics?: string, signal?: AbortSignal, temperature?: number, allowWebSearch: boolean = false): Promise<string> {
    const toolNames = getToolNames(['write_file']);
    const prompt = `
You are a senior engineer. Here is your assignment.

The developer originally asked for:
${task}

The Office Manager's brief (use as a starting point, not strict orders):
${brief}

Investigation findings (if any):
${investigation || 'None'}

Architecture Synthesis (if any):
${architectureSynthesis || 'None'}

Compiler Diagnostics:
${diagnostics || 'None (Clean slate!)'}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'You are in a competitive pipeline. Return complete file contents in your final answer so the pipeline can review and apply them.',
])}

Write the code. Complete files, not snippets, diffs, or placeholders.
Use the existing codebase patterns, read the actual files, and trust your
own judgment if the brief is imperfect.

Tag each file with "File: path/to/file.ts" followed by a code block.
`;

    return await AIProvider.callWithTools({
        model: specificModel || getModelForRole('mediumWriter'), // Default to medium for now
        prompt,
        tools: toolNames,
        role: 'engineer',
        temperature: temperature ?? 0.2,
        reasoningEffort: 'medium',
        allowWebSearch,
        signal
    });
}

export async function runSoloWriter(task: string, brief: string, reviewedPlan: string, investigation?: string, specificModel?: string, architectureSynthesis?: string, diagnostics?: string, signal?: AbortSignal, temperature?: number, allowWebSearch: boolean = false): Promise<string> {
    const toolNames = getToolNames(['write_file']);
    const prompt = `
You are the sole implementation model for this run.

The developer originally asked for:
${task}

The Office Manager's brief:
${brief}

Reviewed plan and advisor feedback:
${reviewedPlan}

Investigation findings (if any):
${investigation || 'None'}

Architecture Synthesis (if any):
${architectureSynthesis || 'None'}

Compiler Diagnostics:
${diagnostics || 'None (Clean slate!)'}

${buildAgentGuidance(toolNames, allowWebSearch, [
    'Only you write code in this run. Use the reviewed plan and your own judgment, then implement.',
    'Return complete file contents in your final answer so the pipeline can apply and verify them.',
])}

Implement the task. Return complete files, not snippets, diffs, or placeholders.
Use the existing codebase patterns, read the actual files, and fix any weak assumptions from the plan review.

Tag each file with "File: path/to/file.ts" followed by a code block.
`;

    return await AIProvider.callWithTools({
        model: specificModel || getModelForRole('teamLeadDefault'),
        prompt,
        tools: toolNames,
        role: 'team-writer',
        temperature: temperature ?? 0.2,
        reasoningEffort: 'high',
        maxToolRounds: 0,
        allowWebSearch,
        signal
    });
}
