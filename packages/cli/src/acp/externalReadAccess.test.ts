/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { Config } from '@google/gemini-cli-core';
import type * as acp from '@agentclientprotocol/sdk';
import { authorizeExternalRead } from './externalReadAccess.js';

describe('external read authorization', () => {
  let root: string;
  let target: string;
  let source: string;
  let temp: string;
  let config: Config;
  let grants: Set<string>;
  let denied: Set<string>;
  const requestPermission = vi.fn();
  const connection = {
    requestPermission,
  } as unknown as acp.AgentSideConnection;
  const signal = new AbortController().signal;
  const inside = (value: string, parent: string) =>
    value === parent || value.startsWith(parent + path.sep);

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gxde-external-read-'));
    target = path.join(root, 'Iteration 3');
    source = path.join(root, 'Iteration 2', 'app', 'src', 'test');
    temp = path.join(root, 'core-temp');
    await Promise.all(
      [target, source, temp].map((dir) => fs.mkdir(dir, { recursive: true })),
    );
    grants = new Set();
    denied = new Set();
    requestPermission.mockReset().mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'external-read/allow' },
    });
    config = {
      getTargetDir: () => target,
      storage: { getProjectTempDir: () => temp },
      getWorkspaceContext: () => ({
        getDirectories: () => [target],
        addReadOnlyPath: (value: string) => grants.add(value),
      }),
      validatePathAccess: (value: string, mode: string) =>
        inside(value, target) ||
        (mode === 'read' && [...grants].some((parent) => inside(value, parent)))
          ? null
          : 'Path not in workspace',
    } as unknown as Config;
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const authorize = (
    name: string,
    args: Record<string, unknown>,
    abort = signal,
  ) =>
    authorizeExternalRead(
      name,
      args,
      config,
      connection,
      'session',
      'call',
      abort,
      denied,
    );

  it('grants only the requested source tree and reuses it for subsequent readers', async () => {
    await authorize('glob', { dir_path: source, pattern: '**/*.java' });
    const file = path.join(source, 'ExistingTest.java');
    await authorize('read_file', { file_path: file });
    await authorize('grep_search', { dir_path: source, pattern: 'test' });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect([...grants]).toEqual([source]);
    expect(config.validatePathAccess(file, 'read')).toBeNull();
    expect(config.validatePathAccess(file, 'write')).not.toBeNull();
    expect(
      config.validatePathAccess(
        path.join(root, 'Iteration 2', 'private.txt'),
        'read',
      ),
    ).not.toBeNull();
    expect(requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCall: expect.objectContaining({
          kind: 'read',
          locations: [{ path: source }],
        }),
      }),
    );
  });

  it.each(['glob', 'grep_search', 'list_directory'])(
    'handles relative external paths for %s',
    async (name) => {
      await authorize(name, { dir_path: path.relative(target, source) });
      expect(grants.has(source)).toBe(true);
    },
  );

  it('does not reprompt for descendants after a directory denial', async () => {
    requestPermission.mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'external-read/deny' },
    });
    await expect(authorize('glob', { dir_path: source })).rejects.toThrow(
      'denied',
    );
    const file = path.join(source, 'Test.java');
    await fs.writeFile(file, 'test');
    await expect(authorize('read_file', { file_path: file })).rejects.toThrow(
      'denied',
    );
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(grants.size).toBe(0);
  });

  it('never grants write, shell or MCP operations', async () => {
    for (const name of [
      'write_file',
      'replace',
      'run_shell_command',
      'mcp__filesystem__read_file',
    ]) {
      await authorize(name, { file_path: source, dir_path: source });
    }
    expect(requestPermission).not.toHaveBeenCalled();
    expect(grants.size).toBe(0);
  });

  it('preserves internal workspace and temp protections', async () => {
    vi.spyOn(config, 'validatePathAccess').mockReturnValue('protected path');
    await authorize('list_directory', { dir_path: target });
    await authorize('list_directory', { dir_path: temp });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(grants.size).toBe(0);
  });

  it('preserves temp protections when the temp root is a symlink', async () => {
    const actualTemp = temp;
    const link = path.join(root, 'linked-temp');
    await fs.symlink(actualTemp, link);
    temp = link;
    vi.spyOn(config, 'validatePathAccess').mockReturnValue('protected path');
    await authorize('list_directory', { dir_path: actualTemp });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(grants.size).toBe(0);
  });

  it('displays the canonical symlink destination and does not allow sibling prefixes', async () => {
    const link = path.join(root, 'linked-source');
    await fs.symlink(source, link);
    await authorize('list_directory', { dir_path: link });
    expect([...grants]).toEqual([source]);
    expect(
      config.validatePathAccess(source + '-private/a.txt', 'read'),
    ).not.toBeNull();
  });

  it('grants the literal parent of an explicit read_many_files glob', async () => {
    await authorize('read_many_files', {
      include: [path.join(source, '**', '*.java')],
    });
    expect([...grants]).toEqual([source]);
  });

  it('does not grant access after cancellation during the permission request', async () => {
    const controller = new AbortController();
    requestPermission.mockImplementation(async () => {
      controller.abort();
      return {
        outcome: { outcome: 'selected', optionId: 'external-read/allow' },
      };
    });
    await expect(
      authorize('list_directory', { dir_path: source }, controller.signal),
    ).rejects.toThrow('cancelled');
    expect(grants.size).toBe(0);
  });
});
