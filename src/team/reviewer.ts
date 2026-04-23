import { AIProvider } from '../infra/providers.js';
import { getModelForRole } from '../infra/models.js';
import { getToolNames } from '../office/tools.js';
import { buildAgentGuidance } from '../infra/agentGuidance.js';

export async function runReviewer(task: string, brief: string, code: string | string[], signal?: AbortSignal, reviewerModel?: string, allowWebSearch: boolean = false): Promise<string> {
    const isCompetitive = Array.isArray(code);
    const toolNames = getToolNames();
    const codeDisplay = isCompetitive 
        ? code.map((c, i) => `### Engineer Candidate ${i + 1}\n${c}`).join('\n\n')
        : code;

    const basePrompt = `
You are a senior code reviewer.

The developer originally asked for:
${task}

The Office Manager's brief:
${brief}

The engineer(s) produced:
${codeDisplay}

Review this code:
- Does it ACTUALLY accomplish what the developer asked for? Read the 
  code, don't take the engineer's word for it.
- Are there bugs, edge cases, or missing error handling?
- Does it match the project's patterns?
- Is this REAL code or is it mocked/placeholder? If any function 
  returns hardcoded strings or if the implementation is missing code 
  blocks entirely, that is an automatic failure. REJECT immediately 
  if the engineer just wrote a "plan" or recommended investigation 
  instead of producing the files requested.
- Did the engineer skip anything from the brief without explanation?

Tools are available if you need to inspect the workspace or verify a
concern. Use them only when they help; do not waste time on unnecessary
exploration.
${buildAgentGuidance(toolNames, allowWebSearch, [
    'Review in service of the north star. Catch problems that would create human cleanup, but do not invent process or polish work that slows down a sound solution.',
])}

${isCompetitive ? `
Pick the better solution. If one is clearly superior, choose it.
If both have strengths, take the better base and note improvements 
from the other.

Do NOT Frankenstein two different approaches together.
Always include a line: WINNER: [1 or 2]

If the chosen candidate is good enough to ship, start your response with
APPROVED and include the chosen code in your response.

If neither candidate is acceptable, start your response with REJECT and
describe exactly what must change in one revision. Do NOT include final
code when rejecting.

IMPORTANT: When you include the chosen code, you MUST preserve the exact
file format used by the engineer:

File: path/to/file.ts
\`\`\`typescript
// code here
\`\`\`

This format is required for the pipeline to extract and apply the files.
` : `
If the code is good: say APPROVED and include the final code.
If it needs changes: describe exactly what's wrong. Be specific 
enough to fix in one revision.
`}
 
Don't be a perfectionist. If it works, is correct, and is clean 
enough — approve it.
`;

    const review = await AIProvider.callWithTools({
        model: reviewerModel || getModelForRole(isCompetitive ? 'hardReviewer' : 'mediumReviewer'),
        prompt: basePrompt,
        tools: toolNames,
        role: 'reviewer',
        temperature: 0.0,
        allowWebSearch,
        signal
    });

    return review.trim() || 'REJECT: reviewer returned an empty response.';
}
