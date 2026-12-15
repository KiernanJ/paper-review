// Per-project state, kept outside Overleaf so collaborators never see it: reviewer comments,
// replies, the revision plan, the chats, and the snapshot Claude reads. One folder per
// Overleaf project id. Review and Draft each keep their own conversation with Claude.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const EMPTY = () => ({ version: 1, projectName: '', origin: '', workspace: 'review', comments: [], tasks: [], structure: null, lastSync: null, mainFile: null });
const EMPTY_CHAT = () => ({ sessionId: null, messages: [] });

export class ProjectStore {
  constructor(dataRoot, projectId) {
    if (!/^[0-9a-f]{24}$/i.test(projectId)) throw new Error(`Not an Overleaf project id: ${projectId}`);
    this.id = projectId;
    this.dir = path.join(dataRoot, 'projects', projectId);
    this.snapshotDir = path.join(this.dir, 'snapshot');
    this.reviewsDir = path.join(this.dir, 'reviews');
    this.statePath = path.join(this.dir, 'state.json');
    this.chatPath = path.join(this.dir, 'chat.json');
    this.draftChatPath = path.join(this.dir, 'chat-draft.json');
    this.queue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.snapshotDir, { recursive: true });
    await fs.mkdir(this.reviewsDir, { recursive: true });
    return this;
  }

  async load() { return { ...EMPTY(), ...(await readJson(this.statePath)) }; }
  chatFile(workspace) { return workspace === 'draft' ? this.draftChatPath : this.chatPath; }
  async loadChat(workspace) { return { ...EMPTY_CHAT(), ...(await readJson(this.chatFile(workspace))) }; }

  // Serialize read-modify-write updates so rapid changes never clobber each other.
  update(fn) { return this.#serial(this.statePath, () => this.load(), fn); }
  updateChat(fn, workspace) { return this.#serial(this.chatFile(workspace), () => this.loadChat(workspace), fn); }

  #serial(file, load, fn) {
    const next = this.queue.then(async () => {
      const data = await load();
      await fn(data);
      await writeJson(file, data);
      return data;
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

export const newId = () => crypto.randomUUID();

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

export { readJson };
