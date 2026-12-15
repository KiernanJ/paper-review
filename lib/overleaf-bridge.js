// Code that runs inside the Overleaf page. It reads and edits the open document through
// Overleaf's own CodeMirror editor, so a change reaches collaborators, Overleaf's history and
// track changes exactly as typing would, and ⌘Z in Overleaf undoes it.
//
// It is sent to the page with Function.prototype.toString(), so it must be self-contained:
// no imports and no references to anything outside the function.
export async function overleafBridge(method, args = {}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---------- The editor ----------

  const isView = (v) => !!v && typeof v.dispatch === 'function' && !!v.state?.doc && typeof v.state.doc.toString === 'function';

  // CodeMirror links its DOM to the editor through an expando property: cmTile in current
  // versions, cmView in older ones. Look for both, then for anything view-shaped.
  function viewFromContent(el) {
    const candidates = [el.cmTile, el.cmView];
    for (const key of Object.keys(el)) if (/^cm/i.test(key)) candidates.push(el[key]);
    for (const t of candidates) {
      if (!t || typeof t !== 'object') continue;
      for (const v of [t, t.view, t.root?.view, t.rootView?.view]) if (isView(v)) return v;
    }
    return null;
  }

  // The main source editor. Overleaf publishes it for integrations (Writefull uses this) as
  // 'editor.view' in window.overleaf.unstable.store; failing that, take the largest visible
  // CodeMirror editor on the page.
  function editorView() {
    try {
      const store = window.overleaf?.unstable?.store;
      const v = store?.get?.('editor.view') ?? store?.get?.('editor.view')?.value;
      if (isView(v)) return v;
    } catch { /* store not available */ }
    let best = null;
    let bestArea = 0;
    for (const ed of document.querySelectorAll('.cm-editor')) {
      const rect = ed.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area <= bestArea) continue;
      const content = ed.querySelector('.cm-content');
      const view = content && viewFromContent(content);
      if (view) { best = view; bestArea = area; }
    }
    return best;
  }

  // ---------- The file tree ----------

  // Overleaf's tree: the root is ul.file-tree-list[role=tree]; every item is an
  // <li role="treeitem" aria-label={name}>; an expanded folder's children are a list placed
  // right after the folder's <li> (a sibling, not a child).
  const LIST = 'ul[role="tree"], ul[role="group"]';
  const treeRoot = () => document.querySelector('ul.file-tree-list[role="tree"], [data-testid="file-tree-list-root"]') || document.querySelector('[role="tree"]');
  const itemName = (li) => (li.getAttribute('aria-label') || li.querySelector('.item-name')?.textContent || '').trim();
  const itemsIn = (list) => [...list.querySelectorAll(':scope > li[role="treeitem"], :scope > div > li[role="treeitem"]')];
  const isFolder = (li) => li.hasAttribute('aria-expanded') || li.querySelector('[data-file-type="folder"]');

  function childList(li) {
    const next = li.nextElementSibling;
    if (next?.matches(LIST)) return next;
    return li.querySelector(`:scope > ${LIST.split(', ').join(', :scope > ')}`);
  }

  function parentFolder(li) {
    const list = li.parentElement?.closest(LIST);
    if (!list || list === treeRoot()) return null;
    const prev = list.previousElementSibling;
    if (prev?.matches('li[role="treeitem"]')) return prev;
    return list.parentElement?.closest('li[role="treeitem"]') ?? null;
  }

  const clickTarget = (li) => li.querySelector('button.file-tree-entity-button') || li.querySelector('.entity') || li;

  function currentPath() {
    const tree = treeRoot();
    const selected = tree?.querySelector('li[role="treeitem"][aria-selected="true"]');
    if (!selected || isFolder(selected)) return null; // nothing, or a folder
    const parts = [itemName(selected)];
    for (let f = parentFolder(selected); f; f = parentFolder(f)) parts.unshift(itemName(f));
    return parts.join('/');
  }

  async function waitFor(check, timeout = 8000) {
    const start = Date.now();
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() - start > timeout) return null;
      await sleep(100);
    }
  }

  // Open a file by clicking through Overleaf's file tree, then wait for its text to load.
  async function openFile(path) {
    if (currentPath() === path && editorView()) return { ok: true };
    const tree = treeRoot();
    if (!tree) return { ok: false, reason: 'no-tree' };
    const parts = path.split('/');
    let list = tree;
    let item = null;
    for (let i = 0; i < parts.length; i++) {
      item = itemsIn(list).find((li) => itemName(li) === parts[i]);
      if (!item) return { ok: false, reason: 'not-in-tree' };
      if (i < parts.length - 1) {
        let children = childList(item);
        if (!children || item.getAttribute('aria-expanded') === 'false') {
          clickTarget(item).click(); // selects the folder and expands it
          // The tree may re-render, so look the folder up again rather than keep the old element.
          const parent = list;
          const name = parts[i];
          children = await waitFor(() => {
            const again = itemsIn(parent.isConnected ? parent : treeRoot()).find((li) => itemName(li) === name);
            return again && again.getAttribute('aria-expanded') !== 'false' && childList(again);
          }, 3000);
          if (!children) return { ok: false, reason: 'not-in-tree' };
        }
        list = children;
      }
    }
    const before = editorView()?.state.doc.toString();
    clickTarget(item).click();
    const start = Date.now();
    const ready = await waitFor(() => {
      if (currentPath() !== path) return null;
      const view = editorView();
      if (!view) return null;
      // Give the new document a moment to replace the old one in the editor.
      if (view.state.doc.toString() === before && Date.now() - start < 1500) return null;
      return view;
    });
    return ready ? { ok: true } : { ok: false, reason: 'did-not-open' };
  }

  // ---------- Finding text ----------

  // Exact matches first; failing that, matches that differ only in whitespace.
  function findMatches(text, needle) {
    const out = [];
    if (!needle) return out;
    let i = text.indexOf(needle);
    while (i >= 0) { out.push({ from: i, to: i + needle.length }); i = text.indexOf(needle, i + 1); }
    if (out.length) return out;
    const trimmed = needle.trim();
    if (!trimmed) return out;
    const re = new RegExp(trimmed.split(/\s+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g');
    let m;
    while ((m = re.exec(text))) { out.push({ from: m.index, to: m.index + m[0].length }); if (!m[0].length) re.lastIndex++; }
    return out;
  }

  const lineOf = (view, pos) => view.state.doc.lineAt(pos).number;

  async function ready(path) {
    if (path) {
      const opened = await openFile(path);
      if (!opened.ok) return opened;
    }
    const view = editorView();
    return view ? { ok: true, view } : { ok: false, reason: 'no-editor' };
  }

  // ---------- Methods ----------

  const methods = {
    async status() {
      const view = editorView();
      const m = location.pathname.match(/\/project\/([0-9a-f]{24})/i);
      const meta = document.querySelector('meta[name="ol-projectName"]')?.content;
      const out = {
        url: location.href,
        projectId: m ? m[1] : null,
        projectName: meta || document.title.replace(/\s*[-|–]\s*Online LaTeX Editor.*$/i, '').replace(/\s*-\s*Overleaf.*$/i, '').trim(),
        editor: !!view,
        path: currentPath(),
        readOnly: !!view?.state.readOnly,
        selection: null,
        cursorLine: null,
      };
      if (view) {
        const sel = view.state.selection.main;
        out.cursorLine = lineOf(view, sel.head);
        if (!sel.empty) {
          out.selection = { text: view.state.sliceDoc(sel.from, sel.to), fromLine: lineOf(view, sel.from), toLine: lineOf(view, sel.to) };
        }
      }
      return out;
    },

    async getDoc() {
      const view = editorView();
      return view ? { ok: true, path: currentPath(), text: view.state.doc.toString() } : { ok: false, reason: 'no-editor' };
    },

    // The section around the cursor: from the nearest heading above to the next one below.
    async section() {
      const view = editorView();
      if (!view) return { ok: false, reason: 'no-editor' };
      const text = view.state.doc.toString();
      const head = view.state.selection.main.head;
      const re = /\\(?:chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g;
      let start = 0;
      let end = text.length;
      let title = '';
      let m;
      while ((m = re.exec(text))) {
        if (m.index <= head) { start = m.index; title = m[1]; } else { end = m.index; break; }
      }
      return { ok: true, path: currentPath(), title, fromLine: lineOf(view, start), toLine: lineOf(view, Math.max(start, end - 1)) };
    },

    async openFile({ path }) { return openFile(path); },

    // Select a passage and scroll it into view. If it appears more than once, `line` says
    // which one is meant: the closest.
    async reveal({ path, quote, line }) {
      const r = await ready(path);
      if (!r.ok) return r;
      const hits = findMatches(r.view.state.doc.toString(), quote);
      if (!hits.length) return { ok: false, reason: 'not-found' };
      const away = (h) => Math.abs(lineOf(r.view, h.from) - line);
      const hit = line ? hits.reduce((a, b) => (away(b) < away(a) ? b : a)) : hits[0];
      r.view.dispatch({ selection: { anchor: hit.from, head: hit.to }, scrollIntoView: true });
      r.view.focus();
      return { ok: true };
    },

    // Replace one passage. Refuses if the text is missing, appears more than once, or the
    // author can only view the project.
    async replace({ path, find, replace }) {
      const r = await ready(path);
      if (!r.ok) return r;
      const view = r.view;
      if (view.state.readOnly) return { ok: false, reason: 'read-only' };
      const text = view.state.doc.toString();
      const hits = findMatches(text, find);
      if (!hits.length) return { ok: false, reason: 'not-found' };
      if (hits.length > 1) return { ok: false, reason: 'ambiguous', count: hits.length };
      const { from, to } = hits[0];
      const before = text.slice(from, to);
      view.dispatch({
        changes: { from, to, insert: replace },
        selection: { anchor: from, head: from + replace.length },
        scrollIntoView: true,
      });
      return { ok: true, before, path: currentPath() ?? path, text: view.state.doc.toString() };
    },

    // Download the whole project as a zip using the author's own Overleaf session.
    async downloadZip({ projectId }) {
      const res = await fetch(`/project/${projectId}/download/zip`, { credentials: 'same-origin' });
      if (!res.ok) return { ok: false, reason: `http-${res.status}` };
      const bytes = new Uint8Array(await res.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return { ok: true, base64: btoa(binary), size: bytes.length };
    },
  };

  if (!methods[method]) return { ok: false, reason: `unknown-method:${method}` };
  try {
    return await methods[method](args);
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err?.message || err) };
  }
}

export const BRIDGE_REASONS = {
  'no-editor': 'Overleaf\'s editor isn\'t open. Open the project in Overleaf (not the PDF-only or history view).',
  'no-tree': 'Couldn\'t find Overleaf\'s file list. Show the file tree in Overleaf and try again.',
  'not-in-tree': 'That file isn\'t in the Overleaf project (it may have been renamed or moved).',
  'did-not-open': 'Overleaf didn\'t open the file in time. Open it in Overleaf, then try again.',
  'not-found': 'The text to change isn\'t in the file any more; it may have been edited since.',
  ambiguous: 'That text appears more than once in the file, so it isn\'t clear which one to change.',
  'read-only': 'You have view-only access to this Overleaf project.',
  error: 'Something went wrong inside the Overleaf page.',
};
