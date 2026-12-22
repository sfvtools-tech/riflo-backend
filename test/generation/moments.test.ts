import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost } from '../../src/generation/firestore.js';
import { momentsPromptVersion } from '../../src/generation/prompts/moments.js';
import { createGenerationProviders } from '../../src/generation/providers.js';
import { createGenerationWorker } from '../../src/generation/worker.js';
import { readSavedMoments, shortVideoBoundaries, validateSuggestedMoments } from '../../src/generation/validation.js';
import { GenerationError, unknownUsage, type GenerationClaim, type GenerationStore, type MomentsEventOutcome, type RateSnapshot, type SuggestedMoment, type Transcript } from '../../src/generation/service.js';
import { readsSkill } from './tagged.js';
import { uploadedSkills } from '../../src/generation/skills/ids.js';

function timedTranscript(): Transcript {
  const sentences: Array<[number, number, string[]]> = [
    [0, 12, ['Welcome', 'back', 'today', 'we', 'break', 'down', 'cold', 'outreach.']],
    [12.5, 28, ['Most', 'founders', 'write', 'three', 'paragraphs', 'and', 'never', 'show', 'proof.']],
    [30, 55, ['When', 'we', 'cut', 'our', 'email', 'to', 'two', 'sentences', 'replies', 'tripled.']],
    [60, 82, ['The', 'secret', 'was', 'naming', 'one', 'real', 'customer', 'result', 'first.']],
    [85, 110, ['Here', 'is', 'the', 'exact', 'template', 'you', 'can', 'copy', 'right', 'now.']],
  ];
  const words: Transcript['words'] = [];
  for (const [start, end, tokens] of sentences) {
    const step = (end - start) / tokens.length;
    tokens.forEach((text, i) => {
      words.push({ text, start: Number((start + i * step).toFixed(2)), end: Number((start + (i + 1) * step).toFixed(2)) });
    });
  }
  return { text: sentences.map(([, , t]) => t.join(' ')).join(' '), words };
}

test('validateSuggestedMoments keeps only word-safe non-overlapping moments and guarantees valid video windows', () => {
  const transcript = timedTranscript();
  const duration = 120;
  const raw = {
    moments: [
      { title: 'Exact template', hook: 'Copy this template', payoff: 'Ready to send today', summary: 'Actionable template closing.', startSeconds: 85, endSeconds: 110 },
      // Overlapping with 12.5..28 -> dropped after chronological sort keeps earlier 12.5..28
      { title: 'Overlap', hook: 'Overlap hook', payoff: 'Overlap payoff', summary: 'Should be dropped.', startSeconds: 12.5, endSeconds: 55 },
      { title: 'Why outreach fails', hook: 'Three paragraphs with no proof', payoff: 'Replies drop fast', summary: 'Crisp contrarian opening.', startSeconds: 12.5, endSeconds: 28 },
      // Invalid non-boundary timestamp
      { title: 'Bad cut', hook: 'Mid word', payoff: 'Invalid', summary: 'Should be filtered.', startSeconds: 13.1, endSeconds: 28 },
      // Too short (<10s)
      { title: 'Too short', hook: 'Short', payoff: 'Short', summary: 'Under 10s.', startSeconds: 0, endSeconds: 5 },
      // Forbidden markup
      { title: '<b>Markup</b>', hook: 'Hook', payoff: 'Payoff', summary: 'Has HTML.', startSeconds: 60, endSeconds: 82 },
      // Valid middle moment
      { title: 'Two-sentence reply lift', hook: 'Cut to two sentences', payoff: 'Replies tripled', summary: 'Concrete before/after result.', startSeconds: 30, endSeconds: 55 },
    ],
  };

  const moments = validateSuggestedMoments(raw, transcript, duration);
  assert.equal(moments.length, 3);
  assert.deepEqual(moments.map(m => [m.id, m.startSeconds, m.endSeconds]), [
    ['moment-1', 12.5, 28],
    ['moment-2', 30, 55],
    ['moment-3', 85, 110],
  ]);

  // Every returned moment must produce a valid short-video source window with zero conflict.
  for (const moment of moments) {
    const boundaries = shortVideoBoundaries(transcript, duration, {
      version: 1, status: 'resolved', formats: {}, origins: {},
      sourceWindow: { startSeconds: moment.startSeconds, endSeconds: moment.endSeconds },
    });
    assert.ok(boundaries.startSeconds.length > 0 && boundaries.endSeconds.length > 0);
  }
});

