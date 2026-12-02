/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  anthropicMediaBlock,
  inlineMediaBlock,
  MAX_DOCUMENT_BYTES,
} from './documentContent.js';

const pdf = Buffer.from('%PDF-1.7\n% document input fixture\n%%EOF').toString(
  'base64',
);

describe('document media validation', () => {
  it('preserves document bytes and filename with normalized MIME', () => {
    const block = inlineMediaBlock({
      mimeType: 'Application/PDF; version=1.7',
      data: pdf,
      displayName: '报告.pdf',
    });
    expect(block).toEqual({
      type: 'file',
      file: {
        filename: '报告.pdf',
        file_data: `data:application/pdf;base64,${pdf}`,
      },
    });
    expect(anthropicMediaBlock(block)).toEqual({
      type: 'document',
      title: '报告.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: pdf },
    });
  });

  it('rejects oversized inline PDFs at the ingestion boundary', () => {
    const atLimit = Buffer.alloc(MAX_DOCUMENT_BYTES).toString('base64');
    expect(
      inlineMediaBlock({ mimeType: 'application/pdf', data: atLimit }).type,
    ).toBe('file');
    expect(() =>
      inlineMediaBlock({
        mimeType: 'application/pdf',
        data: Buffer.alloc(MAX_DOCUMENT_BYTES + 1).toString('base64'),
      }),
    ).toThrow('20 MiB');
  });

  it('rejects missing data and unsupported Office/media types', () => {
    expect(() => inlineMediaBlock({ mimeType: 'application/pdf' })).toThrow(
      'no data',
    );
    for (const mimeType of [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'audio/mpeg',
      'application/octet-stream',
    ]) {
      expect(() => inlineMediaBlock({ mimeType, data: pdf })).toThrow(
        'images and PDF',
      );
    }
  });
});
