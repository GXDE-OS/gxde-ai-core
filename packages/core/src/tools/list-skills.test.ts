/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { SkillManager } from '../skills/skillManager.js';
import { skillDiscoveryContext } from '../skills/skillContext.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import { ListSkillsTool } from './list-skills.js';
import { ActivateSkillTool } from './activate-skill.js';

function fixture() {
  const manager = new SkillManager();
  manager.addSkills([
    {
      name: 'java-testing',
      description: 'JUnit 测试',
      location: '/scope/java/SKILL.md',
      body: 'Full instructions',
    },
    {
      name: 'disabled-secret',
      description: 'Must not be advertised',
      location: '/secret/SKILL.md',
      body: 'Secret body',
    },
  ]);
  manager.setDisabledSkills(['disabled-secret']);
  const config = {
    getSkillManager: () => manager,
    getOnDemandSkills: () => true,
  } as Config;
  return {
    manager,
    config,
    tool: new ListSkillsTool(config, createMockMessageBus()),
  };
}
describe('on-demand skill discovery', () => {
  it('lists enabled metadata, filters Unicode/case-insensitive queries, and does not activate skills', async () => {
    const { manager, tool } = fixture();
    const activate = vi.spyOn(manager, 'activateSkill');
    const result = await tool
      .build({ query: 'JUNIT' })
      .execute({ abortSignal: new AbortController().signal });
    expect(JSON.parse(String(result.llmContent))).toEqual({
      skills: [{ name: 'java-testing', description: 'JUnit 测试' }],
    });
    expect(String(result.llmContent)).not.toContain('Full instructions');
    expect(
      (
        await tool
          .build({ query: '测试' })
          .execute({ abortSignal: new AbortController().signal })
      ).llmContent,
    ).toEqual(result.llmContent);
    expect(activate).not.toHaveBeenCalled();
    manager.setDisabledSkills(['java-testing', 'disabled-secret']);
    expect(
      JSON.parse(
        String(
          (
            await tool
              .build({})
              .execute({ abortSignal: new AbortController().signal })
          ).llmContent,
        ),
      ),
    ).toEqual({ skills: [] });
  });
  it('announces a metadata snapshot only initially and leaves later turns catalog-free', () => {
    const { manager, config } = fixture();
    expect(skillDiscoveryContext(manager.getSkills(), true)).toContain(
      'java-testing',
    );
    expect(skillDiscoveryContext(manager.getSkills(), true)).not.toContain(
      'disabled-secret',
    );
    expect(skillDiscoveryContext(manager.getSkills(), true)).not.toContain(
      'Full instructions',
    );
    expect(skillDiscoveryContext(manager.getSkills(), false)).toBe('');
    const schema = new ActivateSkillTool(
      config,
      createMockMessageBus(),
    ).getSchema('any-model');
    expect(schema.description).toContain('list_skills');
    expect(JSON.stringify(schema)).not.toContain('java-testing');
  });
});
