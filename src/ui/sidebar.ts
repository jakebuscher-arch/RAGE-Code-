import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { getTeamModelOptions } from '../infra/models.js';
import { OfficeManager } from '../office/officeManager.js';

export class SidebarProvider implements vscode.WebviewViewProvider {
    private _view?: vscode.WebviewView;
    private _messageQueue: any[] = [];

    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _officeManager: OfficeManager
    ) {}

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ) {
        void context;
        void _token;
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri]
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        // Restore history
        const history = this._officeManager.getHistory();
        history.forEach(msg => {
            webviewView.webview.postMessage({
                type: 'restoreMessage',
                role: msg.role,
                value: msg.content
            });
        });

        while (this._messageQueue.length > 0) {
            webviewView.webview.postMessage(this._messageQueue.shift());
        }

        webviewView.webview.onDidReceiveMessage(async (data) => {
            switch (data.type) {
                case 'onInfo': {
                    if (!data.value) { return; }
                    vscode.window.showInformationMessage(data.value);
                    break;
                }
                case 'onError': {
                    if (!data.value) { return; }
                    vscode.window.showErrorMessage(data.value);
                    break;
                }
                case 'sendMessage': {
                    // This will be handled by the Office Manager
                    vscode.commands.executeCommand(
                        'rage-code.processMessage',
                        data.value,
                        Boolean(data.webSearchEnabled),
                        data.mode,
                        data.teamLeadModel,
                        Array.isArray(data.teamAdvisorModels) ? data.teamAdvisorModels : [],
                        data.soloModel,
                        Boolean(data.droidRageEnabled)
                    );
                    break;
                }
                case 'stopProcess': {
                    vscode.commands.executeCommand('rage-code.stopProcess');
                    break;
                }
            }
        });
    }

    public refresh() {
        if (this._view) {
            this._view.webview.html = this._getHtmlForWebview(this._view.webview);
        }
    }

    public postMessage(message: any) {
        if (this._view) {
            this._view.webview.postMessage(message);
        } else {
            this._messageQueue.push(message);
        }
    }

    private _getHtmlForWebview(webview: vscode.Webview) {
        const styleResetUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'reset.css'));
        const styleVSCodeUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'vscode.css'));
        const styleMainUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat.css'));
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat.js'));

        const htmlPath = path.join(this._extensionUri.fsPath, 'media', 'chat.html');
        let html = fs.readFileSync(htmlPath, 'utf8');

        html = html.replace('{{styleResetUri}}', styleResetUri.toString());
        html = html.replace('{{styleVSCodeUri}}', styleVSCodeUri.toString());
        html = html.replace('{{styleMainUri}}', styleMainUri.toString());
        html = html.replace('{{scriptUri}}', scriptUri.toString());
        html = html.replace('{{teamModelOptions}}', JSON.stringify(getTeamModelOptions()));

        return html;
    }
}