test('readSavedMoments keeps valid stored moments and drops corrupt entries', () => {
  const valid: SuggestedMoment = { id: 'moment-1', title: 'Good', hook: 'Hook', payoff: 'Payoff', summary: 'Summary', startSeconds: 10, endSeconds: 30 };
  const result = readSavedMoments([valid, { id: 'bad id!', title: 'X', hook: 'H', payoff: 'P', summary: 'S', startSeconds: 0, endSeconds: 20 }, { ...valid, startSeconds: 40, endSeconds: 30 }]);
  assert.deepEqual(result, [valid]);
  assert.equal(readSavedMoments([]), undefined);
});

const testRates = {
  inputMicrosPerMillion: 2_000_000,
  outputMicrosPerMillion: 10_000_000,
  cacheReadMicrosPerMillion: 100_000,
  cacheWriteMicrosPerMillion: null,
  transcriptionMicrosPerMinute: null,
};

const baseConfig = {
  anthropicKey: 'test', deepgramKey: 'test', ffmpegPath: '/usr/bin/ffmpeg',
  textModel: 'claude-sonnet-5-5', videoModel: 'claude-opus-5-5', newsletterModel: 'claude-opus-5-5',
  transcriptionModel: 'nova-3', transcriptionLanguage: 'en', maxOutputTokens: 1200, stageTimeoutMilliseconds: 60_000,
  rates: testRates,
  videoRates: testRates,
  newsletterRates: testRates,
};

test('extractMoments short-circuits without calling Anthropic or onRequest on clips shorter than 10 seconds', async () => {
  let called = 0;
  let marked = 0;
  const providers = createGenerationProviders({
    config: baseConfig,
    audio: async () => { throw new Error('unused'); },
    request: async () => { called++; throw new Error('should not call network'); },
  });
  const short: Transcript = { text: 'Too short.', words: [{ text: 'Too', start: 0, end: 2 }, { text: 'short.', start: 2, end: 5 }] };
  assert.equal(await providers.extractMoments!(short, 5, new AbortController().signal, () => { marked++; return true; }), null);
  assert.equal(called, 0);
  assert.equal(marked, 0);
});

