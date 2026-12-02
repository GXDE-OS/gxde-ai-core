/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { toToolCallContent } from './acpUtils.js';

const token = (text: string) => ({
  text,
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  isUninitialized: false,
  fg: '',
  bg: '',
});

describe('ACP terminal output', () => {
  it('preserves Unicode, indentation and blank lines from terminal cells', () => {
    expect(
      toToolCallContent({
        llmContent: '',
        returnDisplay: [
          [token('  first'), token(' 中文  ')],
          [],
          [token('stderr: failure   ')],
          [],
        ],
      }),
    ).toEqual({
      type: 'content',
      content: { type: 'text', text: '  first 中文\n\nstderr: failure' },
    });
  });

  it('preserves an empty captured terminal buffer', () => {
    expect(toToolCallContent({ llmContent: '', returnDisplay: [] })).toEqual({
      type: 'content',
      content: { type: 'text', text: '' },
    });
  });

  it('keeps structured file diffs intact', () => {
    expect(
      toToolCallContent({
        llmContent: '',
        returnDisplay: {
          fileName: 'a.txt',
          filePath: 'a.txt',
          originalContent: 'old',
          newContent: 'new',
          fileDiff: '',
        },
      }),
    ).toMatchObject({
      type: 'diff',
      path: 'a.txt',
      oldText: 'old',
      newText: 'new',
    });
  });
});
