// The Overleaf pane: an embedded browser signed in to your Overleaf account, plus calls into
// the page (see lib/overleaf-bridge.js) to read and edit through Overleaf's own editor.
import { overleafBridge, BRIDGE_REASONS } from '/lib/overleaf-bridge.js';

const SOURCE = overleafBridge.toString();

export class Overleaf {
  constructor(webview, { onProjectChange, onLoadError }) {
    this.wv = webview;
    this.ready = false;
    this.projectId = null;
    this.origin = null;
    this.queue = Promise.resolve();

    webview.addEventListener('dom-ready', () => { this.ready = true; });
    webview.addEventListener('did-start-navigation', (e) => { if (e.isMainFrame && !e.isInPlace) this.ready = false; });
    const onUrl = (url) => {
      let id = null;
      try {
        const u = new URL(url);
        if (this.origin && u.origin === this.origin) id = u.pathname.match(/^\/project\/([0-9a-f]{24})/i)?.[1] ?? null;
      } catch { /* not a URL */ }
      if (id !== this.projectId) {
        this.projectId = id;
        onProjectChange(id);
      }
    };
    webview.addEventListener('did-navigate', (e) => onUrl(e.url));
    webview.addEventListener('did-navigate-in-page', (e) => { if (e.isMainFrame) onUrl(e.url); });
    webview.addEventListener('did-fail-load', (e) => {
      if (e.isMainFrame && e.errorCode !== -3) onLoadError(`Couldn't load Overleaf (${e.errorDescription || e.errorCode}). Check your connection, then press ↻.`);
    });
  }

  open(origin, path = '/project') {
    this.origin = origin;
    this.wv.src = origin + path;
  }

  home() { this.wv.loadURL(`${this.origin}/project`); }
  back() { if (this.wv.canGoBack()) this.wv.goBack(); }
  reload() { this.wv.reload(); }

  // Run a bridge method in the page. Never throws: failures come back as { ok: false, reason }.
  async call(method, args = {}) {
    if (!this.ready) return { ok: false, reason: 'not-ready' };
    try {
      const code = `(${SOURCE})(${JSON.stringify(method)}, ${JSON.stringify(args)})`;
      return (await this.wv.executeJavaScript(code, true)) ?? { ok: false, reason: 'error' };
    } catch (err) {
      return { ok: false, reason: 'error', message: err.message };
    }
  }

  // Calls that change what's on screen run one at a time, so two edits never race to
  // open different files.
  serial(method, args) {
    const next = this.queue.then(() => this.call(method, args));
    this.queue = next.catch(() => {});
    return next;
  }

  status() { return this.call('status'); }
  getDoc() { return this.call('getDoc'); }
  section() { return this.call('section'); }
  reveal(path, quote, line) { return this.serial('reveal', { path, quote, line }); }
  openFile(path) { return this.serial('openFile', { path }); }
  replace(path, find, replace) { return this.serial('replace', { path, find, replace }); }
  downloadZip(projectId) { return this.call('downloadZip', { projectId }); }
}

export function explain(result) {
  if (!result || result.ok) return '';
  if (result.reason === 'not-ready') return 'Overleaf is still loading.';
  if (result.reason?.startsWith('http-')) return `Overleaf refused the download (${result.reason.slice(5)}). Are you signed in?`;
  return BRIDGE_REASONS[result.reason] || result.message || 'Something went wrong in Overleaf.';
}
