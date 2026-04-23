export type ModelRole =
    | 'officeManager'
    | 'easyWriter'
    | 'mediumWriter'
    | 'hardWriter'
    | 'teamLeadDefault'
    | 'teamAdvisorDefaults'
    | 'easyReviewer'
    | 'mediumReviewer'
    | 'hardReviewer'
    | 'escalationReviewer'
    | 'finalEscalation'
    | 'q2Interpreter'
    | 'q3Investigators'
    | 'q3Captain'
    | 'architecturePanel';

export const MODELS: Record<ModelRole, string | string[]> = {
    officeManager: 'openai/gpt-5.4-mini',

    easyWriter: ['nvidia/nemotron-3-super-120b-a12b', 'google/gemini-3.1-flash-lite-preview'],
    mediumWriter: ['openai/gpt-5.4-nano', 'x-ai/grok-4.1-fast'],
    hardWriter: ['openai/gpt-5.4-mini', 'google/gemini-3-flash-preview'],
    teamLeadDefault: 'openai/gpt-5.4',
    teamAdvisorDefaults: ['google/gemini-3.1-pro-preview', 'x-ai/grok-4.20', 'anthropic/claude-opus-4.7'],

    easyReviewer: 'x-ai/grok-4.20',
    mediumReviewer: 'x-ai/grok-4.20',
    hardReviewer: 'x-ai/grok-4.20',

    escalationReviewer: 'anthropic/claude-opus-4.6',
    finalEscalation: 'anthropic/claude-opus-4.6',

    q2Interpreter: ['openai/gpt-5.4-nano', 'google/gemini-3.1-flash-lite-preview'],
    q3Investigators: [
        'inception/mercury-2',
        'openai/gpt-5.4-mini',
        'nvidia/nemotron-3-super-120b-a12b',
        'google/gemini-3.1-flash-lite-preview'
    ],
    q3Captain: ['x-ai/grok-4.1-fast', 'google/gemini-3.1-pro-preview', 'anthropic/claude-opus-4.6'],

    architecturePanel: ['openai/gpt-5.4', 'google/gemini-3.1-pro-preview', 'anthropic/claude-opus-4.6'],
};

export interface TeamModelOption {
    id: string;
    label: string;
    defaultLead?: boolean;
    defaultAdvisor?: boolean;
}

export const TEAM_MODEL_OPTIONS: TeamModelOption[] = [
    { id: 'openai/gpt-5.4', label: 'GPT-5.4', defaultLead: true },
    { id: 'openai/gpt-5.4-mini', label: 'GPT-5.4 Mini' },
    { id: 'openai/gpt-5.4-nano', label: 'GPT-5.4 Nano' },
    { id: 'x-ai/grok-4.20', label: 'Grok 4.20', defaultAdvisor: true },
    { id: 'x-ai/grok-4.1-fast', label: 'Grok 4.1 Fast' },
    { id: 'anthropic/claude-opus-4.7', label: 'Claude Opus 4.7', defaultAdvisor: true },
    { id: 'anthropic/claude-opus-4.6', label: 'Claude Opus 4.6' },
    { id: 'google/gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', defaultAdvisor: true },
    { id: 'google/gemini-3.1-flash-lite-preview', label: 'Gemini 3.1 Flash Lite Preview' },
    { id: 'google/gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
    { id: 'nvidia/nemotron-3-super-120b-a12b', label: 'Nemotron 3 Super 120B A12B' },
    { id: 'inception/mercury-2', label: 'Mercury 2' },
];

export function getTeamModelOptions(): TeamModelOption[] {
    return TEAM_MODEL_OPTIONS;
}

export function isTeamModelOption(modelId: string): boolean {
    return TEAM_MODEL_OPTIONS.some(option => option.id === modelId);
}

export function getModelForRole(role: ModelRole): string {
    const entry = MODELS[role];
    if (Array.isArray(entry)) {
        return entry[0];
    }
    return entry;
}

export function getModelChainForRole(role: ModelRole): string[] {
    const entry = MODELS[role];
    return Array.isArray(entry) ? [...entry] : [entry];
}

export function getModelsForTier(role: ModelRole): string[] {
    return getModelChainForRole(role);
}
