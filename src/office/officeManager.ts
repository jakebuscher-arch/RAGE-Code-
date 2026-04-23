import { AIProvider, type FlowEvent, type PromptOptions } from '../infra/providers.js';
import { getModelChainForRole, getModelForRole, getModelsForTier, isTeamModelOption } from '../infra/models.js';
import { Logger, type RunResult } from '../infra/logger.js';
import { getToolNames, setLogDirResolver, setRuntimeOptionsResolver, setWorkspaceRootResolver, setVSCodeContext, VSCodeContext } from './tools.js';
import { runEngineeringPipeline, parseCodeBlocks, runTeamPipeline } from '../team/pipeline.js';
import { NORTH_STAR_SUMMARY, buildAgentGuidance, buildTeamLeadModeGuidance } from '../infra/agentGuidance.js';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let vscode: typeof import('vscode') | null = null;

try {
    vscode = require('vscode') as typeof import('vscode');
} catch {
    vscode = null;
}

export interface OfficeManagerOptions {
    workspaceRoot?: string;
    logDir?: string;
}

export interface MessageHandlingOptions {
    webSearchEnabled?: boolean;
    teamEnabled?: boolean;
    teamLeadModel?: string;
    teamAdvisorModels?: string[];
    mode?: string;
    soloModel?: string;
    droidRageEnabled?: boolean;
}

export class OfficeManager {
    private logger: Logger;
    private isCancelled: boolean = false;
    private abortController: AbortController | null = null;
    private onProgress?: (message: string) => void;
    private onFlow?: (event: FlowEvent) => void;
    private onToken?: (token: string) => void;
    private workspaceRoot: string = '';
    private webSearchEnabled: boolean = false;
    private droidRageEnabled: boolean = false;
    private teamEnabled: boolean = false;
    private teamLeadModel: string = getModelForRole('teamLeadDefault');
    private teamAdvisorModels: string[] = getModelsForTier('teamAdvisorDefaults');
    private conversationHistory: Array<{ role: 'user' | 'assistant', content: string }> = [];
    private pendingEngineering: { task: string, brief: string, plan: string } | null = null;

    constructor(vsCodeContext?: VSCodeContext, options: OfficeManagerOptions = {}) {
        if (vsCodeContext) {
            setVSCodeContext(vsCodeContext);
        }
        const detectedWorkspaceRoot = vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath || process.cwd();
        this.workspaceRoot = options.workspaceRoot ?? detectedWorkspaceRoot;
        this.logger = new Logger(options.logDir ?? path.join(this.workspaceRoot, 'logs'));
        setLogDirResolver(() => this.logger.getLogDir());
        setWorkspaceRootResolver(() => this.workspaceRoot);
        setRuntimeOptionsResolver(() => ({ allowWebSearch: this.webSearchEnabled }));
        this.normalizeTeamSettings();
        AIProvider.setLogger(this.logger);
        this.logger.log(`Workspace root: ${this.workspaceRoot} | log dir: ${this.logger.getLogDir()} | cwd: ${process.cwd()}`, 'info');
    }

    public getHistory() {
        return this.conversationHistory;
    }

    public setProgressCallback(callback: (message: string) => void) {
        this.onProgress = callback;
    }

    public setFlowCallback(callback: (event: FlowEvent) => void) {
        this.onFlow = callback;
    }

    public setTokenCallback(callback: (token: string) => void) {
        this.onToken = callback;
    }

    public cancel() {
        this.isCancelled = true;
        this.abortController?.abort();
    }

    private pushConversation(role: 'user' | 'assistant', content: string) {
        this.conversationHistory.push({ role, content });
    }

    private emitFlow(event: FlowEvent) {
        this.onFlow?.({
            ...event,
            timestamp: event.timestamp || new Date().toISOString()
        });
    }

    private isQuickGreeting(message: string) {
        const trimmed = message.trim();
        const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
        return wordCount > 0 && wordCount <= 3 && /^(hi|hello|hey|thanks|thank you|ok|sure|yes|no)\b/i.test(trimmed);
    }

