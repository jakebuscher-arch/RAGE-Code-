(function() {
    const vscode = acquireVsCodeApi();
    const persistedState = vscode.getState() || {};
    const teamModelOptions = Array.isArray(window.__RAGE_TEAM_MODEL_OPTIONS__) ? window.__RAGE_TEAM_MODEL_OPTIONS__ : [];
    const messagesContainer = document.getElementById('messages');
    const chatInput = document.getElementById('chat-input');
    const sendButton = document.getElementById('send-button');
    const webSearchToggle = document.getElementById('web-search-toggle');
    const teamToggle = document.getElementById('team-toggle');
    const rageToggle = document.getElementById('rage-toggle');
    const droidrageToggle = document.getElementById('droidrage-toggle');
    const soloToggle = document.getElementById('solo-toggle');
    const teamConfig = document.getElementById('team-config');
    const teamCollapseToggle = document.getElementById('team-collapse-toggle');
    const teamConfigContent = document.getElementById('team-config-content');
    const soloConfig = document.getElementById('solo-config');
    const soloModelSelect = document.getElementById('solo-model-select');
    const teamLeadSelect = document.getElementById('team-lead-select');
    const teamAdvisorList = document.getElementById('team-advisor-list');
    const statusContainer = document.getElementById('status-container');
    const statusText = document.getElementById('status-text');
    const stopButton = document.getElementById('stop-button');
    const flowList = document.getElementById('flow-list');
    const flowSubtitle = document.getElementById('flow-subtitle');
    let webSearchEnabled = Boolean(persistedState.webSearchEnabled);
    let mode = persistedState.mode || 'team';
    let droidRageEnabled = Boolean(persistedState.droidRageEnabled);
    let teamConfigCollapsed = Boolean(persistedState.teamConfigCollapsed);
    let teamLeadModel = persistedState.teamLeadModel;
    let teamAdvisorModels = Array.isArray(persistedState.teamAdvisorModels) ? persistedState.teamAdvisorModels : [];
    let soloModel = persistedState.soloModel;

    function getDefaultLeadModel() {
        const preferred = teamModelOptions.find(option => option.defaultLead);
        return preferred ? preferred.id : (teamModelOptions[0] ? teamModelOptions[0].id : '');
    }

    function getDefaultAdvisorModels() {
        return teamModelOptions
            .filter(option => option.defaultAdvisor)
            .map(option => option.id)
            .filter(modelId => modelId !== getDefaultLeadModel());
    }

    function normalizeTeamState() {
        const validIds = new Set(teamModelOptions.map(option => option.id));
        if (!validIds.has(teamLeadModel)) {
            teamLeadModel = getDefaultLeadModel();
        }
        if (!Array.isArray(teamAdvisorModels)) {
            teamAdvisorModels = getDefaultAdvisorModels();
        }
        teamAdvisorModels = Array.from(new Set(teamAdvisorModels.filter(modelId => validIds.has(modelId) && modelId !== teamLeadModel)));
        if (!validIds.has(soloModel)) {
            soloModel = getDefaultLeadModel();
        }
    }

    function scrollToBottom() {
        messagesContainer.scrollTop = messagesContainer.scrollHeight;
    }

    function scrollFlowToBottom() {
        flowList.scrollTop = flowList.scrollHeight;
    }

    function addMessage(role, content) {
        if (!content) return;
        const div = document.createElement('div');
        div.className = `msg msg-${role}`;
        div.innerText = content;
        messagesContainer.appendChild(div);
        scrollToBottom();
    }

    function persistState() {
        vscode.setState({ webSearchEnabled, mode, droidRageEnabled, teamConfigCollapsed, teamLeadModel, teamAdvisorModels, soloModel });
    }

    function renderWebSearchToggle() {
        webSearchToggle.setAttribute('aria-pressed', webSearchEnabled ? 'true' : 'false');
        webSearchToggle.classList.toggle('active', webSearchEnabled);
        webSearchToggle.innerText = 'Search the Web';
        webSearchToggle.title = webSearchEnabled ? 'Web search is enabled for the next request.' : 'Web search is disabled for the next request.';
        persistState();
    }

    function renderDroidRageToggle() {
        droidrageToggle.setAttribute('aria-pressed', droidRageEnabled ? 'true' : 'false');
        droidrageToggle.classList.toggle('active', droidRageEnabled);
        droidrageToggle.title = droidRageEnabled ? 'Droid Rage is enabled.' : 'Droid Rage is disabled.';
        persistState();
    }

    function renderMode() {
        [teamToggle, rageToggle, soloToggle].forEach(btn => {
            btn.setAttribute('aria-pressed', 'false');
            btn.classList.remove('active');
        });

        if (mode === 'team') {
            teamToggle.setAttribute('aria-pressed', 'true');
            teamToggle.classList.add('active');
            teamConfig.classList.remove('hidden');
            soloConfig.classList.add('hidden');
        } else if (mode === 'rage') {
            rageToggle.setAttribute('aria-pressed', 'true');
            rageToggle.classList.add('active');
            teamConfig.classList.add('hidden');
            soloConfig.classList.add('hidden');
        } else if (mode === 'solo') {
            soloToggle.setAttribute('aria-pressed', 'true');
            soloToggle.classList.add('active');
            teamConfig.classList.add('hidden');
            soloConfig.classList.remove('hidden');
        }

        if (teamConfigCollapsed) {
            teamCollapseToggle.innerText = 'Expand';
            teamConfigContent.classList.add('hidden');
        } else {
            teamCollapseToggle.innerText = 'Collapse';
            teamConfigContent.classList.remove('hidden');
        }

        persistState();
    }

    function renderTeamConfig() {

        teamLeadSelect.innerHTML = '';
        teamModelOptions.forEach((option) => {
            const leadOption = document.createElement('option');
            leadOption.value = option.id;
            leadOption.innerText = option.label;
            leadOption.selected = option.id === teamLeadModel;
            teamLeadSelect.appendChild(leadOption);
        });

        teamAdvisorList.innerHTML = '';
        teamModelOptions.forEach((option) => {
            const advisorLabel = document.createElement('label');
            advisorLabel.className = 'team-advisor-option';

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = option.id;
            checkbox.checked = teamAdvisorModels.includes(option.id);
            checkbox.disabled = option.id === teamLeadModel;
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) {
                    teamAdvisorModels = Array.from(new Set([...teamAdvisorModels, option.id].filter(modelId => modelId !== teamLeadModel)));
                } else {
                    teamAdvisorModels = teamAdvisorModels.filter(modelId => modelId !== option.id);
                }
                persistState();
                renderTeamConfig();
            });

            const text = document.createElement('span');
            text.innerText = option.label;

            advisorLabel.appendChild(checkbox);
            advisorLabel.appendChild(text);
            teamAdvisorList.appendChild(advisorLabel);
        });

        soloModelSelect.innerHTML = '';
        teamModelOptions.forEach((option) => {
            const soloOp = document.createElement('option');
            soloOp.value = option.id;
            soloOp.innerText = option.label;
            soloOp.selected = option.id === soloModel;
            soloModelSelect.appendChild(soloOp);
        });

        persistState();
    }

    function sendMessage() {
        const text = chatInput.value.trim();
        if (!text) return;

        addMessage('user', text);
        vscode.postMessage({
            type: 'sendMessage',
            value: text,
            webSearchEnabled,
            droidRageEnabled,
            mode,
            teamLeadModel,
            teamAdvisorModels,
            soloModel
        });

        chatInput.value = '';
        chatInput.style.height = 'auto';
        showStatus('Working...');
    }

    function showStatus(text) {
        statusText.innerText = text;
        statusContainer.classList.remove('hidden');
    }

    function hideStatus() {
        statusContainer.classList.add('hidden');
    }

    function clearFlow() {
        flowList.innerHTML = '';
        flowSubtitle.innerText = 'Waiting for a run';
        const empty = document.createElement('div');
        empty.className = 'flow-empty';
        empty.innerText = 'No active run yet.';
        flowList.appendChild(empty);
    }

    function describeFlowEvent(event) {
        const badgeMap = {
            run_start: 'Run',
            status: 'Phase',
            call_start: 'Model',
            call_complete: 'Done',
            tool_call: 'Tool',
            tool_result: 'Tool',
            call_error: 'Error',
            run_complete: 'Complete'
        };

        const item = document.createElement('div');
        item.className = `flow-item flow-${event.phase}`;
        item.dataset.phase = event.phase;

        const badge = document.createElement('div');
        badge.className = 'flow-badge';
        badge.innerText = badgeMap[event.phase] || event.phase;

        const body = document.createElement('div');
        body.className = 'flow-body';

        const message = document.createElement('div');
        message.className = 'flow-message';
        message.innerText = event.message || `${event.phase}`;

        const meta = document.createElement('div');
        meta.className = 'flow-meta';
        const parts = [];
        if (event.role) parts.push(event.role);
        if (event.model) parts.push(event.model);
        if (event.tool) parts.push(`tool: ${event.tool}`);
        if (event.tools !== undefined) parts.push(`tools: ${event.tools}`);
        if (event.timestamp) parts.push(new Date(event.timestamp).toLocaleTimeString());
        meta.innerText = parts.join(' • ');

        body.appendChild(message);
        body.appendChild(meta);
        item.appendChild(badge);
        item.appendChild(body);

        const prevActive = flowList.querySelector('.flow-item.active');
        if (prevActive) prevActive.classList.remove('active');
        item.classList.add('active');

        const empty = flowList.querySelector('.flow-empty');
        if (empty) empty.remove();

        flowList.appendChild(item);
        flowSubtitle.innerText = `${event.role || 'unknown'}${event.model ? ` • ${event.model}` : ''}`;
        scrollFlowToBottom();
    }

    sendButton.addEventListener('click', sendMessage);

    webSearchToggle.addEventListener('click', () => {
        webSearchEnabled = !webSearchEnabled;
        renderWebSearchToggle();
    });

    [
        { btn: teamToggle, m: 'team' },
        { btn: rageToggle, m: 'rage' },
        { btn: soloToggle, m: 'solo' }
    ].forEach(({btn, m}) => {
        btn.addEventListener('click', () => {
            mode = m;
            renderMode();
        });
    });

    droidrageToggle.addEventListener('click', () => {
        droidRageEnabled = !droidRageEnabled;
        renderDroidRageToggle();
    });

    teamCollapseToggle.addEventListener('click', () => {
        teamConfigCollapsed = !teamConfigCollapsed;
        renderMode();
    });

    soloModelSelect.addEventListener('change', () => {
        soloModel = soloModelSelect.value;
        persistState();
        renderTeamConfig();
    });

    teamLeadSelect.addEventListener('change', () => {
        teamLeadModel = teamLeadSelect.value;
        teamAdvisorModels = teamAdvisorModels.filter(modelId => modelId !== teamLeadModel);
        persistState();
        renderTeamConfig();
    });

    stopButton.addEventListener('click', () => {
        vscode.postMessage({
            type: 'stopProcess'
        });
        addMessage('system', 'Process cancellation requested.');
        hideStatus();
    });

    chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    chatInput.addEventListener('input', () => {
        chatInput.style.height = 'auto';
        chatInput.style.height = Math.min(chatInput.scrollHeight, 150) + 'px';
    });

    window.addEventListener('message', event => {
        const message = event.data;
        switch (message.type) {
            case 'clearFlow':
                clearFlow();
                break;
            case 'flowEvent':
                if (message.value) {
                    if (message.value.phase === 'run_start') {
                        clearFlow();
                    }
                    describeFlowEvent(message.value);
                }
                break;
            case 'streamToken':
                let lastMsg = messagesContainer.querySelector('.msg-assistant:last-child.streaming');
                if (!lastMsg) {
                    lastMsg = document.createElement('div');
                    lastMsg.className = 'msg msg-assistant streaming';
                    messagesContainer.appendChild(lastMsg);
                    hideStatus();
                }
                lastMsg.innerText += message.value;
                scrollToBottom();
                break;
            case 'addResponse':
                const streamingMsg = messagesContainer.querySelector('.streaming');
                if (streamingMsg) {
                    streamingMsg.classList.remove('streaming');
                    if (message.value) streamingMsg.innerText = message.value;
                } else {
                    addMessage('assistant', message.value);
                }
                hideStatus();
                break;
            case 'addSystemMessage':
                addMessage('system', message.value);
                break;
            case 'updateStatus':
                showStatus(message.value);
                break;
            case 'hideStatus':
                hideStatus();
                break;
            case 'restoreMessage':
                addMessage(message.role, message.value);
                break;
        }
    });

    clearFlow();
    normalizeTeamState();
    if (mode === 'droidrage') {
        mode = 'team';
        droidRageEnabled = true;
    }
    renderWebSearchToggle();
    renderDroidRageToggle();
    renderMode();
    renderTeamConfig();
})();
