/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  type Config,
  ApprovalMode,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  LS_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  READ_MANY_FILES_TOOL_NAME,
  isWithinRoot,
} from '@google/gemini-cli-core';
import type * as acp from '@agentclientprotocol/sdk';
import { RequestPermissionResponseSchema } from './acpUtils.js';

function readPaths(name: string, args: Record<string, unknown>): string[] {
  if (
    [
      READ_FILE_TOOL_NAME,
      GLOB_TOOL_NAME,
      GREP_TOOL_NAME,
      LS_TOOL_NAME,
    ].includes(name)
  ) {
    const value = args[name === READ_FILE_TOOL_NAME ? 'file_path' : 'dir_path'];
    return typeof value === 'string' ? [value] : [];
  }
  if (name !== READ_MANY_FILES_TOOL_NAME || !Array.isArray(args['include']))
    return [];
  return args['include'].flatMap((pattern: unknown) => {
    if (typeof pattern !== 'string') return [];
    const magic = pattern.search(/[*?{[]/);
    if (magic < 0) return [pattern];
    const prefix = pattern.slice(0, magic);
    // Only authorize the literal parent, never a broader parent chosen by a glob.
    return prefix
      ? [/[\\/]$/.test(prefix) ? prefix : path.dirname(prefix)]
      : [];
  });
}

/** Obtain a session-scoped read grant before built-in tools validate their paths. */
export async function authorizeExternalRead(
  name: string,
  args: Record<string, unknown>,
  config: Config,
  connection: acp.AgentSideConnection,
  sessionId: string,
  callId: string,
  signal: AbortSignal,
  denied: Set<string>,
): Promise<void> {
  for (const requested of new Set(readPaths(name, args))) {
    if (!requested.trim() || signal.aborted)
      throw new Error('Read access request cancelled.');
    const absolute = path.resolve(config.getTargetDir(), requested);
    if (!config.validatePathAccess(absolute, 'read')) continue;
    const canonical = await fs.realpath(absolute);
    const workspace = config.getWorkspaceContext();
    // Never turn an internal protection failure into a new grant, even when
    // workspace/temp roots themselves are reached through symlinks.
    const protectedRoots = await Promise.all(
      [...workspace.getDirectories(), config.storage.getProjectTempDir()].map(
        (root) => fs.realpath(root).catch(() => path.resolve(root)),
      ),
    );
    if (protectedRoots.some((root) => isWithinRoot(canonical, root))) continue;
    if (!config.validatePathAccess(canonical, 'read')) continue;
    if ([...denied].some((root) => isWithinRoot(canonical, root)))
      throw new Error(
        `Read access denied for ${canonical}. Do not retry this path in this turn.`,
      );
    const stat = await fs.stat(canonical);
    if (!stat.isFile() && !stat.isDirectory())
      throw new Error(
        `External read path is not a file or directory: ${canonical}`,
      );
    // Use the live mode for each path so session/set_mode takes effect without
    // recreating the conversation. A read grant is still required by the tool.
    if (config.getApprovalMode() !== ApprovalMode.YOLO) {
      const response = RequestPermissionResponseSchema.parse(
        await connection.requestPermission({
          sessionId,
          toolCall: {
            toolCallId: callId,
            status: 'pending',
            kind: 'read',
            title: `Read outside workspace: ${canonical}`,
            rawInput: args,
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: `Allow reading ${stat.isDirectory() ? 'this directory and its descendants' : 'this file'} for this session?\n${canonical}\nThis does not grant write access or change filesystem MCP server permissions.`,
                },
              },
            ],
            locations: [{ path: canonical }],
          },
          options: [
            {
              optionId: 'external-read/allow',
              kind: 'allow_once',
              name: 'Allow read access for this session',
            },
            {
              optionId: 'external-read/deny',
              kind: 'reject_once',
              name: 'Deny',
            },
          ],
        }),
      );
      if (signal.aborted) throw new Error('Read access request cancelled.');
      if (
        response.outcome.outcome !== 'selected' ||
        response.outcome.optionId !== 'external-read/allow'
      ) {
        denied.add(canonical);
        throw new Error(
          `Read access denied for ${canonical}. Do not retry this path in this turn.`,
        );
      }
    }
    if (signal.aborted) throw new Error('Read access request cancelled.');
    workspace.addReadOnlyPath(canonical);
    const remainingError = config.validatePathAccess(canonical, 'read');
    if (remainingError) throw new Error(remainingError);
  }
}
