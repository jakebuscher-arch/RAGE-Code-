import axios from 'axios';
import './runtimeEnv.js';
import { Logger } from './logger.js';
import { TOOLS } from '../office/tools.js';
import type { ToolEvent } from './logger.js';

export interface PromptOptions {
    model: string;
    prompt: string;
    system?: string;
    tools?: any[];
    role?: string;
    temperature?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    signal?: AbortSignal;
    timeoutMs?: number;
    maxToolRounds?: number;
    allowWebSearch?: boolean;
}

export interface FlowEvent {
    phase: 'run_start' | 'status' | 'call_start' | 'call_complete' | 'tool_call' | 'tool_result' | 'call_error' | 'run_complete';
    role?: string;
    model?: string;
    tool?: string;
    message: string;
    tools?: number;
    timestamp?: string;
}

export class AIProvider {
    private static logger = new Logger();
    private static flowListener?: (event: FlowEvent) => void;

    static setLogger(logger: Logger) {
        this.logger = logger;
    }

    static setFlowListener(listener?: (event: FlowEvent) => void) {
        this.flowListener = listener;
    }

    private static emitFlow(event: FlowEvent) {
        if (!this.flowListener) return;

        try {
            this.flowListener({
                ...event,
                timestamp: new Date().toISOString()
            });
        } catch (error: any) {
            this.logger.log(`Flow listener error: ${error?.message || error}`, 'warn');
        }
    }

    static getLogger() {
        return this.logger;
    }

    private static getHeaders() {
        const apiKey = process.env.OPENROUTER_API_KEY;
        if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set.');
        return {
            'Authorization': `Bearer ${apiKey}`,
            'HTTP-Referer': 'https://github.com/jacobbuscher/rage-code-v8',
            'X-Title': 'RAGE Code V8',
            'Content-Type': 'application/json'
        };
    }

    private static extractMessage(response: any, model: string) {
        const message = response?.data?.choices?.[0]?.message;
        if (!message) {
            const preview = typeof response?.data === 'string'
                ? response.data.slice(0, 1000)
                : JSON.stringify(response?.data)?.slice(0, 1000) || '';
            throw new Error(`OpenRouter returned no assistant message for ${model}: ${preview}`);
        }
        return message;
    }

    private static async safeLogModelCall(
        model: string,
        prompt: string,
        response: string,
        role: string = 'unknown',
        tools: ToolEvent[] = []
    ) {
        try {
            await this.logger.logModelCall(model, prompt, response, role, tools);
        } catch (error: any) {
            this.logger.log(`Failed to persist model call for ${model}: ${error?.message || error}`, 'warn');
        }
    }

    private static async safeLogToolEvent(event: Omit<ToolEvent, 'timestamp'>) {
        try {
            await this.logger.logToolEvent(event);
        } catch (error: any) {
            this.logger.log(`Failed to persist tool event for ${event.model}/${event.tool}: ${error?.message || error}`, 'warn');
        }
    }

    private static normalizeFallbackModels(models: string[]): string[] {
        return Array.from(new Set(models.map(model => model.trim()).filter(Boolean)));
    }

    private static formatFallbackFailure(prefix: string, models: string[], failures: string[]): Error {
        const detail = failures.length > 0 ? failures.join(' | ') : 'no fallback models were provided';
        return new Error(`${prefix} (${models.join(', ')}): ${detail}`);
    }

