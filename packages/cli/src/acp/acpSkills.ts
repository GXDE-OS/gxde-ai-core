/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage, loadSkillsFromDir } from '@google/gemini-cli-core';
import * as acp from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { loadSettings, SettingScope } from '../config/settings.js';
import { installSkill, uninstallSkill } from '../utils/skillUtils.js';
import { getAcpErrorMessage } from './acpErrors.js';

const scopeSchema = z
  .object({
    scope: z.enum(['user', 'workspace']).default('user'),
    workspace: z.string().min(1).optional(),
  })
  .strict();
const installSchema = scopeSchema.extend({
  source: z.string().trim().min(1),
  subpath: z.string().trim().min(1).optional(),
});
const nameSchema = scopeSchema.extend({ name: z.string().min(1) });
const toggleSchema = nameSchema.extend({ enabled: z.boolean() });
let revision = 0;
let operations: Promise<unknown> = Promise.resolve();

/** Existing sessions reload at the next turn, never in the middle of a tool round. */
export function skillsRevision(): number {
  return revision;
}

/** Desktop/caller API; no model-facing installation tool is registered. */
export function handleSkillsRequest(
  method: string,
  params: Record<string, unknown>,
) {
  const result = operations.then(() => execute(method, params));
  operations = result.catch(() => undefined);
  return result;
}

async function execute(method: string, params: Record<string, unknown>) {
  const schema =
    method === 'install'
      ? installSchema
      : method === 'remove'
        ? nameSchema
        : method === 'setEnabled'
          ? toggleSchema
          : scopeSchema;
  const parsed = schema.safeParse(params);
  if (!parsed.success)
    throw new acp.RequestError(-32602, 'Invalid skill registration request');
  const { scope, workspace } = parsed.data;
  if (scope === 'workspace' && (!workspace || !path.isAbsolute(workspace))) {
    throw new acp.RequestError(
      -32602,
      'Workspace scope requires an absolute workspace directory',
    );
  }
  const cwd =
    scope === 'workspace'
      ? workspace!
      : path.dirname(Storage.getGlobalGeminiDir());
  try {
    if (scope === 'workspace' && !(await fs.stat(cwd)).isDirectory())
      throw new Error('Workspace is not a directory');
    const storage = new Storage(cwd);
    const directory =
      scope === 'user'
        ? Storage.getUserSkillsDir()
        : storage.getProjectSkillsDir();
    const alias =
      scope === 'user'
        ? Storage.getUserAgentSkillsDir()
        : storage.getProjectAgentSkillsDir();
    const settings = loadSettings(cwd);
    const settingScope =
      scope === 'user' ? SettingScope.User : SettingScope.Workspace;
    const disabled =
      settings.forScope(settingScope).settings.skills?.disabled ?? [];
    const ownSkills = await loadSkillsFromDir(directory);
    const aliasSkills = await loadSkillsFromDir(alias);
    if (method === 'list') {
      return {
        directory,
        skills: [
          ...ownSkills.map((skill) => ({ ...skill, managed: true })),
          ...aliasSkills.map((skill) => ({ ...skill, managed: false })),
        ]
          .map(({ name, description, location, managed }) => ({
            name,
            description,
            location,
            managed,
            enabled: !disabled.some(
              (item) => item.toLowerCase() === name.toLowerCase(),
            ),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }
    if (method === 'install') {
      const input = installSchema.parse(params);
      let source = input.source;
      if (path.basename(source) === 'SKILL.md') source = path.dirname(source);
      const installed = await installSkill(
        source,
        scope,
        input.subpath,
        () => {},
        async (skills) => {
          const names = new Set<string>();
          for (const skill of skills) {
            if (
              !skill.name ||
              skill.name === '.' ||
              skill.name === '..' ||
              /[/\\]/.test(skill.name)
            )
              throw new Error('Invalid skill name');
            if (names.has(skill.name))
              throw new Error(`Duplicate skill name: ${skill.name}`);
            names.add(skill.name);
            if (
              await fs
                .lstat(path.join(directory, skill.name))
                .catch(() => undefined)
            )
              throw new Error(
                `Skill already registered: ${skill.name}. Remove it before registering again.`,
              );
            if (aliasSkills.some((existing) => existing.name === skill.name))
              throw new Error(
                `Skill already discovered in .agents/skills: ${skill.name}`,
              );
          }
          return true;
        },
        cwd,
      );
      ++revision;
      return { installed };
    }
    const { name } = nameSchema.passthrough().parse(params);
    if (
      !ownSkills.some((skill) => skill.name === name) &&
      !aliasSkills.some((skill) => skill.name === name)
    )
      throw new Error('Skill is not registered in this scope');
    if (method === 'remove') {
      if (!ownSkills.some((skill) => skill.name === name))
        throw new Error(
          'This skill is managed in .agents/skills; remove it at its source',
        );
      const removed = await uninstallSkill(name, scope, cwd);
      if (!removed) throw new Error('Skill could not be removed');
      ++revision;
      return { removed: true };
    }
    if (method === 'setEnabled') {
      const { enabled } = toggleSchema.parse(params);
      const next = disabled.filter(
        (item) => item.toLowerCase() !== name.toLowerCase(),
      );
      if (!enabled) next.push(name);
      settings.setValue(settingScope, 'skills.disabled', next);
      ++revision;
      return { enabled };
    }
    throw new acp.RequestError(-32601, 'Unknown skill method');
  } catch (error) {
    if (error instanceof acp.RequestError) throw error;
    throw new acp.RequestError(-32000, getAcpErrorMessage(error));
  }
}
