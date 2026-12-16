import { PNG, JPEG, WEBP } from './image-fixtures.ts';
import { describe, it, expect } from 'vitest';

import { UNCLEAR_SENTINEL, MAX_IMAGE_BASE64_CHARS, MAX_LEGACY_IMAGE_BASE64_CHARS, buildPasteUserText, buildSystemPrompt, cleanPasteOutput, finalizePasteResponse, utcDateLabel, validatePasteRequest } from '../src/paste.ts';

// ─────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────

describe('buildSystemPrompt', () => {
  it('includes the SuperPaste identity and key terms', () => {
    const prompt = buildSystemPrompt({});
    expect(prompt).toContain('SuperPaste');
    expect(prompt).toContain('active-window context');
    expect(prompt).toContain(UNCLEAR_SENTINEL);
  });

  it('uses matchContext tone by default', () => {
    const prompt = buildSystemPrompt({});
    expect(prompt).toContain('Match the tone');
  });

  it('respects explicit tone', () => {
    const casual = buildSystemPrompt({ tone: 'casual' });
    const professional = buildSystemPrompt({ tone: 'professional' });
    expect(casual).not.toBe(professional);
    expect(casual).toContain('casual');
    expect(professional).toContain('professional');
  });

  it('falls back to matchContext for unknown tone', () => {
    const prompt = buildSystemPrompt({ tone: 'aggressive' });
    expect(prompt).toContain('Match the tone');
  });

  it('respects explicit length', () => {
    const concise = buildSystemPrompt({ length: 'concise' });
    const detailed = buildSystemPrompt({ length: 'detailed' });
    expect(concise).not.toBe(detailed);
    expect(concise).toContain("short");
    expect(detailed).toContain('thorough');
  });

  it('falls back to balanced for unknown length', () => {
    const prompt = buildSystemPrompt({ length: 'infinite' });
    expect(prompt).toContain('natural');
  });

  it('appends personal context when provided', () => {
    const prompt = buildSystemPrompt({ personal_context: 'I am a product manager at Acme.' });
    expect(prompt).toContain('product manager');
    expect(prompt).toContain('Acme');
  });

  it('omits personal context section when empty', () => {
    const withEmpty = buildSystemPrompt({ personal_context: '' });
    const withSpaces = buildSystemPrompt({ personal_context: '   ' });
    expect(withEmpty).toBe(withSpaces);
    expect(withEmpty).not.toContain('## About the user');
  });

  it('truncates personal context at 2000 chars', () => {
    const long = buildSystemPrompt({ personal_context: 'x'.repeat(3000) });
    // Should contain 2000 chars of context, not 3000
    const match = long.match(/## About the user\n(.+)/);
    expect(match).not.toBeNull();
    expect(match![1].length).toBe(2000);
  });

  it('output section mentions raw text', () => {
    const prompt = buildSystemPrompt({});
    expect(prompt).toContain('Raw text');
  });
});

describe('utcDateLabel and the user turn', () => {
  it('formats the UTC weekday and date', () => {
    expect(utcDateLabel(new Date('2026-07-14T23:30:00Z'))).toBe('Tuesday, 2026-07-14');
    // Just past midnight UTC is already the next day, whatever the server's zone.
    expect(utcDateLabel(new Date('2026-07-15T00:05:00Z'))).toBe('Wednesday, 2026-07-15');
  });

  it('puts the date and window metadata in the user turn', () => {
    const text = buildPasteUserText({ app_name: 'Mail', window_title: 'Inbox' }, new Date('2026-01-01T12:00:00Z'));
    expect(text).toContain('Application: Mail');
    expect(text).toContain('Window: Inbox');
    expect(text).toContain("Today's date (UTC): Thursday, 2026-01-01");
    expect(buildPasteUserText({})).not.toContain('Application:');
  });
});

describe('paste prompt output rules', () => {
  const prompt = buildSystemPrompt({});
  it('forbids preambles, quotes, fences, placeholders, and repeats', () => {
    expect(prompt).toContain('single focused field');
    expect(prompt).toContain("Here's");
    expect(prompt).toMatch(/quotation marks/);
    expect(prompt).toMatch(/code fences, even for code/);
    expect(prompt).toContain('[Your Name]');
    expect(prompt).toMatch(/already in the focused field/);
    expect(prompt).toMatch(/markdown editor/);
  });
});

describe('cleanPasteOutput', () => {
  it('strips one wrapping code fence, keeping the code verbatim', () => {
    expect(cleanPasteOutput('```python\ndef f():\n    return 1\n```')).toBe('def f():\n    return 1');
    expect(cleanPasteOutput('```\nplain\n```')).toBe('plain');
  });

  it('leaves fences that do not wrap the whole output', () => {
    const mixed = 'Run this:\n```\nls\n```\nthen check.';
    expect(cleanPasteOutput(mixed)).toBe(mixed);
    const two = '```\na\n```\n\n```\nb\n```';
    expect(cleanPasteOutput(two)).toBe(two);
  });

  it('strips one pair of wrapping straight or curly quotes', () => {
    expect(cleanPasteOutput('"Sounds good, see you then."')).toBe('Sounds good, see you then.');
    expect(cleanPasteOutput('“Sounds good.”')).toBe('Sounds good.');
    expect(cleanPasteOutput("'ok then'")).toBe('ok then');
  });

  it('keeps quotes that are part of the text', () => {
    expect(cleanPasteOutput('"Yes," she said, "go."')).toBe('"Yes," she said, "go."');
    expect(cleanPasteOutput('‘I don’t know’')).toBe('‘I don’t know’');
    expect(cleanPasteOutput('He said "hi"')).toBe('He said "hi"');
  });

  it('strips a leading "Here\'s ...:" line', () => {
    expect(cleanPasteOutput("Here's a reply you can send:\n\nThanks, Friday works.")).toBe('Thanks, Friday works.');
    expect(cleanPasteOutput('Here is the code:\n```js\nx()\n```')).toBe('x()');
    expect(cleanPasteOutput('Here’s my draft:\n"Hi Sam"')).toBe('Hi Sam');
  });

  it('keeps "Here" sentences that are the content', () => {
    expect(cleanPasteOutput("Here's the thing: we ship Friday.")).toBe("Here's the thing: we ship Friday.");
    expect(cleanPasteOutput('Here is the summary of the meeting.\nNext line.')).toBe('Here is the summary of the meeting.\nNext line.');
    expect(cleanPasteOutput('Here is what I need:')).toBe('Here is what I need:');
  });

  it('leaves the unclear sentinel and ordinary text unchanged', () => {
    expect(cleanPasteOutput(UNCLEAR_SENTINEL)).toBe(UNCLEAR_SENTINEL);
    expect(cleanPasteOutput('  Thanks!  ')).toBe('Thanks!');
  });
});

describe('validatePasteRequest', () => {
  it('rejects non-object body', () => {
    expect(validatePasteRequest('hello').ok).toBe(false);
    expect(validatePasteRequest(null).ok).toBe(false);
    expect(validatePasteRequest(42).ok).toBe(false);
  });

  it('rejects missing image', () => {
    expect(validatePasteRequest({}).ok).toBe(false);
  });

  it('rejects unsupported media type', () => {
    const result = validatePasteRequest({
      image: { data: 'abc123', media_type: 'image/gif' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('unsupported');
  });

  it('rejects empty image data', () => {
    const result = validatePasteRequest({
      image: { data: '', media_type: 'image/jpeg' },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects oversized image data as too large', () => {
    const large = 'a'.repeat(MAX_IMAGE_BASE64_CHARS + 1);
    const result = validatePasteRequest({
      image: { data: large, media_type: 'image/jpeg' },
    });
    expect(result).toMatchObject({ ok: false, status: 413, code: 'image_too_large' });
  });

  it('caps legacy images at the provider limit', () => {
    const legacy = (data: string) => validatePasteRequest({ model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] });
    expect(legacy(PNG).ok).toBe(true);
    expect(legacy('A'.repeat(MAX_LEGACY_IMAGE_BASE64_CHARS + 4))).toMatchObject({ ok: false, status: 413, code: 'image_too_large' });
    expect(legacy('AAAA')).toMatchObject({ ok: false, error: 'unrecognized legacy request' });
  });

  it('rejects non-string metadata fields', () => {
    const result = validatePasteRequest({
      image: { data: JPEG, media_type: 'image/jpeg' },
      app_name: 42,
    });
    expect(result.ok).toBe(false);
  });

  it('accepts valid minimal request', () => {
    const result = validatePasteRequest({
      image: { data: JPEG, media_type: 'image/jpeg' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.req.image.data).toBe(JPEG);
      expect(result.req.image.media_type).toBe('image/jpeg');
    }
  });

  it('accepts valid full request', () => {
    const result = validatePasteRequest({
      image: { data: PNG, media_type: 'image/png' },
      app_name: 'Mail',
      window_title: 'Inbox',
      tone: 'professional',
      length: 'concise',
      personal_context: 'I am a lawyer.',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.req.app_name).toBe('Mail');
      expect(result.req.window_title).toBe('Inbox');
      expect(result.req.tone).toBe('professional');
      expect(result.req.length).toBe('concise');
      expect(result.req.personal_context).toBe('I am a lawyer.');
    }
  });

  it('truncates long app_name and window_title', () => {
    const longString = 'x'.repeat(500);
    const result = validatePasteRequest({
      image: { data: JPEG, media_type: 'image/jpeg' },
      app_name: longString,
      window_title: longString,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.req.app_name?.length).toBe(200);
      expect(result.req.window_title?.length).toBe(200);
    }
  });

  it('accepts webp images', () => {
    const result = validatePasteRequest({
      image: { data: WEBP, media_type: 'image/webp' },
    });
    expect(result.ok).toBe(true);
  });
});
describe('finalizePasteResponse', () => {
  it('drops thinking blocks so content[0] is text', () => {
    const body = JSON.stringify({
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: 'hello' },
      ],
      stop_reason: 'end_turn',
    });
    const out = finalizePasteResponse(body)!;
    expect(out.hasText).toBe(true);
    const parsed = JSON.parse(out.body);
    expect(parsed.content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(parsed.stop_reason).toBe('end_turn');
  });

  it('cleans finished output but leaves truncated output alone', () => {
    const fenced = '```\ncode\n```';
    const done = JSON.parse(finalizePasteResponse(JSON.stringify({ content: [{ type: 'text', text: fenced }], stop_reason: 'end_turn' }))!.body);
    expect(done.content[0].text).toBe('code');
    const cut = JSON.parse(finalizePasteResponse(JSON.stringify({ content: [{ type: 'text', text: '```\ncode' }], stop_reason: 'max_tokens' }))!.body);
    expect(cut.content[0].text).toBe('```\ncode');
  });

  it('reports empty output and rejects non-messages', () => {
    expect(finalizePasteResponse(JSON.stringify({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' }))!.hasText).toBe(false);
    expect(finalizePasteResponse('not json')).toBeNull();
    expect(finalizePasteResponse('{"error":{}}')).toBeNull();
  });
});
