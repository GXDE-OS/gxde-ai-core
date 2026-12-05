/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Config } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';

interface ListSkillsParams {
  query?: string;
}
class ListSkillsInvocation extends BaseToolInvocation<
  ListSkillsParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: ListSkillsParams,
    bus: MessageBus,
  ) {
    super(params, bus);
  }
  getDescription() {
    return this.params.query
      ? `Find skills: ${this.params.query}`
      : 'List available skills';
  }
  async execute(): Promise<ToolResult> {
    const query = (this.params.query ?? '').trim().toLocaleLowerCase();
    const skills = this.config
      .getSkillManager()
      .getSkills()
      .filter(
        (skill) =>
          !query ||
          `${skill.name}\n${skill.description}`
            .toLocaleLowerCase()
            .includes(query),
      )
      .map(({ name, description }) => ({ name, description }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      llmContent: JSON.stringify({ skills }),
      returnDisplay: skills.length
        ? skills
            .map((skill) => `${skill.name}: ${skill.description}`)
            .join('\n')
        : 'No matching skills are available.',
    };
  }
}

/** Read-only discovery uses the session's catalog, preserving trust and scope filters. */
export class ListSkillsTool extends BaseDeclarativeTool<
  ListSkillsParams,
  ToolResult
> {
  static readonly Name = 'list_skills';
  constructor(
    private config: Config,
    bus: MessageBus,
  ) {
    super(
      ListSkillsTool.Name,
      'List Skills',
      'List currently enabled skills for this session. Optionally filter names and descriptions with query. Use activate_skill to load a returned skill. This does not install, enable or execute skills.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Optional case-insensitive substring in the skill name or description.',
          },
        },
        additionalProperties: false,
      },
      bus,
    );
  }
  protected createInvocation(params: ListSkillsParams, bus: MessageBus) {
    return new ListSkillsInvocation(this.config, params, bus);
  }
}
