/**
 * @license
 * Copyright (c) 2025 opencode
 * Modifications Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: MIT
 *
 * Adapted from OpenCode's OpenAI Chat, Anthropic Messages and Mistral Chat
 * media lowering. See third_party/opencode/README.md for the pinned sources.
 */

import type { Blob } from '@google/genai';

export type InlineMediaBlock =
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'file'; file: { filename: string; file_data: string } }
  | { type: 'document_url'; document_url: string };

// OpenCode bounds document/media ingestion independently of text truncation.
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

export function inlineMediaBlock(
  media: Blob,
  documentFormat: 'file' | 'document_url' = 'file',
): InlineMediaBlock {
  const mime = media.mimeType?.split(';', 1)[0].trim().toLowerCase();
  if (mime !== 'application/pdf' && !mime?.startsWith('image/')) {
    throw new Error(
      'This provider route supports inline images and PDF documents only.',
    );
  }

  if (!media.data) {
    throw new Error('Inline media has no data.');
  }

  if (
    mime === 'application/pdf' &&
    Buffer.byteLength(media.data, 'base64') > MAX_DOCUMENT_BYTES
  ) {
    throw new Error(
      'PDF exceeds the 20 MiB document ingestion limit. Read a smaller document or selected pages.',
    );
  }

  const url = `data:${mime};base64,${media.data}`;
  if (mime === 'application/pdf') {
    if (documentFormat === 'document_url') {
      return { type: 'document_url', document_url: url };
    }

    return {
      type: 'file',
      file: { filename: media.displayName || 'document.pdf', file_data: url },
    };
  }

  return { type: 'image_url', image_url: { url } };
}

export function anthropicMediaBlock(block: InlineMediaBlock) {
  const url =
    block.type === 'file'
      ? block.file.file_data
      : block.type === 'document_url'
        ? block.document_url
        : block.image_url.url;
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(url);
  if (!match) {
    throw new Error('Invalid inline media data.');
  }

  return {
    type: match[1] === 'application/pdf' ? 'document' : 'image',
    source: { type: 'base64', media_type: match[1], data: match[2] },
    ...(block.type === 'file' ? { title: block.file.filename } : {}),
  };
}
