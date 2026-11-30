/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { QuestionType, ToolConfirmationOutcome } from '@google/gemini-cli-core';
import {
  ACP_ASK_USER_META_KEY,
  ASK_USER_SUBMIT_OPTION_ID,
  formatAskUserQuestions,
  parseAskUserResponse,
  toAskUserMeta,
  toAskUserPermissionOptions,
} from './acpUtils.js';
import type { ParsedPermissionResponse } from './acpUtils.js';
import type { Question } from '@google/gemini-cli-core';

const choiceQuestion: Question = {
  header: 'Approach',
  question: '你希望我怎么做？',
  type: QuestionType.CHOICE,
  options: [
    {
      label: '以 repo1 为基准',
      description: 'cherry-pick repo2 的提交',
    },
    {
      label: '以 repo2 为基准',
      description: 'cherry-pick repo1 的提交',
    },
  ],
  placeholder: '请说明其他做法',
};

const textQuestion: Question = {
  header: 'Branch',
  question: '要基于哪个分支？',
  type: QuestionType.TEXT,
  placeholder: 'main',
};

function selected(
  optionId: string,
  answers?: Record<string, string>,
): ParsedPermissionResponse {
  return {
    outcome: {
      outcome: 'selected',
      optionId,
      _meta: answers
        ? { [ACP_ASK_USER_META_KEY]: { askUser: { answers } } }
        : undefined,
    },
  };
}

describe('toAskUserMeta', () => {
  it('serializes the question set under the gxde-ai-core meta key', () => {
    const meta = toAskUserMeta([choiceQuestion]);

    expect(meta).toEqual({
      [ACP_ASK_USER_META_KEY]: {
        askUser: {
          questions: [
            {
              header: 'Approach',
              question: '你希望我怎么做？',
              type: 'choice',
              multiSelect: false,
              placeholder: '请说明其他做法',
              options: [
                {
                  label: '以 repo1 为基准',
                  description: 'cherry-pick repo2 的提交',
                },
                {
                  label: '以 repo2 为基准',
                  description: 'cherry-pick repo1 的提交',
                },
              ],
            },
          ],
        },
      },
    });
  });

  it('omits options and placeholder when the question has none', () => {
    const meta = toAskUserMeta([textQuestion]);
    const question = (
      meta[ACP_ASK_USER_META_KEY] as {
        askUser: { questions: Array<Record<string, unknown>> };
      }
    ).askUser.questions[0];

    expect(question).not.toHaveProperty('options');
    expect(question['placeholder']).toBe('main');
  });
});

describe('formatAskUserQuestions', () => {
  it('renders the question, its options and the other-field hint', () => {
    expect(formatAskUserQuestions([choiceQuestion])).toBe(
      [
        '**Approach**',
        '你希望我怎么做？',
        '1. 以 repo1 为基准 — cherry-pick repo2 的提交',
        '2. 以 repo2 为基准 — cherry-pick repo1 的提交',
        'Other: 请说明其他做法',
      ].join('\n'),
    );
  });

  it('renders yes/no questions with both labels', () => {
    const rendered = formatAskUserQuestions([
      {
        header: 'Confirm',
        question: 'Continue?',
        type: QuestionType.YESNO,
      },
    ]);

    expect(rendered).toContain('1. Yes');
    expect(rendered).toContain('2. No');
  });
});

describe('toAskUserPermissionOptions', () => {
  it('flattens a single choice question into one option per choice', () => {
    expect(toAskUserPermissionOptions([choiceQuestion])).toEqual([
      {
        optionId: 'ask_user/choice:0',
        name: '以 repo1 为基准',
        kind: 'allow_once',
      },
      {
        optionId: 'ask_user/choice:1',
        name: '以 repo2 为基准',
        kind: 'allow_once',
      },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ]);
  });

  it('offers a submit option for text questions', () => {
    expect(toAskUserPermissionOptions([textQuestion])).toEqual([
      {
        optionId: ASK_USER_SUBMIT_OPTION_ID,
        name: 'Submit answers',
        kind: 'allow_once',
      },
      { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
    ]);
  });

  it('offers a submit option for multi-select questions', () => {
    const options = toAskUserPermissionOptions([
      { ...choiceQuestion, multiSelect: true },
    ]);

    expect(options[0].optionId).toBe(ASK_USER_SUBMIT_OPTION_ID);
  });

  it('offers a submit option when several questions are asked at once', () => {
    const options = toAskUserPermissionOptions([choiceQuestion, textQuestion]);

    expect(options[0].optionId).toBe(ASK_USER_SUBMIT_OPTION_ID);
  });
});

describe('parseAskUserResponse', () => {
  it('reads answers from the response meta', () => {
    const result = parseAskUserResponse(
      selected(ASK_USER_SUBMIT_OPTION_ID, {
        '0': '以 repo1 为基准',
        '1': 'main',
      }),
      [choiceQuestion, textQuestion],
    );

    expect(result.outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
    expect(result.answers).toEqual({
      '0': '以 repo1 为基准',
      '1': 'main',
    });
  });

  it('maps a flattened choice option back to its label', () => {
    const result = parseAskUserResponse(selected('ask_user/choice:1'), [
      choiceQuestion,
    ]);

    expect(result.outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
    expect(result.answers).toEqual({ '0': '以 repo2 为基准' });
  });

  it('treats a cancelled outcome as cancellation', () => {
    const result = parseAskUserResponse({ outcome: { outcome: 'cancelled' } }, [
      choiceQuestion,
    ]);

    expect(result.outcome).toBe(ToolConfirmationOutcome.Cancel);
    expect(result.answers).toEqual({});
  });

  it('treats the cancel option as cancellation', () => {
    const result = parseAskUserResponse(selected('cancel'), [choiceQuestion]);

    expect(result.outcome).toBe(ToolConfirmationOutcome.Cancel);
    expect(result.answers).toEqual({});
  });

  it('records an empty submission when nothing was answered', () => {
    const result = parseAskUserResponse(selected(ASK_USER_SUBMIT_OPTION_ID), [
      textQuestion,
    ]);

    expect(result.outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
    expect(result.answers).toEqual({});
  });

  it('drops out-of-range, blank and non-string answers', () => {
    const result = parseAskUserResponse(
      {
        outcome: {
          outcome: 'selected',
          optionId: ASK_USER_SUBMIT_OPTION_ID,
          _meta: {
            [ACP_ASK_USER_META_KEY]: {
              askUser: {
                answers: { '0': 'main', '5': 'ignored', '1': '   ', '2': 42 },
              },
            },
          },
        },
      },
      [textQuestion, textQuestion, textQuestion],
    );

    expect(result.answers).toEqual({ '0': 'main' });
  });
});
