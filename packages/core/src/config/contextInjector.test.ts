/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { context_injector, getInjectedTurnContext } from './contextInjector.js';

describe('context_injector', () => {
  it('exists only while the caller turn is active', async () => {
    expect(getInjectedTurnContext()).toBeUndefined();
    await context_injector('caller text', async () => {
      await Promise.resolve();
      expect(getInjectedTurnContext()).toBe('caller text');
    });
    expect(getInjectedTurnContext()).toBeUndefined();
  });

  it('isolates concurrent turns and restores nested callers', async () => {
    await Promise.all(
      ['left', 'right'].map((text) =>
        context_injector(text, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          expect(getInjectedTurnContext()).toBe(text);
          await context_injector('', () =>
            expect(getInjectedTurnContext()).toBeUndefined(),
          );
          expect(getInjectedTurnContext()).toBe(text);
        }),
      ),
    );
    expect(getInjectedTurnContext()).toBeUndefined();
  });

  it('cleans up on failure and does not leak into detached work', async () => {
    await expect(
      context_injector('failure', () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    expect(getInjectedTurnContext()).toBeUndefined();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let detached: Promise<string | undefined> | undefined;
    await context_injector('already finished', () => {
      detached = (async () => {
        await gate;
        return getInjectedTurnContext();
      })();
    });
    release();
    expect(await detached).toBeUndefined();
  });
});