    static async call(options: PromptOptions): Promise<string> {
        this.logger.log(`Calling model: ${options.model}`, 'info');
        this.emitFlow({
            phase: 'call_start',
            role: options.role || 'unknown',
            model: options.model,
            message: `Calling ${options.model}`
        });
        try {
            const messages: any[] = [];
            if (options.system) messages.push({ role: 'system', content: options.system });
            messages.push({ role: 'user', content: options.prompt });

            const response = await axios.post(
                'https://openrouter.ai/api/v1/chat/completions',
                {
                    model: options.model,
                    messages,
                    ...(options.temperature !== undefined && { temperature: options.temperature }),
                    ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
                },
                { headers: this.getHeaders(), signal: options.signal }
            );

            const result = this.extractMessage(response, options.model)?.content || '';
            await this.safeLogModelCall(options.model, options.prompt, result, options.role);
            this.emitFlow({
                phase: 'call_complete',
                role: options.role || 'unknown',
                model: options.model,
                message: `Completed ${options.model}`
            });
            return result;
        } catch (error: any) {
            const msg = error.response?.data?.error?.message || error.message;
            this.logger.log(`Error calling ${options.model}: ${msg}`, 'error');
            this.emitFlow({
                phase: 'call_error',
                role: options.role || 'unknown',
                model: options.model,
                message: `Error calling ${options.model}: ${msg}`
            });
            throw new Error(`AI Call failed: ${msg}`);
        }
    }

    static async callWithFallback(options: Omit<PromptOptions, 'model'> & { models: string[] }): Promise<string> {
        const models = this.normalizeFallbackModels(options.models);
        if (models.length === 0) {
            throw this.formatFallbackFailure('All AI call models failed', [], []);
        }

        const failures: string[] = [];
        for (const model of models) {
            try {
                return await this.call({ ...options, model });
            } catch (error: any) {
                const message = error?.message || String(error);
                failures.push(`${model}: ${message}`);
                this.logger.log(`Fallback candidate failed for ${options.role || 'unknown'}: ${model} -> ${message}`, 'warn');
            }
        }

        throw this.formatFallbackFailure('All AI call models failed', models, failures);
    }

