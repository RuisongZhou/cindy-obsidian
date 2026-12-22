// Only the native workbench loads this module. The MCP workbench uses the host SDK.
const channelName = 'obsidian-local-workbench-v1';
const receiptKey = 'obsidian-local-workbench-pending-write-v1';

export class LocalWorkbench {
  supportsExternalImages = true;
  supportsRemoteVaults = true;
  loadMermaid() {
    return import('./mermaid-vendor.js').then((module) => module.default);
  }
  #channel = new BroadcastChannel(channelName);
  #settingsChannel = new BroadcastChannel('obsidian-vault');
  #pending = new Map();
  #context = { locale: navigator.language };
  // Set only when the workbench is a task's own tab.
  #session = new URLSearchParams(location.search).get('session');

  constructor() {
    this.#channel.onmessage = ({ data }) => {
      if (data?.kind === 'result') this.#pending.get(data.id)?.(data.result);
      else if (data?.kind === 'open-note' && this.#session && data.session === this.#session) this.onhandednote?.();
    };
    this.#settingsChannel.onmessage = ({ data }) => {
      if (data?.type === 'settings-changed') void this.#loadPreferences();
    };
    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      void Promise.resolve(this.onteardown?.()).finally(() => {
        this.#channel.close();
        this.#settingsChannel.close();
      });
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
        void this.#loadPreferences();
        return;
      } catch (error) {
        if (attempt === 9) throw error;
      }
    }
  }

  // The note this tab was opened for, or null. Each note is handed over once.
  async takeHandedNote() {
    if (!this.#session) return null;
    try {
      const result = await this.callServerTool({ name: 'take_handed_note', arguments: { session: this.#session } }, { timeout: 5000 });
      return result?.structuredContent?.note ?? null;
    } catch {
      return null;
    }
  }

  async #loadLocale() {
    try {
      const result = await fetch('/app-context');
      if (!result.ok) return;
      const { context } = await result.json();
      this.#context.locale = context?.uiLocale ?? context?.locale ?? navigator.language;
      if (context?.theme === 'light' || context?.theme === 'dark') this.#context.theme = context.theme;
      this.onhostcontextchanged?.();
    } catch {
      // Keep the system locale if host context cannot be loaded.
    }
  }

  async #loadPreferences() {
    try {
      const result = await fetch('/kv');
      if (!result.ok) return;
      const settings = await result.json();
      if (!settings || typeof settings !== 'object') return;
      const patch = {};
      if (typeof settings.font_size === 'string') patch.fontSize = settings.font_size;
      if (typeof settings.font_weight === 'string') patch.fontWeight = settings.font_weight;
      if (typeof settings.line_height === 'string') patch.lineHeight = settings.line_height;
      if (Object.keys(patch).length) this.onpreferencechanged?.(patch);
    } catch {
      // Preferences are optional when running outside the native host.
    }
  }

  async savePreferences(patch) {
    try {
      const update = async () => {
        const res = await fetch('/kv');
        if (!res.ok) return;
        const latest = await res.json();
        if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return;
        if (typeof patch?.fontSize === 'string') latest.font_size = patch.fontSize;
        if (typeof patch?.fontWeight === 'string') latest.font_weight = patch.fontWeight;
        if (typeof patch?.lineHeight === 'string') latest.line_height = patch.lineHeight;
        const saved = await fetch('/kv', { method: 'PUT', body: JSON.stringify(latest) });
        if (saved.ok) this.#settingsChannel.postMessage({ type: 'settings-changed' });
      };
      await (globalThis.navigator?.locks?.request('obsidian-vault-settings', update) ?? update());
    } catch {
      // Keep the local preference if host kv storage is unavailable.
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

  async storePendingWrite(state, completedKey) {
    const updateReceipt = () => {
      const pendingKey = this.readPendingWrite()?.write?.key;
      if (state) {
        if (pendingKey && pendingKey !== state.write.key) {
          throw new Error('Another workbench has a pending save');
        }
        localStorage.setItem(receiptKey, JSON.stringify(state));
      } else if (pendingKey === completedKey) {
        localStorage.removeItem(receiptKey);
      }
    };
    if (navigator.locks) await navigator.locks.request(receiptKey, updateReceipt);
    else updateReceipt();
  }

  readPendingWrite() {
    try {
      return JSON.parse(localStorage.getItem(receiptKey));
    } catch {
      return null;
    }
  }
}