    private normalizeTeamSettings() {
        if (!isTeamModelOption(this.teamLeadModel)) {
            this.teamLeadModel = getModelForRole('teamLeadDefault');
        }

        const seen = new Set<string>();
        this.teamAdvisorModels = this.teamAdvisorModels.filter(model => {
            if (!isTeamModelOption(model) || model === this.teamLeadModel || seen.has(model)) {
                return false;
            }
            seen.add(model);
            return true;
        });
    }

    private async callOfficeManager(options: Omit<PromptOptions, 'model'>): Promise<string> {
        return await AIProvider.callWithFallback({
            ...options,
            models: getModelChainForRole('officeManager')
        });
    }

    private async callOfficeManagerWithTools(options: Omit<PromptOptions, 'model'> & { tools: string[] }): Promise<string> {
        return await AIProvider.callWithToolsWithFallback({
            ...options,
            models: getModelChainForRole('officeManager')
        });
    }

    private async completeNonEngineeringRun(result: RunResult = 'shipped') {
        if (this.isCancelled) return;
        await this.logger.setResult(result, []);
    }

    async handleUserMessage(message: string, activeFile?: any, options: MessageHandlingOptions = {}): Promise<string> {
        this.isCancelled = false;
        this.abortController = new AbortController();
        const signal = this.abortController.signal;
        if (typeof options.webSearchEnabled === 'boolean') {
            this.webSearchEnabled = options.webSearchEnabled;
        }
        if (typeof options.teamEnabled === 'boolean') {
            this.teamEnabled = options.teamEnabled;
        }
        if (typeof options.droidRageEnabled === 'boolean') {
            this.droidRageEnabled = options.droidRageEnabled;
        }
        if (typeof options.teamLeadModel === 'string' && options.teamLeadModel.trim()) {
            this.teamLeadModel = options.teamLeadModel.trim();
        }
        if (Array.isArray(options.teamAdvisorModels)) {
            this.teamAdvisorModels = options.teamAdvisorModels.filter((model): model is string => typeof model === 'string' && model.trim().length > 0);
        }
        this.normalizeTeamSettings();
        const quickGreeting = this.isQuickGreeting(message);
        await this.logger.initRun(message);
        this.emitFlow({
            phase: 'run_start',
            role: this.teamEnabled ? 'team' : 'officeManager',
            model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
            message: `New request: ${message}`
        });

        if (this.pendingEngineering && /^(go|yes|proceed|do it|ship it|approved|go ahead)\s*[.!]?$/i.test(message.trim())) {
            return await this.executePendingEngineering(signal);
        }

        let contextMsg = activeFile
            ? `Developer has ${activeFile.path} open.\n\nContent:\n${activeFile.content}\n\nSelection:\n${activeFile.selection || 'none'}\n\nUser message: ${message}`
            : message;

        const mode = options.mode || (this.teamEnabled ? 'team' : 'officeManager');

        if (mode === 'rage') {
            // "Rage" mode represents the standard default RAGE AI pipeline!
            // It should route through Office Manager, so we DO NOT intercept it here.
            // It will naturally fall through to the rest of the method.
        }

        const userForces = {
            droidrage: /\bdroid\s*rage\b|\bswarm\b/i.test(message),
            hard: /hard\s*team|hard\s*mode|hard\s*tier/i.test(message),
            easy: /easy\s*team|easy\s*mode|easy\s*tier/i.test(message),
            godTier: /god\s*tier|architecture\s*panel|architect/i.test(message),
        };

        let investigationReport = '';
        if (this.droidRageEnabled || userForces.droidrage || mode === 'droidrage') {
            investigationReport = await this.runInvestigation(message, signal);
            contextMsg = `Internal DroidRage Investigation Report:\n${investigationReport}\n\n${contextMsg}`;
            if (mode === 'droidrage' || (!this.teamEnabled && mode !== 'solo' && !mode)) {
                this.pushConversation('user', contextMsg);
                return await this.answerInvestigation(message, investigationReport, signal);
            }
        }

        if (mode === 'solo') {
            const soloModel = options.soloModel || getModelForRole('officeManager');
            this.pushConversation('user', contextMsg);
            this.emitFlow({
                phase: 'status',
                role: 'solo',
                model: soloModel,
                message: 'Solo model running request directly'
            });
            const response = await AIProvider.call({
                model: soloModel,
                prompt: `You are answering the user's request. Provide a direct, helpful, and concise response.\n\n${contextMsg}`,
                role: 'solo',
                temperature: 0.2,
                signal
            });
            this.pushConversation('assistant', response);
            await this.compactHistoryIfNeeded();
            await this.completeNonEngineeringRun();
            this.emitFlow({
                phase: 'run_complete',
                role: 'solo',
                model: soloModel,
                message: 'Solo response complete'
            });
            return response;
        }

        if (this.teamEnabled) {
            return await this.handleTeamMessage(message, activeFile, signal);
        }

        if (quickGreeting) {
            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Direct conversational response'
            });
            this.pushConversation('user', message);
            return await this.answerDirectly(message, activeFile, signal);
        }



        this.pushConversation('user', contextMsg);
        await this.compactHistoryIfNeeded();

        if (this.onProgress) this.onProgress('Analyzing request...');
        this.emitFlow({
            phase: 'status',
            role: 'officeManager',
            model: getModelForRole('officeManager'),
            message: 'Analyzing request'
        });

        const historyContext = this.conversationHistory
            .map(h => `${h.role === 'user' ? 'Developer' : 'RAGE Code'}: ${h.content}`)
            .join('\n\n');
        const toolNames = getToolNames();

        if (userForces.godTier) {
            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Routing to architecture panel'
            });
            return await this.runArchitecture(message, signal);
        }

        const decisionPrompt = `
You are the RAGE Code Office Manager. A developer is talking to you.

Conversation history:
${historyContext}

${buildAgentGuidance(toolNames, this.webSearchEnabled, [
    'Route work in service of the north star. Use the lightest path that gets to the correct polished result fastest.',
])}

Decide how to handle this. Respond with ONE of these formats:

DIRECT: [your answer here]
Use this when you can answer without changing code - questions, explanations,
status checks, running a command. For simple file creation (an HTML page, a
script, a config), handle it yourself with write_file.

        ENGINEERING:
        TIER: [EASY / MEDIUM / HARD]
        Use this when code changes need to be compiled and verified.
        Two engineers will independently attempt the task and a reviewer picks the better result.
        If DroidRage findings exist, use them as internal engineering context.

        INVESTIGATE: [what to investigate]
        Use this when the developer wants a detailed code-backed explanation or
        root-cause analysis without code changes. DroidRage is an internal step only.
        If the developer explicitly asks to fix, repair, patch, or implement the
        problem, choose ENGINEERING and use DroidRage findings as internal context.

ARCHITECTURE: [what needs to be designed]
Use this for system-wide changes, fundamental redesigns, or tasks where multiple
valid approaches exist and need debate.

The developer may tell you which tier to use. ALWAYS listen to them:
- "use hard" -> TIER: HARD
- "run droid rage" -> INVESTIGATE
- "use the architecture panel" -> ARCHITECTURE

Developer's current message: "${message}"
${activeFile ? `Active file: ${activeFile.path}` : ''}
`;

        const decision = await this.callOfficeManagerWithTools({
            prompt: decisionPrompt,
            tools: toolNames,
            role: 'officeManager',
            temperature: 0.1,
            reasoningEffort: 'low',
            allowWebSearch: this.webSearchEnabled,
            signal
        });

        if (this.isCancelled) return 'Operation cancelled.';

        const lines = decision.trim();

        if (/^DIRECT/im.test(lines)) {
            const answer = lines.replace(/^DIRECT:\s*/i, '').trim();
            this.pushConversation('assistant', answer);
            await this.compactHistoryIfNeeded();
            await this.completeNonEngineeringRun();
            this.emitFlow({
                phase: 'run_complete',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Direct response complete'
            });
            return answer;
        }

        if (/^INVESTIGATE/im.test(lines)) {
            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Office manager asked for investigation'
            });
            const report = await this.runInvestigation(message, signal);
            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Investigation complete, answering developer'
            });
            return await this.answerInvestigation(message, report, signal);
        }

        if (/^ARCHITECTURE/im.test(lines)) {
            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Office manager asked for architecture synthesis'
            });
            return await this.runArchitecture(message, signal);
        }

        if (/^ENGINEERING/im.test(lines)) {
            const tierMatch = lines.match(/TIER:\s*(EASY|MEDIUM|HARD)/i);

            const tier = userForces.hard ? 'HARD' : userForces.easy ? 'EASY' : (tierMatch ? tierMatch[1].toUpperCase() : 'MEDIUM');
            const brief = contextMsg;

            this.emitFlow({
                phase: 'status',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: `Handing off to engineering tier ${tier} in compete mode`
            });
            return await this.handToEngineering(message, brief, tier, signal);
        }

        this.pushConversation('assistant', decision);
        await this.compactHistoryIfNeeded();
        await this.completeNonEngineeringRun();
        return decision;
    }

    private async answerDirectly(message: string, activeFile?: any, signal?: AbortSignal): Promise<string> {
        const isConversational = /^(hi|hello|hey|thanks|thank you|ok|sure|yes|no|what do you think)\b/i.test(message.trim());
        const toolNames = getToolNames();

        const prompt = `
    You are the Office Manager. You have full agency to fulfill the user's request. 
    If the user wants a file created or a command run, use your tools (write_file, run_command) to DO IT.

${buildAgentGuidance(toolNames, this.webSearchEnabled, [
    'You can answer, investigate, run commands, read code, or create files directly when that best serves the user.',
])}

    Developer message: "${message}"
    Active file context: ${activeFile ? activeFile.path : 'None'}
    `;

        if (!isConversational) {
            const response = await this.callOfficeManagerWithTools({
                prompt,
                tools: toolNames,
                role: 'officeManager',
                temperature: 0.3,
                allowWebSearch: this.webSearchEnabled,
                signal
            });
            this.pushConversation('assistant', response);
            await this.compactHistoryIfNeeded();
            await this.completeNonEngineeringRun();
            this.emitFlow({
                phase: 'run_complete',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Direct tool-assisted response complete'
            });
            return response;
        } else {
            const response = await AIProvider.callStreaming(
                {
                    model: getModelForRole('officeManager'),
                    prompt,
                    role: 'officeManager',
                    temperature: 0.3,
                    reasoningEffort: 'medium',
                    signal
                },
                (token) => this.onToken?.(token)
            );

            this.pushConversation('assistant', response);
            await this.compactHistoryIfNeeded();
            await this.completeNonEngineeringRun();
            this.emitFlow({
                phase: 'run_complete',
                role: 'officeManager',
                model: getModelForRole('officeManager'),
                message: 'Direct streamed response complete'
            });
            return response;
        }
    }

    private async runInvestigation(message: string, signal: AbortSignal): Promise<string> {
        const depth = /deep\s*dive|thorough|take your time/i.test(message) ? 'deep'
            : /quick|fast|glance|brief/i.test(message) ? 'quick'
            : 'normal';
        if (this.onProgress) this.onProgress('Launching DroidRage investigation...');
        this.emitFlow({
            phase: 'status',
            role: 'officeManager',
            model: getModelForRole('officeManager'),
            message: 'Launching DroidRage investigation'
        });
        const { runInvestigation } = await import('../investigate/droidrage.js');
        return await runInvestigation(message, this.workspaceRoot, signal, this.onProgress, depth, this.webSearchEnabled);
    }

    private async answerInvestigation(message: string, report: string, signal: AbortSignal): Promise<string> {
        const answer = await this.callOfficeManager({
            prompt: `You are the RAGE Code Office Manager.

North star:
${NORTH_STAR_SUMMARY}

The developer asked:
"${message}"

An internal DroidRage investigation produced this report:

${report}

Write the answer the developer should see.
- Do not paste or quote the internal report.
- Do not ask the developer to approve the findings or make a decision.
- Summarize the root cause in plain language.
- Say that the engineering team is taking over next if implementation is needed.
- Keep it concise and actionable.`,
            role: 'officeManager',
            temperature: 0.2,
            signal
        });

        this.pushConversation('assistant', answer);
        await this.compactHistoryIfNeeded();
        await this.completeNonEngineeringRun();
        this.emitFlow({
            phase: 'run_complete',
            role: 'officeManager',
            model: getModelForRole('officeManager'),
            message: 'Investigation response complete'
        });
        return answer;
    }

    private async handleTeamMessage(message: string, activeFile: any, signal: AbortSignal): Promise<string> {
        const contextMsg = activeFile
            ? `Developer has ${activeFile.path} open.\n\nContent:\n${activeFile.content}\n\nSelection:\n${activeFile.selection || 'none'}\n\nUser message: ${message}`
            : message;

        this.pushConversation('user', contextMsg);
        await this.compactHistoryIfNeeded();

        const historyContext = this.conversationHistory
            .map(h => `${h.role === 'user' ? 'Developer' : 'RAGE Code'}: ${h.content}`)
            .join('\n\n');
        const toolNames = getToolNames(['write_file']);

        if (this.onProgress) this.onProgress(`${this.teamLeadModel} is leading the request...`);
        this.emitFlow({
            phase: 'status',
            role: 'team',
            model: this.teamLeadModel,
            message: 'Team mode enabled, the selected lead model is handling the request'
        });

        const response = await AIProvider.callWithTools({
            model: this.teamLeadModel,
            prompt: `You are handling the developer's request in Team mode.

Conversation history:
${historyContext}

Current request:
${contextMsg}

${buildTeamLeadModeGuidance(toolNames, this.webSearchEnabled, this.teamAdvisorModels)}
`,
            tools: toolNames,
            role: 'team',
            temperature: 0.2,
            reasoningEffort: 'low',
            maxToolRounds: 0,
            allowWebSearch: this.webSearchEnabled,
            signal
        });

        const kickoff = parseTeamEngineeringKickoff(response);
        if (!kickoff) {
            const answer = response.trim();
            this.pushConversation('assistant', answer);
            await this.compactHistoryIfNeeded();
            await this.completeNonEngineeringRun();
            this.emitFlow({
                phase: 'run_complete',
                role: 'team',
                model: this.teamLeadModel,
                message: 'Team response complete'
            });
            return answer;
        }

        const tier = /easy\s*team|easy\s*mode|easy\s*tier/i.test(message)
            ? 'EASY'
            : /hard\s*team|hard\s*mode|hard\s*tier/i.test(message)
                ? 'HARD'
                : 'MEDIUM';
        return await this.handToEngineering(message, contextMsg, tier, signal, undefined, kickoff);
    }

    private async runArchitecture(message: string, signal: AbortSignal): Promise<string> {
        if (this.onProgress) this.onProgress('Architecture panel is debating...');
        this.emitFlow({
            phase: 'status',
            role: 'officeManager',
            model: getModelForRole('officeManager'),
            message: 'Architecture panel is debating'
        });
        const { runArchitecturePanel } = await import('../team/pipeline.js');
        const synthesis = await runArchitecturePanel(message, '', signal, this.webSearchEnabled);

        const response = `### Architecture Panel Synthesis\n\n${synthesis}\n\nWant me to implement this? Say **GO** or adjust the direction.`;
        this.pendingEngineering = { task: message, brief: synthesis, plan: synthesis };
        this.pushConversation('assistant', response);
        await this.compactHistoryIfNeeded();
        await this.completeNonEngineeringRun();
        this.emitFlow({
            phase: 'run_complete',
            role: 'officeManager',
            model: getModelForRole('officeManager'),
            message: 'Architecture synthesis complete'
        });
        return response;
    }

    private async executePendingEngineering(signal: AbortSignal): Promise<string> {
        if (!this.pendingEngineering) return 'Nothing pending.';
        const { task, brief } = this.pendingEngineering;
        this.pendingEngineering = null;
        return await this.handToEngineering(task, brief, 'HARD', signal);
    }

    private async handToEngineering(
        task: string, brief: string, tier: string, signal: AbortSignal, investigation?: string, teamKickoff?: { plan: string; reviewPrompt: string }
    ): Promise<string> {
        if (this.onProgress) this.onProgress('Engineering team is working...');
        this.emitFlow({
            phase: 'status',
            role: this.teamEnabled ? 'team' : 'officeManager',
            model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
            message: this.teamEnabled
                ? `Team execution started with ${this.teamLeadModel} (${tier})`
                : `Engineering handoff started for ${tier} tier compete run`
        });
        try {
            const result: any = this.teamEnabled
                ? await runTeamPipeline(
                    task,
                    brief,
                    this.workspaceRoot,
                    this.logger,
                    () => this.isCancelled,
                    this.onProgress,
                    signal,
                    investigation,
                    undefined,
                    this.webSearchEnabled,
                    teamKickoff,
                    this.teamLeadModel,
                    this.teamAdvisorModels
                )
                : await runEngineeringPipeline(
                    task,
                    brief,
                    tier as any,
                    this.workspaceRoot,
                    this.logger,
                    () => this.isCancelled,
                    this.onProgress,
                    signal,
                    investigation,
                    undefined,
                    this.webSearchEnabled
                );

            if (!result || this.isCancelled) return 'Stopped.';

            if (result.success) {
                const files = parseCodeBlocks(result.code).map((f: any) => f.path);
                const msg = `Done. Files updated: ${files.join(', ') || 'none'}`;
                this.pushConversation('assistant', msg);
                await this.compactHistoryIfNeeded();
                this.emitFlow({
                    phase: 'run_complete',
                    role: this.teamEnabled ? 'team' : 'officeManager',
                    model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
                    message: 'Engineering completed successfully'
                });
                return msg;
            } else if (!result.newlyBroken && result.baselineWasRed) {
                const msg = 'Done. Code compiled but pre-existing test failures remain.';
                this.pushConversation('assistant', msg);
                await this.compactHistoryIfNeeded();
                this.emitFlow({
                    phase: 'run_complete',
                    role: this.teamEnabled ? 'team' : 'officeManager',
                    model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
                    message: 'Engineering completed with pre-existing failures'
                });
                return msg;
            } else {
                const explanation = await AIProvider.call({
                    model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
                    prompt: `Engineering failed.

North star:
${NORTH_STAR_SUMMARY}

Error: ${result.verification?.error || ''}\n${result.verification?.stderr || ''}\nExplain briefly what went wrong and offer next steps.`,
                    role: this.teamEnabled ? 'team' : 'officeManager',
                    temperature: 0.2
                });
                this.pushConversation('assistant', explanation);
                await this.compactHistoryIfNeeded();
                this.emitFlow({
                    phase: 'run_complete',
                    role: this.teamEnabled ? 'team' : 'officeManager',
                    model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
                    message: 'Engineering failed'
                });
                return explanation;
            }
        } catch (error: any) {
            const msg = `Engineering failed: ${error.message}`;
            this.pushConversation('assistant', msg);
            await this.compactHistoryIfNeeded();
            this.emitFlow({
                phase: 'call_error',
                role: this.teamEnabled ? 'team' : 'officeManager',
                model: this.teamEnabled ? this.teamLeadModel : getModelForRole('officeManager'),
                message: msg
            });
            return msg;
        }
    }

    private async compactHistoryIfNeeded() {
        if (this.conversationHistory.length < 50) return;

        const recent = this.conversationHistory.slice(-20);
        const older = this.conversationHistory.slice(0, -20);

        const summary = await this.callOfficeManager({
            prompt: `Summarize this conversation history into a compact context paragraph.
Preserve: project names, file paths, decisions made, bugs found, fixes applied,
developer preferences, and anything the developer might reference later.
Drop: greetings, filler, repeated failed attempts.

The north star is:
${NORTH_STAR_SUMMARY}

${older.map(h => `${h.role}: ${h.content}`).join('\n\n')}`,
            role: 'compaction',
            temperature: 0.0
        });

        this.conversationHistory = [
            { role: 'assistant', content: `[Session context: ${summary}]` },
            ...recent
        ];
    }
}

function parseTeamEngineeringKickoff(response: string): { plan: string; reviewPrompt: string } | null {
    const trimmed = response.trim();
    if (!/^TEAM_ENGINEERING\b/i.test(trimmed)) {
        return null;
    }

    const planMatch = trimmed.match(/PLAN:\s*([\s\S]*?)(?:\nREVIEW_PROMPT:\s*|$)/i);
    const reviewPromptMatch = trimmed.match(/REVIEW_PROMPT:\s*([\s\S]*)$/i);

    const plan = planMatch?.[1]?.trim() || 'Use the existing codebase patterns, inspect the relevant files, implement the requested change, and keep the scope tight.';
    const reviewPrompt = reviewPromptMatch?.[1]?.trim() || `Review this implementation plan and call out bad assumptions, missing work, simpler better approaches, and anything likely to cause regressions.\n\nPlan:\n${plan}`;

    return { plan, reviewPrompt };
}