    static async callWithTools(options: PromptOptions & { tools: string[] }): Promise<string> {
        this.logger.log(`Calling model with tools: ${options.model}`, 'info');
        this.emitFlow({
            phase: 'call_start',
            role: options.role || 'unknown',
            model: options.model,
            tools: options.tools.length,
            message: `Calling ${options.model} with ${options.tools.length} tool${options.tools.length === 1 ? '' : 's'}`
        });

        const messages: any[] = [];
        if (options.system) messages.push({ role: 'system', content: options.system });
        messages.push({ role: 'user', content: options.prompt });

        const localToolDefinitions = options.tools.map((t: string) => {
            const tool = TOOLS[t as keyof typeof TOOLS] as any;
            return {
                type: 'function',
                function: {
                    name: t,
                    description: tool.description,
                    parameters: {
                        type: 'object',
                        properties: Object.keys(tool.parameters).reduce((acc: any, key) => {
                            acc[key] = { type: 'string', description: tool.parameters[key] };
                            return acc;
                        }, {}),
                        required: Object.keys(tool.parameters)
                    }
                }
            };
        });
        const toolDefinitions = options.allowWebSearch
            ? [
                ...localToolDefinitions,
                {
                    type: 'openrouter:web_search',
                    parameters: {
                        max_results: 5,
                        max_total_results: 15,
                        search_context_size: 'medium'
                    }
                }
            ]
            : localToolDefinitions;

        try {
            let response = await axios.post(
                'https://openrouter.ai/api/v1/chat/completions',
                {
                    model: options.model,
                    messages,
                    tools: toolDefinitions,
                    ...(options.temperature !== undefined && { temperature: options.temperature }),
                    ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
                },
                { headers: this.getHeaders(), signal: options.signal }
            );

            let message = this.extractMessage(response, options.model);
            const toolEvents: ToolEvent[] = [];
            let iterations = 0;
            const maxToolRounds = options.maxToolRounds ?? 50;
            const startTime = Date.now();
            const timeoutMs = options.timeoutMs || 0;

            while (message.tool_calls?.length && (maxToolRounds <= 0 || iterations < maxToolRounds)) {
                iterations++;

                if (timeoutMs > 0 && Date.now() - startTime > timeoutMs) {
                    this.logger.log(
                        `Time budget expired for ${options.model} (${options.role || 'unknown'}) after ${iterations} tool rounds`,
                        'info'
                    );
                    messages.push({
                        role: 'user',
                        content: 'TIME IS UP. Stop investigating. Report everything you found RIGHT NOW. Include file names, line numbers, and what you observed. Partial findings are valuable.'
                    });
                    response = await axios.post(
                        'https://openrouter.ai/api/v1/chat/completions',
                        {
                            model: options.model,
                            messages,
                            tools: toolDefinitions,
                            ...(options.temperature !== undefined && { temperature: options.temperature }),
                            ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
                        },
                        { headers: this.getHeaders(), signal: options.signal }
                    );
                    message = this.extractMessage(response, options.model);
                    break;
                }

                messages.push(message);

                for (const toolCall of message.tool_calls) {
                    const functionCall = toolCall.function;
                    const name = functionCall?.name as keyof typeof TOOLS;
                    const args = functionCall?.arguments
                        ? JSON.parse(functionCall.arguments || '{}')
                        : {};
                    this.logger.log(`Executing tool: ${name} with args: ${JSON.stringify(args)}`, 'info');
                    this.emitFlow({
                        phase: 'tool_call',
                        role: options.role || 'unknown',
                        model: options.model,
                        tool: String(name),
                        message: `Tool call: ${String(name)}`
                    });

                    let result: string;
                    let success = true;
                    let errorMessage: string | undefined;
                    try {
                        const tool = TOOLS[name] as any;
                        if (!tool) {
                            throw new Error(`Unsupported client-side tool: ${String(name)}`);
                        }
                        const paramNames = Object.keys(tool.parameters);
                        const orderedArgs = paramNames.map(p => {
                            const val = args[p];
                            if (val === 'true') return true;
                            if (val === 'false') return false;
                            if (/^\d+$/.test(val) && /timeout|limit|count|number|ms/i.test(p)) return Number(val);
                            return val;
                        });
                        const resultVal = await tool.fn(...orderedArgs);
                        result = typeof resultVal === 'string' ? resultVal : JSON.stringify(resultVal);
                    } catch (e: any) {
                        success = false;
                        errorMessage = e.message;
                        result = `Error: ${e.message}`;
                    }

                    const event: ToolEvent = {
                        role: options.role || 'unknown',
                        model: options.model,
                        tool: String(name),
                        args: args as Record<string, unknown>,
                        result,
                        success,
                        error: errorMessage,
                        timestamp: new Date()
                    };
                    toolEvents.push(event);
                    await this.safeLogToolEvent({
                        role: event.role,
                        model: event.model,
                        tool: event.tool,
                        args: event.args,
                        result: event.result,
                        success: event.success,
                        error: event.error
                    });
                    this.emitFlow({
                        phase: 'tool_result',
                        role: options.role || 'unknown',
                        model: options.model,
                        tool: String(name),
                        message: success
                            ? `Tool result from ${String(name)}`
                            : `Tool error from ${String(name)}: ${errorMessage || 'unknown error'}`
                    });

                    messages.push({ role: 'tool', tool_call_id: toolCall.id, content: result });
                }

                response = await axios.post(
                    'https://openrouter.ai/api/v1/chat/completions',
                    { model: options.model, messages, tools: toolDefinitions,
                      ...(options.temperature !== undefined && { temperature: options.temperature }),
                      ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
                    },
                    { headers: this.getHeaders(), signal: options.signal }
                );
                message = this.extractMessage(response, options.model);
            }

            if (maxToolRounds > 0 && iterations >= maxToolRounds) {
                this.logger.log(`Circuit breaker: ${options.model} hit ${maxToolRounds} iterations`, 'warn');
            }

            const finalText = message.content || '';
            await this.safeLogModelCall(options.model, options.prompt, finalText, options.role, toolEvents);
            this.emitFlow({
                phase: 'call_complete',
                role: options.role || 'unknown',
                model: options.model,
                tools: options.tools.length,
                message: `Completed ${options.model}`
            });
            return finalText;
        } catch (error: any) {
            const msg = error.response?.data?.error?.message || error.message;
            this.logger.log(`Error calling ${options.model} with tools: ${msg}`, 'error');
            this.emitFlow({
                phase: 'call_error',
                role: options.role || 'unknown',
                model: options.model,
                tools: options.tools.length,
                message: `Error calling ${options.model} with tools: ${msg}`
            });
            throw new Error(`AI Tool Call failed: ${msg}`);
        }
    }

