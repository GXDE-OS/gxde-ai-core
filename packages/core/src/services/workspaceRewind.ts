/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isNodeError } from '../utils/errors.js';
import { Storage } from '../config/storage.js';
import { GitService } from './gitService.js';
import { withPathLock } from '../utils/pathMutex.js';

interface Change {
  turn: number;
  before: string;
  after: string;
}

const journalSchema = z.array(
  z.object({
    turn: z.number().int().nonnegative(),
    before: z.string().regex(/^(?:[a-f0-9]{40,64})?$/),
    after: z.string().regex(/^(?:[a-f0-9]{40,64})?$/),
  }),
);

const delegatedHistory = new AsyncLocalStorage<{
  journal: WorkspaceRewind;
  id: string;
  turn: number;
}>();

/** Child schedulers record individual mutating tools, not time spent thinking. */
export function executeWithWorkspaceHistory<T>(
  name: string,
  kind: string,
  work: () => Promise<T>,
): Promise<T> {
  const context = delegatedHistory.getStore();
  if (
    !context ||
    !['edit', 'delete', 'move', 'execute', 'other'].includes(kind) ||
    name === 'write_todos' ||
    name === 'complete_task' ||
    name.startsWith('tracker_')
  )
    return work();
  return context.journal.record(context.id, context.turn, work);
}

const active = new Map<string, number>();
const restoring = new Set<string>();

/** Persistent tool journal shared by ACP sessions for one workspace. */
export class WorkspaceRewind {
  private constructor(
    private readonly root: string,
    private readonly storage: Storage,
  ) {}

  static async open(root: string): Promise<WorkspaceRewind> {
    const canonical = await fs.realpath(root);
    const storage = new Storage(canonical);
    await storage.initialize();
    const relative = path.relative(canonical, storage.getHistoryDir());
    if (
      relative === '' ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== '..' &&
        !path.isAbsolute(relative))
    ) {
      throw new Error(
        'Choose a project folder outside Core runtime storage for file history; the home directory cannot be snapshotted.',
      );
    }
    return new WorkspaceRewind(canonical, storage);
  }

  async runTurn<T>(
    work: () => Promise<T>,
    id?: string,
    turn?: number,
  ): Promise<T> {
    if (restoring.has(this.root))
      throw new Error(
        'Workspace history is being restored. Try again shortly.',
      );
    active.set(this.root, (active.get(this.root) ?? 0) + 1);
    try {
      if (id !== undefined && turn !== undefined) {
        await withPathLock(`workspace-rewind:${this.root}`, async () => {
          const changes = await this.read(id);
          changes.push({ turn, before: '', after: '' });
          await this.write(id, changes);
        });
      }
      return await work();
    } finally {
      const count = (active.get(this.root) ?? 1) - 1;
      if (count) active.set(this.root, count);
      else active.delete(this.root);
    }
  }

  private journal(id: string): string {
    return path.join(
      this.storage.getProjectTempDir(),
      'rewind',
      createHash('sha256').update(id).digest('hex') + '.json',
    );
  }

  private async read(id: string): Promise<Change[]> {
    try {
      return journalSchema.parse(
        JSON.parse(await fs.readFile(this.journal(id), 'utf8')),
      );
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private async write(id: string, changes: Change[]): Promise<void> {
    const file = this.journal(id);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(changes), { mode: 0o600 });
    await fs.rename(temporary, file);
  }

  withTools<T>(id: string, turn: number, work: () => Promise<T>): Promise<T> {
    return delegatedHistory.run({ journal: this, id, turn }, work);
  }

  async record<T>(
    id: string,
    turn: number,
    work: () => Promise<T>,
  ): Promise<T> {
    return withPathLock(`workspace-rewind:${this.root}`, async () => {
      const git = new GitService(this.root, this.storage);
      await git.initialize();
      await git.createFileSnapshot('Before conversation tool');
      const before = await git.getCurrentCommitHash();
      const changes = await this.read(id);
      const change: Change = { turn, before, after: '' };
      changes.push(change);
      // Persist intent before executing so a process crash cannot masquerade as a no-op.
      await this.write(id, changes);
      try {
        return await work();
      } finally {
        await git.createFileSnapshot('After conversation tool');
        change.after = await git.getCurrentCommitHash();
        await this.write(id, changes);
      }
    });
  }

  async rewind(
    id: string,
    turn: number,
    files: boolean,
  ): Promise<{ files: string[] }> {
    return withPathLock(`workspace-rewind:${this.root}`, async () => {
      if (active.has(this.root))
        throw new Error(
          'A conversation is still running in this workspace. Stop it before rewinding.',
        );
      restoring.add(this.root);
      try {
        const changes = await this.read(id);
        const selected = changes.filter((change) => change.turn >= turn);
        let reverted: string[] = [];
        if (files && !selected.some((change) => change.turn === turn)) {
          throw new Error(
            'No file history is available for this message. Choose history-only rewind for older messages.',
          );
        }
        if (
          files &&
          selected.some((change) => change.before && !change.after)
        ) {
          throw new Error(
            'A tool snapshot is incomplete after interruption. Choose history-only rewind to preserve the current files.',
          );
        }
        const patches = selected.filter(
          (change) => change.before && change.before !== change.after,
        );
        if (files && patches.length) {
          const git = new GitService(this.root, this.storage);
          await git.initialize();
          reverted = await git.reverseFileSnapshots(patches);
        }
        await this.write(
          id,
          changes.filter((change) => change.turn < turn),
        );
        return { files: reverted };
      } finally {
        restoring.delete(this.root);
      }
    });
  }
}
