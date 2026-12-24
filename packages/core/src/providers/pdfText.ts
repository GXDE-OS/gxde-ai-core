/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';

const EXTRACT_TIMEOUT_MS = 30_000;
const MAX_TEXT_CHARS = 200_000;

/**
 * Text of a base64 PDF for models without document input, using Poppler's
 * pdftotext. Never rejects: a failure becomes a note the model can act on.
 */
export async function pdfToText(
  data: string,
  name = 'document.pdf',
  signal?: AbortSignal,
): Promise<string> {
  const note = (text: string) =>
    `[PDF "${name}": this model cannot read PDF files directly. ${text}]`;
  try {
    const { text, truncated } = await extract(data, signal);
    if (!text.trim()) {
      return note(
        'No text could be extracted; it is probably a scan. Tell the user, or render its pages to images if the model accepts images.',
      );
    }

    return `${note(
      `Extracted text follows${truncated ? `, cut after ${MAX_TEXT_CHARS} characters` : ''}; layout and images are lost.`,
    )}\n${text}`;
  } catch (error) {
    const missing =
      error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return note(
      missing
        ? 'Text extraction needs pdftotext (package poppler-utils or poppler), which is not installed. Use another tool to extract the text, or tell the user.'
        : 'Text extraction failed. Use another tool to extract the text, or tell the user.',
    );
  }
}

function extract(
  data: string,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn('pdftotext', ['-layout', '-enc', 'UTF-8', '-', '-'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: EXTRACT_TIMEOUT_MS,
      signal,
    });
    let text = '';
    let truncated = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (truncated) {
        return;
      }

      text += chunk;
      if (text.length > MAX_TEXT_CHARS) {
        text = text.slice(0, MAX_TEXT_CHARS);
        truncated = true;
        child.kill();
      }
    });
    // pdftotext may exit before it has read everything.
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 || truncated) {
        resolve({ text, truncated });
      } else {
        reject(new Error('pdftotext failed.'));
      }
    });
    child.stdin.end(Buffer.from(data, 'base64'));
  });
}
