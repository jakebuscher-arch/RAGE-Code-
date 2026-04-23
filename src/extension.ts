import * as vscode from 'vscode';
import path from 'node:path';
import { AIProvider } from './infra/providers.js';
import { SidebarProvider } from './ui/sidebar.js';
import { OfficeManager } from './office/officeManager.js';

export function activate(context: vscode.ExtensionContext) {
    console.log('RAGE Code V8 is now active!');

    const vsCodeContext = {
        getDiagnostics: async (filePath: string) => {
            const uri = vscode.Uri.file(filePath);
            const diagnostics = vscode.languages.getDiagnostics(uri);
            return diagnostics.map(d => ({
                line: d.range.start.line + 1,
                column: d.range.start.character + 1,
                message: d.message,
                severity: vscode.DiagnosticSeverity[d.severity],
                source: d.source
            }));
        },
        getActiveFile: async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return null;
            return {
                path: editor.document.uri.fsPath,
                content: editor.document.getText(),
                selection: editor.document.getText(editor.selection),
                cursor: editor.selection.active.line + 1
            };
        },
        getOpenFiles: async () => {
            const files: string[] = [];
            for (const group of vscode.window.tabGroups.all) {
                for (const tab of group.tabs) {
                    if (tab.input instanceof vscode.TabInputText) {
                        files.push(tab.input.uri.fsPath);
                    }
                }
            }
            return files;
        }
    };
    
    // Keep run logs in extension storage so workspace cwd changes cannot break persistence.
    const logDir = path.join(context.globalStorageUri.fsPath, 'rage-code', 'logs');
    const officeManager = new OfficeManager(vsCodeContext, { logDir });
    const sidebarProvider = new SidebarProvider(context.extensionUri, officeManager);

    AIProvider.setFlowListener((event) => {
        sidebarProvider.postMessage({ type: 'flowEvent', value: event });
    });

    officeManager.setProgressCallback((message: string) => {
        sidebarProvider.postMessage({ type: 'updateStatus', value: message });
    });

    officeManager.setFlowCallback((event) => {
        sidebarProvider.postMessage({ type: 'flowEvent', value: event });
    });

    officeManager.setTokenCallback((token: string) => {
        sidebarProvider.postMessage({ type: 'streamToken', value: token });
    });

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            'rage-code.sidebarView',
            sidebarProvider
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('rage-code.processMessage', async (
            message: string,
            webSearchEnabled?: boolean,
            mode?: string,
            teamLeadModel?: string,
            teamAdvisorModels?: string[],
            soloModel?: string,
            droidRageEnabled?: boolean
        ) => {
            try {
                const activeEditor = vscode.window.activeTextEditor;
                const activeFile = activeEditor ? {
                    path: activeEditor.document.uri.fsPath,
                    content: activeEditor.document.getText(),
                    selection: activeEditor.selection.isEmpty ? null : activeEditor.document.getText(activeEditor.selection),
                    languageId: activeEditor.document.languageId
                } : null;

                const response = await officeManager.handleUserMessage(message, activeFile, {
                    webSearchEnabled,
                    teamEnabled: mode === 'team',
                    teamLeadModel,
                    teamAdvisorModels,
                    mode,
                    soloModel,
                    droidRageEnabled
                });
                if (response) {
                    sidebarProvider.postMessage({ type: 'addResponse', value: response });
                }
            } catch (error: any) {
                sidebarProvider.postMessage({ type: 'hideStatus' });
                vscode.window.showErrorMessage(`Error processing message: ${error.message}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('rage-code.refreshChat', () => {
            sidebarProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('rage-code.stopProcess', () => {
            officeManager.cancel();
            sidebarProvider.postMessage({ type: 'addSystemMessage', value: 'Process stopped by user.' });
        })
    );
}

export function deactivate() {}