    static async callWithToolsWithFallback(options: Omit<PromptOptions, 'model'> & { models: string[], tools: string[] }): Promise<string> {
        const models = this.normalizeFallbackModels(options.models);
        if (models.length === 0) {
            throw this.formatFallbackFailure('All AI tool-call models failed', [], []);
        }

        const failures: string[] = [];
        for (const model of models) {
            try {
                return await this.callWithTools({ ...options, model });
            } catch (error: any) {
                const message = error?.message || String(error);
                failures.push(`${model}: ${message}`);
                this.logger.log(`Fallback tool candidate failed for ${options.role || 'unknown'}: ${model} -> ${message}`, 'warn');
            }
        }

        throw this.formatFallbackFailure('All AI tool-call models failed', models, failures);
    }

    static async callStreaming(options: PromptOptions, onToken: (token: string) => void): Promise<string> {
        const messages: any[] = [];
        if (options.system) messages.push({ role: 'system', content: options.system });
        messages.push({ role: 'user', content: options.prompt });

        this.emitFlow({
            phase: 'call_start',
            role: options.role || 'unknown',
            model: options.model,
            message: `Streaming ${options.model}`
        });

        let response;
        try {
            response = await axios.post(
                'https://openrouter.ai/api/v1/chat/completions',
                {
                    model: options.model,
                    messages,
                    stream: true,
                    ...(options.temperature !== undefined && { temperature: options.temperature }),
                    ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
                },
                { headers: this.getHeaders(), responseType: 'stream', signal: options.signal }
            );
        } catch (error: any) {
            const msg = error.response?.data?.error?.message || error.message;
            this.emitFlow({
                phase: 'call_error',
                role: options.role || 'unknown',
                model: options.model,
                message: `Streaming error for ${options.model}: ${msg}`
            });
            throw error;
        }

        let fullText = '';
        return new Promise((resolve, reject) => {
            let buffer = '';
            response.data.on('data', (chunk: Buffer) => {
                buffer += chunk.toString('utf8');
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || !trimmed.startsWith('data: ')) continue;
                    const payload = trimmed.slice(6).trim();
                    if (!payload || payload === '[DONE]') continue;
                    try {
                        const data = JSON.parse(payload);
                        const content = data.choices[0]?.delta?.content || '';
                        if (content) { fullText += content; onToken(content); }
                    } catch (e: any) {
                        this.logger.log(`Streaming JSON parse error ignored: ${e?.message || e}`, 'warn');
                    }
                }
            });
            response.data.on('end', () => {
                if (buffer.trim()) {
                    const trimmed = buffer.trim();
                    if (trimmed.startsWith('data: ')) {
                        try {
                            const data = JSON.parse(trimmed.slice(6));
                            const content = data.choices[0]?.delta?.content || '';
                            if (content) { fullText += content; onToken(content); }
                        } catch (e: any) {
                            this.logger.log(`Streaming JSON parse error ignored: ${e?.message || e}`, 'warn');
                        }
                    }
                }
                void this.safeLogModelCall(options.model, options.prompt, fullText, options.role);
                this.emitFlow({
                    phase: 'call_complete',
                    role: options.role || 'unknown',
                    model: options.model,
                    message: `Completed streaming ${options.model}`
                });
                resolve(fullText);
            });
            response.data.on('error', (err: any) => {
                this.emitFlow({
                    phase: 'call_error',
                    role: options.role || 'unknown',
                    model: options.model,
                    message: `Streaming error for ${options.model}: ${err?.message || err}`
                });
                reject(err);
            });
        });
    }
}
