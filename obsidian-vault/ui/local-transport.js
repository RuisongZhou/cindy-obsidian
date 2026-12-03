// Only the native workbench loads this module. The MCP workbench uses the host SDK.
const channelName = 'obsidian-local-workbench-v1';
const receiptKey = 'obsidian-local-workbench-pending-write-v1';

export class LocalWorkbench {
  #channel = new BroadcastChannel(channelName);
  #pending = new Map();
  #context = { locale: navigator.language };

  constructor() {
    this.#channel.onmessage = ({ data }) => {
      if (data?.kind === 'result') this.#pending.get(data.id)?.(data.result);
    };
    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      void Promise.resolve(this.onteardown?.()).finally(() => this.#channel.close());
    });
  }

  async connect() {
    const wake = await fetch('/wake');
    if (!wake.ok) throw new Error('Could not wake the Obsidian plugin');
    // Wake can return while main.js is still starting. Only the handshake
    // is retried; an actual tool request is always sent once.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await this.callServerTool({ name: 'ping', arguments: {} }, { timeout: 250 });
        void this.#loadLocale();
        return;
      } catch (error) {
        if (attempt === 9) throw error;
      }
    }
  }

  async #loadLocale() {
    try {
      const result = await fetch('/app-context');
      if (!result.ok) return;
      const { context } = await result.json();
      this.#context.locale = context?.uiLocale ?? context?.locale ?? navigator.language;
      this.onhostcontextchanged?.();
    } catch {
      // Keep the system locale if host context cannot be loaded.
    }
  }

  getHostContext() {
    return this.#context;
  }

  callServerTool({ name, arguments: args }, { timeout, signal }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const id = crypto.randomUUID();
      const finish = (callback, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.#pending.delete(id);
        callback(value);
      };
      const abort = () => finish(reject, signal.reason);
      const timer = setTimeout(() => finish(reject, new Error('Plugin request timed out')), timeout);
      this.#pending.set(id, (result) => finish(resolve, result));
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.#channel.postMessage({ kind: 'request', id, tool: name, args });
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async openLink({ url }) {
    const link = new URL(url);
    if (['http:', 'https:', 'mailto:'].includes(link.protocol)) window.open(link.href, '_blank', 'noopener,noreferrer');
  }

  async storePendingWrite(state) {
    if (state) localStorage.setItem(receiptKey, JSON.stringify(state));
    else localStorage.removeItem(receiptKey);
  }

  readPendingWrite() {
    try {
      return JSON.parse(localStorage.getItem(receiptKey));
    } catch {
      return null;
    }
  }
}
