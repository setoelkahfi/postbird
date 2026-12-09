var dom: typeof import('../../../lib/dom') = require('../../../lib/dom');

// Every connection tab has its own pane; events are routed to the one that owns the session.
const agentPanes: Set<Agent> = new Set();

/** The host calls this with ACP payloads, untouched. */
function dispatchAgentEvent (type: string, payload: any) {
  const sessionId = type === 'permission_requested' ? payload.request.sessionId
    : (payload.sessionId || payload.session_id);
  agentPanes.forEach(pane => {
    if (pane.sessionId === sessionId) pane.onAgentEvent(type, payload);
  });
}

class Agent extends PaneBase {

  sessionId: string | null
  connectionKey: string
  busy: boolean
  messages: Map<string, HTMLElement>
  working: HTMLElement
  markdown: Map<HTMLElement, string> = new Map()
  pendingRender: Set<HTMLElement> = new Set()

  get rpc (): any {
    return (window as any).__postbirdRpc;
  }

  find<T extends HTMLElement = HTMLElement> (selector: string): T {
    return dom.$<T>(selector, this.content[0])!;
  }

  renderTab () {
    if (this.content) {
      // The user may have switched database since the session was opened.
      if (this.currentKey() !== this.connectionKey) this.start();
      return;
    }
    this.renderViewToPane('agent', 'agent_tab');
    this.setUnchangeable();
    this.working = document.createElement('div');
    this.working.className = 'agent-entry agent-working';
    this.working.setAttribute('role', 'status');
    this.working.append('Working', ...[0, 1, 2].map(() => {
      const dot = document.createElement('span');
      dot.className = 'agent-dot';
      dot.textContent = '.';
      return dot;
    }));
    (window as any).__postbirdAgentEvent = dispatchAgentEvent;
    agentPanes.add(this);

    this.find('.agent-composer').addEventListener('submit', e => {
      e.preventDefault();
      this.send();
    });
    this.find('.agent-input').addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send();
      }
    });
    this.find<HTMLSelectElement>('.agent-history').addEventListener('change', e => {
      const id = (e.target as HTMLSelectElement).value;
      if (id) this.openSession(id);
    });
    this.find<HTMLInputElement>('.agent-allow-rows').addEventListener('change', e => {
      const allowRows = (e.target as HTMLInputElement).checked;
      window.localStorage.setItem(this.rowsSettingKey(), allowRows ? '1' : '0');
      if (this.sessionId) this.rpc.agentSetRowAccess({ sessionId: this.sessionId, allowRows });
    });

    this.start();
  }

  /** Names the connection across restarts. With SSH, host and port are a random tunnel. */
  currentKey (): string {
    const options: any = this.handler.connection.options || {};
    return [
      options.user, options.ssh_host || '', options._originalHost || options.host,
      options._originalPort || options.port, this.handler.database || options.database
    ].join('|');
  }

  /** The same settings the app's own queries use, for the database selected now. */
  connectionConfig (): any {
    return (this.handler.connection.connection as any).config;
  }

  rowsSettingKey (): string {
    return `postbird:agentRows:${this.connectionKey}`;
  }

  async start () {
    this.connectionKey = this.currentKey();
    this.find<HTMLInputElement>('.agent-allow-rows').checked =
      window.localStorage.getItem(this.rowsSettingKey()) === '1';

    const status = await this.rpc.agentStatus();
    this.setSignedIn(status.has_key);
    if (!status.available) {
      this.resetTranscript();
      this.showNotice('The agent is not included in this build.', false);
      return;
    }
    await this.openSession();
  }

  resetTranscript () {
    this.sessionId = null;
    this.messages = new Map();
    this.markdown = new Map();
    this.pendingRender.clear();
    this.find('.agent-transcript').textContent = '';
    this.find('.agent-config').textContent = '';
    this.setBusy(false);
  }

  newSession () {
    return this.openSession();
  }

  async openSession (sessionId?: string) {
    if (this.busy) await this.stop();
    this.resetTranscript();
    this.showNotice(null);
    // A reopened session replays its history before the call returns.
    this.sessionId = sessionId || null;
    try {
      const opened = await this.rpc.agentOpenSession({
        config: this.connectionConfig(),
        connectionKey: this.connectionKey,
        allowRows: this.find<HTMLInputElement>('.agent-allow-rows').checked,
        sessionId
      });
      this.sessionId = opened.session_id;
      this.setSignedIn(true);
      this.renderConfigOptions(opened.config_options);
      await this.refreshHistory();
    } catch (error) {
      this.sessionId = null;
      this.showError(error);
    }
  }

  async refreshHistory () {
    const all = await this.rpc.agentListSessions({ connectionKey: this.connectionKey });
    // Opening the tab starts a session; the ones never written to have no title.
    const sessions = all.filter((s: any) => s.title);
    const select = this.find<HTMLSelectElement>('.agent-history');
    select.textContent = '';
    select.appendChild(new Option('History…', ''));
    sessions.forEach((s: any) => {
      select.appendChild(new Option(s.title, s.session_id));
    });
    select.value = sessions.some((s: any) => s.session_id === this.sessionId) ? this.sessionId! : '';
  }

  renderConfigOptions (options: any[]) {
    const container = this.find('.agent-config');
    container.textContent = '';
    (options || []).forEach(option => {
      let input: HTMLInputElement | HTMLSelectElement;
      if (option.type === 'select') {
        input = document.createElement('select');
        (option.options || []).flatMap((o: any) => o.options || [o]).forEach((o: any) => {
          input.appendChild(new Option(o.name, o.value));
        });
        input.value = option.currentValue;
      } else if (option.type === 'boolean') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(option.currentValue);
      } else {
        return;
      }
      input.addEventListener('change', async () => {
        const value = option.type === 'boolean' ? (input as HTMLInputElement).checked : input.value;
        try {
          const res = await this.rpc.agentSetConfigOption({ sessionId: this.sessionId, configId: option.id, value });
          this.renderConfigOptions(res.config_options);
        } catch (error) {
          this.showError(error);
        }
      });
      const label = document.createElement('label');
      label.title = option.description || option.name;
      if (option.type === 'boolean') {
        label.append(input, ` ${option.name}`);
      } else {
        label.append(input);
      }
      container.appendChild(label);
    });
  }

  async send () {
    const input = this.find<HTMLTextAreaElement>('.agent-input');
    const text = input.value.trim();
    if (!text || this.busy) return;
    if (!this.sessionId) {
      await this.openSession();
      if (!this.sessionId) return;
    }
    input.value = '';
    this.addEntry('user').textContent = text;
    this.setBusy(true);
    try {
      await this.rpc.agentPrompt({ sessionId: this.sessionId, text });
    } catch (error) {
      this.setBusy(false);
      this.showError(error);
    }
  }

  async stop () {
    if (this.sessionId) await this.rpc.agentCancel({ sessionId: this.sessionId });
  }

  async signIn () {
    this.showNotice('Finish signing in in your browser…', false);
    try {
      await this.rpc.agentAuthenticate();
      await this.openSession();
    } catch (error: any) {
      this.showNotice(String(error?.message || error), true);
    }
  }

  async signOut () {
    try {
      await this.rpc.agentLogout();
      this.resetTranscript();
      this.setSignedIn(false);
      this.showNotice('Signed out.', true);
    } catch (error) {
      this.showError(error);
    }
  }

  setSignedIn (signedIn: boolean) {
    this.find('.agent-sign-out').hidden = !signedIn;
  }

  setBusy (busy: boolean) {
    this.busy = busy;
    this.find('.agent-send').hidden = busy;
    this.find('.agent-stop').hidden = !busy;
    if (busy) {
      this.working.hidden = false;
      this.find('.agent-transcript').appendChild(this.working);
      this.scrollTranscript();
    } else {
      this.working.remove();
    }
  }

  /** The indicator hides while a permission prompt waits for the user. */
  syncWorking () {
    this.working.hidden = dom.$$('.agent-permission', this.content[0]).length > 0;
  }

  showNotice (text: string | null, offerSignIn: boolean = false) {
    this.find('.agent-notice').hidden = !text;
    this.find('.agent-notice-text').textContent = text || '';
    this.find('.agent-sign-in').hidden = !offerSignIn;
  }

  showError (error: any) {
    const message = String(error?.message || error);
    if (message.includes('auth_required')) {
      this.setSignedIn(false);
      this.showNotice('Sign in to use the agent.', true);
    } else {
      this.addEntry('error').textContent = message;
    }
  }

  // Model and database text goes in as textContent, except assistant replies, which go
  // through the Query pane's markdown sanitizer.
  addEntry (kind: string): HTMLElement {
    const node = document.createElement('div');
    node.className = `agent-entry agent-${kind}`;
    const transcript = this.find('.agent-transcript');
    // The working indicator stays the last row.
    if (this.working && this.working.parentNode === transcript) {
      transcript.insertBefore(node, this.working);
    } else {
      transcript.appendChild(node);
    }
    this.scrollTranscript();
    return node;
  }

  scrollTranscript () {
    const transcript = this.find('.agent-transcript');
    transcript.scrollTop = transcript.scrollHeight;
  }

  onAgentEvent (type: string, payload: any) {
    if (type === 'session_update') {
      this.onSessionUpdate(payload.update);
    } else if (type === 'permission_requested') {
      this.askPermission(payload.requestId, payload.request);
    } else if (type === 'turn_ended') {
      this.setBusy(false);
      dom.$$('.agent-permission', this.content[0]).forEach(node => node.remove());
      this.flushMarkdown();
      if (payload.error) this.showError(payload.error);
      this.refreshHistory().catch(error => console.warn('[Agent] history', error));
    } else if (type === 'open_query') {
      this.openQuery(payload.sql);
    }
  }

  onSessionUpdate (update: any) {
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' || kind === 'user_message_chunk' || kind === 'agent_thought_chunk') {
      if (update.content?.type !== 'text') return;
      const role = kind === 'user_message_chunk' ? 'user' : kind === 'agent_thought_chunk' ? 'thought' : 'assistant';
      const key = `${role}:${update.messageId || ''}`;
      let last = this.find('.agent-transcript').lastElementChild;
      if (last === this.working) last = last.previousElementSibling;
      let node = this.messages.get(key);
      // Chunks join the message they continue, never one above a later entry.
      if (!node || node !== last) {
        node = this.addEntry(role);
        this.messages.set(key, node);
      }
      if (role === 'assistant') {
        this.markdown.set(node, (this.markdown.get(node) || '') + update.content.text);
        this.scheduleMarkdown(node);
      } else {
        node.textContent += update.content.text;
      }
      this.scrollTranscript();
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const key = `tool:${update.toolCallId}`;
      let node = this.messages.get(key);
      if (!node) {
        node = this.addEntry('tool');
        this.messages.set(key, node);
      }
      if (update.title) node.setAttribute('data-title', update.title);
      if (update.status) node.setAttribute('data-status', update.status);
      node.textContent = `${node.getAttribute('data-title') || 'Tool'} · ${(node.getAttribute('data-status') || 'pending').replace('_', ' ')}`;
    } else if (kind === 'plan') {
      let node = this.messages.get('plan');
      if (!node) {
        node = this.addEntry('plan');
        this.messages.set('plan', node);
      }
      node.textContent = (update.entries || [])
        .map((e: any) => `${e.status === 'completed' ? '✓' : '•'} ${e.content}`).join('\n');
    }
  }

  /** Re-renders a streaming reply at most once a frame. */
  scheduleMarkdown (node: HTMLElement) {
    if (this.pendingRender.has(node)) return;
    this.pendingRender.add(node);
    requestAnimationFrame(() => {
      if (this.pendingRender.delete(node)) this.renderMarkdown(node);
    });
  }

  flushMarkdown () {
    this.pendingRender.forEach(node => this.renderMarkdown(node));
    this.pendingRender.clear();
  }

  renderMarkdown (node: HTMLElement) {
    node.innerHTML = this.view.queryPane.formatMarkdownText(this.markdown.get(node) || '');
    dom.$$<HTMLAnchorElement>('a[href]', node).forEach(link => {
      link.addEventListener('click', e => {
        e.preventDefault();
        this.rpc.openExternal({ url: link.getAttribute('href') });
      });
    });
    this.scrollTranscript();
  }

  askPermission (requestId: string, request: any) {
    const node = this.addEntry('permission');
    const title = document.createElement('strong');
    title.textContent = request.toolCall?.title || 'Allow this action?';
    node.appendChild(title);
    const detail = (request.toolCall?.content || []).map((c: any) => c.content?.text).filter(Boolean).join('\n');
    if (detail) {
      const pre = document.createElement('pre');
      pre.textContent = detail;
      node.appendChild(pre);
    }
    // "Always allow" would let later queries, including ones that send rows to the
    // model, run without asking. Every action asks, so only the one-shot choices show.
    (request.options || []).filter((option: any) => option.kind !== 'allow_always').forEach((option: any) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = option.name;
      button.addEventListener('click', () => {
        this.rpc.agentRespondPermission({ requestId, optionId: option.optionId });
        node.remove();
        this.syncWorking();
      });
      node.appendChild(button);
    });
    this.syncWorking();
    this.scrollTranscript();
  }

  /** The SQL lands in the editor. Running it is the user's call. */
  openQuery (sql: string) {
    this.view.showTab('query');
    this.view.queryPane.openSqlInNewTab(sql, 'Agent');
  }
}

module.exports = Agent;
