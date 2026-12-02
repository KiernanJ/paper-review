// A stand-in for Overleaf's editor page: real CodeMirror 6 and a file tree with the same
// markup as Overleaf's (li[role=treeitem][aria-label], folder children in a sibling
// ul[role=tree], button.file-tree-entity-button). Edits are saved back to the test server,
// as Overleaf saves them to its own.
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';

const docs = window.__INITIAL_DOCS__;
let current = 'main.tex';
let expanded = false;
let view = null;

function save(path, text) {
  fetch('/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, text }) });
}

function mount(path) {
  view?.destroy();
  view = new EditorView({
    parent: document.getElementById('editor'),
    state: EditorState.create({
      doc: docs[path],
      extensions: [EditorView.updateListener.of((u) => { if (u.docChanged) { docs[path] = u.state.doc.toString(); save(path, docs[path]); } })],
    }),
  });
}

function item(name, { folder = false } = {}) {
  const li = document.createElement('li');
  li.setAttribute('role', 'treeitem');
  li.setAttribute('aria-label', name);
  if (folder) li.setAttribute('aria-expanded', String(expanded));
  const entity = document.createElement('div');
  entity.className = 'entity';
  entity.dataset.fileType = folder ? 'folder' : 'doc';
  const btn = document.createElement('button');
  btn.className = 'file-tree-entity-button';
  btn.innerHTML = `<div class="item-name"><span>${name}</span></div>`;
  if (folder) btn.addEventListener('click', () => { expanded = !expanded; setTimeout(renderTree, 50); });
  entity.append(btn);
  li.append(entity);
  return li;
}

function renderTree() {
  const root = document.getElementById('tree');
  const inner = document.createElement('div');
  inner.className = 'file-tree-folder-list-inner';
  const main = item('main.tex');
  main.setAttribute('aria-selected', String(current === 'main.tex'));
  main.addEventListener('click', () => open('main.tex'));
  const folder = item('sections', { folder: true });
  folder.setAttribute('aria-selected', 'false');
  inner.append(main, folder);
  if (expanded) {
    const list = document.createElement('ul');
    list.setAttribute('role', 'tree');
    const listInner = document.createElement('div');
    listInner.className = 'file-tree-folder-list-inner';
    const intro = item('intro.tex');
    intro.setAttribute('aria-selected', String(current === 'sections/intro.tex'));
    intro.addEventListener('click', () => open('sections/intro.tex'));
    listInner.append(intro);
    list.append(listInner);
    inner.append(list);
  }
  root.replaceChildren(inner);
}

function open(path) {
  if (current === path) return;
  current = path;
  renderTree();
  setTimeout(() => mount(path), 250); // Overleaf loads the document after selecting it
}

window.__fake = { current: () => current, text: () => view.state.doc.toString(), docs };
renderTree();
mount(current);