test('extractMoments returns AttemptResult with usage, rates, and promptVersion and attaches metadata on failure', async () => {
  const transcript = timedTranscript();
  let responseModel = baseConfig.textModel;
  const providers = createGenerationProviders({
    config: baseConfig,
    now: () => 1_700_000_000_000,
    audio: async () => { throw new Error('unused'); },
    request: async (_url, options) => {
      assert.equal(JSON.parse(String(options!.body)).fallbacks, 'default');
      return Response.json({
        id: 'msg-moments', type: 'message', role: 'assistant', model: responseModel,
        content: [readsSkill, {
          type: 'text',
          text: JSON.stringify({
            moments: [
              { title: 'Why outreach fails', hook: 'No proof', payoff: 'Replies drop', summary: 'Sharp opening.', startSeconds: 12.5, endSeconds: 28 },
            ],
          }),
        }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    },
  });
  const extracted = await providers.extractMoments!(transcript, 120, new AbortController().signal);
  assert.ok(extracted);
  assert.equal(extracted.provider, 'anthropic');
  assert.equal(extracted.model, 'claude-sonnet-5-5');
  assert.equal(extracted.promptVersion, momentsPromptVersion + '+skill-moments@' + uploadedSkills['moments']!.version);
  assert.equal(extracted.usage.inputTokens, 1000);
  assert.equal(extracted.usage.outputTokens, 200);
  assert.equal(extracted.value.length, 1);
  const cost = estimateCost(extracted.usage, extracted.rates, 'moments');
  assert.equal(cost.status, 'estimated');
  assert.equal(cost.amountMicros, 4_000); // 1000 * 2 + 200 * 10 = 4000 micros

  responseModel = 'different-model';
  const mismatched = await providers.extractMoments!(transcript, 120, new AbortController().signal);
  assert.ok(mismatched);
  assert.equal(mismatched.usage.textCalls?.[0]?.model, responseModel);
  assert.equal(estimateCost(mismatched.usage, mismatched.rates, 'moments').status, 'unknown');

  const failingProviders = createGenerationProviders({
    config: baseConfig,
    now: () => 1_700_000_000_000,
    audio: async () => { throw new Error('unused'); },
    request: async () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, { status: 529 }),
  });
  await assert.rejects(
    () => failingProviders.extractMoments!(transcript, 120, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof GenerationError);
      assert.equal(error.code, 'moments_extraction_failed');
      assert.equal(error.model, 'claude-sonnet-5-5');
      assert.equal(error.promptVersion, momentsPromptVersion);
      assert.equal(error.rates?.model, 'claude-sonnet-5-5');
      assert.equal(error.usage.inputTokens, null);
      return true;
    },
  );

  let sentBody: any;
  const truncatedProviders = createGenerationProviders({
    config: baseConfig,
    now: () => 1_700_000_000_000,
    audio: async () => { throw new Error('unused'); },
    request: async (_url, options) => {
      sentBody = JSON.parse(String(options?.body));
      return Response.json({
        id: 'msg-trunc', type: 'message', role: 'assistant', model: baseConfig.textModel,
        content: [readsSkill, { type: 'text', text: JSON.stringify({ moments: [] }) }],
        stop_reason: 'max_tokens', stop_sequence: null,
        usage: { input_tokens: 500, output_tokens: 1200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    },
  });
  await assert.rejects(
    () => truncatedProviders.extractMoments!(transcript, 120, new AbortController().signal),
    { code: 'incomplete_generated_output', retryable: false },
  );
  assert.ok(sentBody.output_config?.format?.schema);
});

function makeTranscribeClaim(): GenerationClaim {
  const now = 1_700_000_000_000;
  return {
    workerId: 'worker-1', claimId: 'claim-1', stage: 'transcribe', slot: null, attempt: 1, startedAt: now, leaseUntil: now + 60_000,
    project: {
      id: 'proj-1', uid: 'user-1', status: 'source_ready', createdAt: now, updatedAt: now, deadline: now + 300_000,
      sourceExpiresAt: now + 300_000, storagePath: 'accounts/user-1/projects/proj-1/source.mp4', attempts: 1, errorCode: null,
      period: '2026-12', reservedSourceSeconds: 120,
      input: { source: 'youtube', videoId: 'dQw4w9WgXcQ' },
      source: { source: 'youtube', videoId: 'dQw4w9WgXcQ', name: 'Demo', mimeType: 'video/mp4', bytes: 1000, durationSeconds: 120, requiresProbe: false },
    },
    batch: {
      id: 'batch-1', uid: 'user-1', projectId: 'proj-1', status: 'transcribing', selection: { x_posts: 0, linkedin_posts: 0 },
      slots: [], createdAt: now, updatedAt: now, deadline: now + 300_000, period: '2026-12',
      transcriptionAttempts: 1, transcriptReady: false, errorCode: null, intent: 'import_transcription',
    },
  };
}

test('generation worker attaches extracted moments, records usage events, and fails soft on errors', async () => {
  const transcript = timedTranscript();
  const sampleMoment: SuggestedMoment = { id: 'moment-1', title: 'Why outreach fails', hook: 'No proof', payoff: 'Replies drop', summary: 'Sharp opening.', startSeconds: 12.5, endSeconds: 28 };
  const sampleRates: RateSnapshot = { ...testRates, model: 'claude-sonnet-5-5' };
  const sampleUsage = { ...unknownUsage(), inputTokens: 1000, outputTokens: 200, nonCachedInputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const saved: Transcript[] = [];
  const recorded: MomentsEventOutcome[] = [];
  let failEventWrite = false;
  let failed = 0;

  const store: GenerationStore = {
    claim: async () => null,
    renew: async () => true,
    markProviderInvoked: async () => true,
    saveTranscript: async (_claim: GenerationClaim, result: { value: Transcript }) => { saved.push(result.value); return true; },
    recordMomentsEvent: async (_claim: GenerationClaim, outcome: MomentsEventOutcome) => {
      if (failEventWrite) throw new Error('Firestore write failed');
      recorded.push(outcome);
    },
    fail: async () => { failed++; return true; },
    cleanup: async () => {},
  } as unknown as GenerationStore;

  const baseTranscribe = async () => ({
    value: transcript, usage: { ...unknownUsage(), seconds: 120 }, provider: 'deepgram', model: 'nova-3', promptVersion: null, rates: null,
  });

  // 1. Success path attaches moments and records succeeded usage event with costable tokens
  const workerOk = createGenerationWorker({
    store, now: () => 1_700_000_000_000,
    providers: {
      transcribe: baseTranscribe,
      extractMoments: async () => ({
        value: [sampleMoment], usage: sampleUsage, provider: 'anthropic',
        model: 'claude-sonnet-5-5', promptVersion: momentsPromptVersion, rates: sampleRates,
      }),
      generate: async () => { throw new Error('unused'); },
    },
  });
  await workerOk.runClaim(makeTranscribeClaim());
  assert.deepEqual(saved[0]?.moments, [sampleMoment]);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.status, 'succeeded');
  assert.equal(recorded[0]!.errorCode, null);
  assert.equal(recorded[0]!.model, 'claude-sonnet-5-5');
  assert.equal(recorded[0]!.promptVersion, momentsPromptVersion);
  assert.equal(estimateCost(recorded[0]!.usage, recorded[0]!.rates, 'moments').amountMicros, 4_000);
  assert.equal(failed, 0);

  // 2. Short-circuited (null) path records zero usage events
  const workerSkipped = createGenerationWorker({
    store, now: () => 1_700_000_000_000,
    providers: { transcribe: baseTranscribe, extractMoments: async () => null, generate: async () => { throw new Error('unused'); } },
  });
  await workerSkipped.runClaim(makeTranscribeClaim());
  assert.equal(saved.length, 2);
  assert.equal(saved[1]?.moments, undefined);
  assert.equal(recorded.length, 1);
  assert.equal(failed, 0);

  // 3. Extraction failure still saves transcript and records failed usage event
  const extractionError = new GenerationError(502, 'moments_extraction_failed', 'Anthropic 529');
  extractionError.model = 'claude-sonnet-5-5';
  extractionError.rates = sampleRates;
  extractionError.promptVersion = momentsPromptVersion;
  const workerFailSoft = createGenerationWorker({
    store, now: () => 1_700_000_000_000,
    providers: { transcribe: baseTranscribe, extractMoments: async (_t, _d, _s, onRequest) => { await onRequest?.({ provider: 'anthropic', model: 'claude-sonnet-5-5', rates: sampleRates, promptVersion: momentsPromptVersion }); throw extractionError; }, generate: async () => { throw new Error('unused'); } },
  });
  await workerFailSoft.runClaim(makeTranscribeClaim());
  assert.equal(saved.length, 3);
  assert.equal(saved[2]?.moments, undefined);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1]!.status, 'failed');
  assert.equal(recorded[1]!.errorCode, 'moments_extraction_failed');
  assert.equal(recorded[1]!.model, 'claude-sonnet-5-5');
  assert.equal(estimateCost(recorded[1]!.usage, recorded[1]!.rates, 'moments').status, 'unknown');
  assert.equal(failed, 0);

  // 4. Failure inside recordMomentsEvent never fails saveTranscript
  failEventWrite = true;
  await workerOk.runClaim(makeTranscribeClaim());
  assert.equal(saved.length, 4);
  assert.deepEqual(saved[3]?.moments, [sampleMoment]);
  assert.equal(failed, 0);
});


test('moments reject C1 controls in every text field', () => {
  const valid = { id: 'moment-1', title: 'Title', hook: 'Hook', payoff: 'Payoff', summary: 'Summary', startSeconds: 12.5, endSeconds: 28 };
  for (let code = 0x80; code <= 0x9f; code++) {
    for (const field of ['title', 'hook', 'payoff', 'summary'] as const) {
      const invalid = { ...valid, [field]: `${valid[field]}${String.fromCharCode(code)}` };
      assert.deepEqual(validateSuggestedMoments([invalid], timedTranscript(), 120), []);
      assert.equal(readSavedMoments([invalid]), undefined);
    }
  }
});

test('moments respect source expiry and pre-dispatch fencing without losing transcription', async () => {
  const now = 1_700_000_000_000;
  for (const scenario of ['expiry', 'stale', 'write-failed', 'allowed'] as const) {
    const claim = makeTranscribeClaim();
    if (scenario === 'expiry') claim.project.sourceExpiresAt = now + 4_999;
    const calls: string[] = [];
    const transcript = timedTranscript();
    const store = {
      markMomentsInvoked: async () => {
        calls.push('mark');
        if (scenario === 'write-failed') throw new Error('Firestore unavailable');
        return scenario !== 'stale';
      },
      saveTranscript: async (_claim: GenerationClaim, result: { value: Transcript }) => {
        calls.push('save');
        assert.deepEqual(result.value, transcript);
        return true;
      },
      fail: async () => { assert.fail('Optional moments must not fail transcription'); },
    } as unknown as GenerationStore;
    const worker = createGenerationWorker({
      store, now: () => now,
      providers: {
        transcribe: async () => ({ value: transcript, usage: unknownUsage(), provider: 'deepgram', model: 'nova-3', rates: null, promptVersion: null }),
        extractMoments: async (_t, _d, _s, onRequest) => {
          if (onRequest && !(await onRequest({ provider: 'anthropic', model: 'claude-sonnet-5-5', rates: null, promptVersion: momentsPromptVersion }))) return null;
          calls.push('extract');
          return null;
        },
        generate: async () => { throw new Error('unused'); },
      },
    });
    await worker.runClaim(claim);
    assert.deepEqual(calls, scenario === 'expiry' ? ['save'] : scenario === 'allowed' ? ['mark', 'extract', 'save'] : ['mark', 'save']);
  }
});
