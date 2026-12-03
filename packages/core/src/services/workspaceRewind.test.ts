/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  WorkspaceRewind,
  executeWithWorkspaceHistory,
} from './workspaceRewind.js';
import { GitService } from './gitService.js';

describe('workspace history rewind with real Git', () => {
  let temp: string;
  let root: string;
  let history: WorkspaceRewind;
  const file = (name: string) => path.join(root, name);
  beforeEach(async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gxde-rewind-'));
    vi.stubEnv('GXDE_AI_CORE_HOME', path.join(temp, 'home'));
    root = path.join(temp, 'workspace');
    await fs.mkdir(root);
    history = await WorkspaceRewind.open(root);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(temp, { recursive: true, force: true });
  });

  it('reverses creates, edits, deletes and binary files across persisted sessions', async () => {
    await fs.writeFile(file('edited'), 'original\n');
    await fs.writeFile(file('deleted'), 'keep me\n');
    await history.record('A', 0, async () => {
      await fs.writeFile(file('edited'), 'AI first\n');
      await fs.unlink(file('deleted'));
      await fs.writeFile(file('binary'), Buffer.from([0, 255, 4]));
    });
    await history.record('A', 2, () =>
      fs.writeFile(file('edited'), 'AI second\n'),
    );
    await fs.writeFile(file('unrelated'), 'manual\n');
    const reopened = await WorkspaceRewind.open(root);
    await reopened.rewind('A', 2, true);
    expect(await fs.readFile(file('edited'), 'utf8')).toBe('AI first\n');
    await reopened.rewind('A', 0, true);
    expect(await fs.readFile(file('edited'), 'utf8')).toBe('original\n');
    expect(await fs.readFile(file('deleted'), 'utf8')).toBe('keep me\n');
    await expect(fs.stat(file('binary'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readFile(file('unrelated'), 'utf8')).toBe('manual\n');
  });

  it('refuses conflicting edits atomically and keeps the journal available', async () => {
    await fs.writeFile(file('one'), 'before\n');
    await fs.writeFile(file('two'), 'before\n');
    await history.record('A', 0, async () => {
      await fs.writeFile(file('one'), 'AI\n');
      await fs.writeFile(file('two'), 'AI\n');
    });
    await fs.writeFile(file('two'), 'user\n');
    await expect(history.rewind('A', 0, true)).rejects.toThrow('conflict');
    expect(await fs.readFile(file('one'), 'utf8')).toBe('AI\n');
    expect(await fs.readFile(file('two'), 'utf8')).toBe('user\n');
    await fs.writeFile(file('two'), 'AI\n');
    await history.rewind('A', 0, true);
    expect(await fs.readFile(file('one'), 'utf8')).toBe('before\n');
  });

  it('preserves other conversations and the real Git index', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(file('staged'), 'staged\n');
    execFileSync('git', ['add', 'staged'], { cwd: root });
    const index = await fs.readFile(file('.git/index'));
    await Promise.all([
      history.record('A', 0, async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await fs.writeFile(file('a'), 'A\n');
      }),
      history.record('B', 0, () => fs.writeFile(file('b'), 'B\n')),
    ]);
    await history.rewind('A', 0, true);
    expect(await fs.readFile(file('b'), 'utf8')).toBe('B\n');
    expect(await fs.readFile(file('.git/index'))).toEqual(index);
    await expect(fs.stat(file('a'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('can discard history without touching files and blocks running workspaces', async () => {
    await history.record('A', 0, () => fs.writeFile(file('a'), 'AI\n'));
    await history.runTurn(async () => {
      await expect(history.rewind('A', 0, true)).rejects.toThrow(
        'still running',
      );
    });
    await history.rewind('A', 0, false);
    await expect(history.rewind('A', 0, true)).rejects.toThrow(
      'No file history',
    );
    expect(await fs.readFile(file('a'), 'utf8')).toBe('AI\n');
  });

  it('records partial edits even when a tool fails', async () => {
    await expect(
      history.record('A', 0, async () => {
        await fs.writeFile(file('partial'), 'partial\n');
        throw new Error('tool failed');
      }),
    ).rejects.toThrow('tool failed');
    await history.rewind('A', 0, true);
    await expect(fs.stat(file('partial'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
  it('records read-only turns and rejects file rewind for legacy history', async () => {
    await history.runTurn(async () => {}, 'A', 0);
    await expect(history.rewind('A', 0, true)).resolves.toEqual({ files: [] });
    await expect(history.rewind('legacy', 0, true)).rejects.toThrow(
      'No file history',
    );
    await expect(history.rewind('legacy', 0, false)).resolves.toEqual({
      files: [],
    });
  });

  it('does not erase manual changes made between tools of the same conversation', async () => {
    await fs.writeFile(file('a'), 'original\n');
    await history.record('A', 0, () => fs.writeFile(file('a'), 'AI one\n'));
    await fs.writeFile(file('a'), 'manual\n');
    await history.record('A', 2, () => fs.writeFile(file('a'), 'AI two\n'));
    await expect(history.rewind('A', 0, true)).rejects.toThrow('conflict');
    expect(await fs.readFile(file('a'), 'utf8')).toBe('AI two\n');
  });
  it('refuses incomplete post-tool snapshots after interruption', async () => {
    const original = GitService.prototype.createFileSnapshot;
    const snapshot = vi
      .spyOn(GitService.prototype, 'createFileSnapshot')
      .mockImplementation(function (this: GitService, message: string) {
        if (message === 'After conversation tool')
          throw new Error('snapshot interrupted');
        return original.call(this, message);
      });
    try {
      await expect(
        history.record('A', 0, () => fs.writeFile(file('a'), 'partial\n')),
      ).rejects.toThrow('snapshot interrupted');
    } finally {
      snapshot.mockRestore();
    }
    const reopened = await WorkspaceRewind.open(root);
    await expect(reopened.rewind('A', 0, true)).rejects.toThrow('incomplete');
    expect(await fs.readFile(file('a'), 'utf8')).toBe('partial\n');
  });
  it('refuses roots that contain Core runtime storage', async () => {
    await expect(WorkspaceRewind.open(temp)).rejects.toThrow('runtime storage');
  });
  it('journals child tool writes without capturing unrelated preparation edits', async () => {
    await history.withTools('A', 0, async () => {
      await fs.writeFile(
        file('manual'),
        'user edit during child preparation\n',
      );
      await executeWithWorkspaceHistory('run_shell_command', 'execute', () =>
        fs.writeFile(file('child'), 'child change\n'),
      );
    });
    await history.rewind('A', 0, true);
    expect(await fs.readFile(file('manual'), 'utf8')).toBe(
      'user edit during child preparation\n',
    );
    await expect(fs.stat(file('child'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
