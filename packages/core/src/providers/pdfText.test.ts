/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { pdfToText } from './pdfText.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function child(finish: (process: EventEmitter, out: PassThrough) => void) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const stdout = new PassThrough();
    const process = Object.assign(new EventEmitter(), {
      stdout,
      stdin: new PassThrough(),
      kill: vi.fn(),
    });
    setImmediate(() => finish(process, stdout));
    return process as unknown as ReturnType<typeof spawn>;
  });
}

describe('pdfToText', () => {
  it('returns the extracted text with a note', async () => {
    child((process, out) => {
      out.on('end', () => process.emit('close', 0));
      out.end('Extra credit');
    });
    const text = await pdfToText('JVBERg==', 'a.pdf');
    expect(text).toContain('PDF "a.pdf"');
    expect(text).toContain('Extra credit');
  });

  it('explains a scan, a missing tool and a failure', async () => {
    child((process) => process.emit('close', 0));
    expect(await pdfToText('JVBERg==')).toContain('probably a scan');
    child((process) =>
      process.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' })),
    );
    expect(await pdfToText('JVBERg==')).toContain('not installed');
    child((process) => process.emit('close', 1));
    expect(await pdfToText('JVBERg==')).toContain('extraction failed');
  });
});
