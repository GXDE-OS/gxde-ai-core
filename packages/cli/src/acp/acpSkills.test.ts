/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { Storage } from '@google/gemini-cli-core';
import { handleSkillsRequest, skillsRevision } from './acpSkills.js';
import {
  loadSettings,
  SettingScope,
  type LoadedSettings,
} from '../config/settings.js';
import { createMockSettings } from '../test-utils/settings.js';

vi.mock('../config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/settings.js')>()),
  loadSettings: vi.fn(),
}));

describe('ACP skill registration', () => {
  let home: string;
  let source: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'gxde-acp-skills-'));
    vi.stubEnv('GEMINI_CLI_HOME', home);
    const settings = new Map<string, LoadedSettings>();
    vi.mocked(loadSettings).mockImplementation((cwd) => {
      const root = cwd ?? home;
      if (!settings.has(root))
        settings.set(
          root,
          createMockSettings({
            user: {
              path: path.join(home, 'user-settings.json'),
              settings: {},
              originalSettings: {},
            },
            workspace: {
              path: path.join(root, 'workspace-settings.json'),
              settings: {},
              originalSettings: {},
            },
          }),
        );
      return settings.get(root)!;
    });
    source = path.join(home, 'source with spaces');
    await fs.mkdir(path.join(source, 'scripts'), { recursive: true });
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      '---\nname: test-skill\ndescription: 测试技能\n---\nFollow the bundled workflow.',
    );
    await fs.writeFile(
      path.join(source, 'scripts', 'helper.txt'),
      'bundled resource',
    );
  });
  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it('registers metadata and resources, persists toggles, refuses overwrite, and removes only the copy', async () => {
    const before = skillsRevision();
    await handleSkillsRequest('install', {
      source: path.join(source, 'SKILL.md'),
    });
    const listing = await handleSkillsRequest('list', {});
    expect(listing).toMatchObject({
      skills: [
        {
          name: 'test-skill',
          description: '测试技能',
          managed: true,
          enabled: true,
        },
      ],
    });
    expect(
      await fs.readFile(
        path.join(Storage.getUserSkillsDir(), 'test-skill/scripts/helper.txt'),
        'utf8',
      ),
    ).toBe('bundled resource');
    await expect(handleSkillsRequest('install', { source })).rejects.toThrow(
      'already registered',
    );
    expect(skillsRevision()).toBe(before + 1);
    await handleSkillsRequest('setEnabled', {
      name: 'test-skill',
      enabled: false,
    });
    expect(await handleSkillsRequest('list', {})).toMatchObject({
      skills: [{ enabled: false }],
    });
    await handleSkillsRequest('setEnabled', {
      name: 'test-skill',
      enabled: true,
    });
    expect(await handleSkillsRequest('list', {})).toMatchObject({
      skills: [{ enabled: true }],
    });
    await handleSkillsRequest('remove', { name: 'test-skill' });
    expect(await handleSkillsRequest('list', {})).toMatchObject({ skills: [] });
    expect(await fs.readFile(path.join(source, 'SKILL.md'), 'utf8')).toContain(
      'test-skill',
    );
  });
  it('binds workspace installation and removal to the caller directory without changing cwd', async () => {
    const cwd = process.cwd();
    const left = path.join(home, 'workspace left');
    const right = path.join(home, 'workspace right');
    await fs.mkdir(left);
    await fs.mkdir(right);
    await handleSkillsRequest('install', {
      source,
      scope: 'workspace',
      workspace: left,
    });
    expect(
      await handleSkillsRequest('list', {
        scope: 'workspace',
        workspace: left,
      }),
    ).toMatchObject({ skills: [{ name: 'test-skill' }] });
    expect(
      await handleSkillsRequest('list', {
        scope: 'workspace',
        workspace: right,
      }),
    ).toMatchObject({ skills: [] });
    expect(await handleSkillsRequest('list', {})).toMatchObject({ skills: [] });
    await expect(
      handleSkillsRequest('remove', {
        name: 'test-skill',
        scope: 'workspace',
        workspace: right,
      }),
    ).rejects.toThrow('not registered');
    await handleSkillsRequest('remove', {
      name: 'test-skill',
      scope: 'workspace',
      workspace: left,
    });
    expect(process.cwd()).toBe(cwd);
  });
  it('supports repository subdirectories and preserves case-insensitive disable rules', async () => {
    await handleSkillsRequest('install', {
      source: home,
      subpath: path.basename(source),
    });
    const settings = loadSettings(home);
    settings.setValue(SettingScope.User, 'skills.disabled', ['TEST-SKILL']);
    expect(await handleSkillsRequest('list', {})).toMatchObject({
      skills: [{ enabled: false }],
    });
    await handleSkillsRequest('setEnabled', {
      name: 'test-skill',
      enabled: true,
    });
    expect(await handleSkillsRequest('list', {})).toMatchObject({
      skills: [{ enabled: true }],
    });
  });

  it('rejects invalid scopes and sources, preserves aliases, and serializes duplicate installs', async () => {
    await expect(
      handleSkillsRequest('list', { scope: 'workspace' }),
    ).rejects.toThrow('absolute workspace');
    await expect(
      handleSkillsRequest('install', { source: '' }),
    ).rejects.toThrow('Invalid skill');
    await expect(
      handleSkillsRequest('install', { source: home }),
    ).resolves.toHaveProperty('installed');
    await expect(
      handleSkillsRequest('remove', { name: '../../source' }),
    ).rejects.toThrow('not registered');
    await handleSkillsRequest('remove', { name: 'test-skill' });
    const results = await Promise.allSettled([
      handleSkillsRequest('install', { source }),
      handleSkillsRequest('install', { source }),
    ]);
    expect(results.map((item) => item.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const alias = path.join(Storage.getUserAgentSkillsDir(), 'external');
    await fs.mkdir(alias, { recursive: true });
    await fs.writeFile(
      path.join(alias, 'SKILL.md'),
      '---\nname: external\ndescription: External skill\n---\nbody',
    );
    expect(await handleSkillsRequest('list', {})).toMatchObject({
      skills: [
        expect.objectContaining({ name: 'external', managed: false }),
        expect.any(Object),
      ],
    });
    await expect(
      handleSkillsRequest('remove', { name: 'external' }),
    ).rejects.toThrow('.agents/skills');
    expect(await fs.stat(alias)).toBeDefined();
  });
});
