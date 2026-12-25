import { ProjectError } from '../../src/projects/service.js';
import { HttpError } from '../../src/shared/id.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationWorker } from '../../src/generation/worker.js';
import { GenerationError, unknownUsage, type GeneratedOutput, type GenerationClaim, type GenerationProviders, type GenerationStore } from '../../src/generation/service.js';
import { validateCarousel, validateShortPost, validateShortVideo } from '../../src/generation/validation.js';

test('worker requests complete feature history, retaining standalone and thread context and omitted count', async () => {
  const records: GeneratedOutput[] = Array.from({ length: 17 }, (_, index) => ({
    id: `x-${index}`, feature: 'x_posts', text: `Previous ${index}`, createdAt: index, expiresAt: 10000,
    model: 'fixture', promptVersion: 'fixture',
    ...(index % 2 ? { data: { status: 'ok' as const, kind: 'thread' as const, posts: [`Previous ${index}`, 'Another point'], numbering: 'exclude' as const } } : {}),
  }));
  records.push(
    { ...records[0]!, id: 'expired', text: 'Expired', createdAt: 100, expiresAt: 1000 },
    { ...records[1]!, id: 'malformed', text: 'Invalid thread', createdAt: 101, data: { status: 'ok', kind: 'thread', posts: [], numbering: 'exclude' } },
    { ...records[0]!, id: 'linkedin', feature: 'linkedin_posts', text: 'Other format', createdAt: 102 },
    { ...records[0]!, id: 'blog', feature: 'blogs', text: 'Other long format', createdAt: 103, data: { status: 'ok', title: 'Title', bodyMarkdown: 'Body' } },
  );
  const claim = { project: { uid: 'worker-fixture', id: 'project', source: { durationSeconds: 60 } }, batch: { deadline: 10000, selection: { x_posts: 1, linkedin_posts: 0 } }, stage: 'generate', slot: { id: 'new', feature: 'x_posts' } } as GenerationClaim;
  let received: readonly GeneratedOutput[] | undefined;
  let returned: readonly GeneratedOutput[] | undefined;
  let saved = false;
  const store = {
    claim: async () => claim,
    transcript: async () => ({ text: 'Source', words: [] }),
    outputs: async (uid: string, projectId: string, now: number, feature?: GeneratedOutput['feature']) => {
      assert.deepEqual([uid, projectId, now, feature], ['worker-fixture', 'project', 1000, 'x_posts']);
      returned = records.filter(output => output.feature === feature);
      return returned;
    },
    saveOutput: async () => { saved = true; return true; },
    fail: async () => { assert.fail('History generation must succeed.'); },
  } as unknown as GenerationStore;
  const providers = {
    generate: async (_transcript, _slot, _selection, _signal, _onRequest, options) => {
      received = options!.previousOutputs;
      assert.equal(options!.deadline, 10000);
      return { value: 'New output', usage: unknownUsage(), provider: 'fixture', model: 'fixture', promptVersion: null, rates: null };
    },
  } as GenerationProviders;
  assert.equal(await createGenerationWorker({ store, providers, now: () => 1000 }).runOnce(), true);
  assert.ok(received);
  assert.equal(received, returned);
  assert.equal(saved, true);
});

for (const scenario of [
  { stage: 'transcribe', feature: null, abortAfter: 100 },
  { stage: 'generate', feature: 'short_videos', abortAfter: 100 },
  { stage: 'generate', feature: 'x_posts', abortAfter: 300 },
  { stage: 'generate', feature: 'carousels', abortAfter: 300 },
] as const) {
  test(`${scenario.stage}/${scenario.feature ?? 'audio'} aborts at its required resource expiry`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let clock = 1000;
    let signal: AbortSignal | undefined;
    let failures = 0;
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const claim = {
      project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 1100, source: { durationSeconds: 10 } },
      batch: { deadline: 2000 }, stage: scenario.stage,
      slot: scenario.feature ? { id: 'output', feature: scenario.feature } : null,
      transcriptExpiresAt: 1300,
    } as GenerationClaim;
    const store = {
      claim: async () => claim,
      transcript: async () => ({ text: 'Source text', words: [] }),
      outputs: async () => [],
      markProviderInvoked: async () => true,
      renew: async () => true,
      fail: async () => { failures++; return true; },
    } as unknown as GenerationStore;
    const waitForAbort = async (requestSignal: AbortSignal) => {
      signal = requestSignal;
      ready();
      return new Promise<never>((_resolve, reject) => requestSignal.addEventListener('abort', () => reject(Error('Aborted at expiry.')), { once: true }));
    };
    const providers: GenerationProviders = {
      transcribe: async (_project, requestSignal) => waitForAbort(requestSignal),
      generate: async (_transcript, _slot, _selection, requestSignal) => waitForAbort(requestSignal),
    };
    const worker = createGenerationWorker({ store, providers, now: () => clock, stageTimeoutMilliseconds: 1000 });
    const work = worker.runOnce();
    await started;
    clock += scenario.abortAfter - 1;
    context.mock.timers.tick(scenario.abortAfter - 1);
    assert.equal(signal!.aborted, false);
    clock++;
    context.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal!.aborted, true);
    assert.equal(await work, true);
    assert.equal(failures, 1);
  });
}

for (const stageTimeoutMilliseconds of [1000, 400]) {
  test(`retention extension rechecks the resource without extending the ${stageTimeoutMilliseconds}ms stage budget`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let clock = 1000;
    let signal!: AbortSignal;
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const claim = { project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 1100, source: { durationSeconds: 10 } }, batch: { deadline: 5000 }, stage: 'generate', slot: { id: 'output', feature: 'x_posts' }, transcriptExpiresAt: 1300 } as GenerationClaim;
    const store = {
      claim: async () => claim, transcript: async () => ({ text: 'Source', words: [] }), outputs: async () => [],
      renew: async () => { claim.transcriptExpiresAt = 1800; return true; }, fail: async () => true,
    } as unknown as GenerationStore;
    const providers: GenerationProviders = { transcribe: async () => { throw Error('Unexpected transcription.'); }, generate: async (_transcript, _slot, _selection, requestSignal) => {
      signal = requestSignal; ready();
      return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(Error('Expired.')), { once: true }));
    } };
    const work = createGenerationWorker({ store, providers, now: () => clock, stageTimeoutMilliseconds }).runOnce();
    await started;
    clock = 1300; context.mock.timers.tick(300);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false, 'A renewed transcript must survive its old deadline.');
    const end = stageTimeoutMilliseconds === 400 ? 1400 : 1800;
    clock = end; context.mock.timers.tick(end - 1300);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
    assert.equal(await work, true);
  });
}


for (const scenario of ['transport', 'validation', 'render', 'before_request', 'transcription'] as const) {
  test(`failed ${scenario} attempt retains known provider metadata without inventing usage`, async () => {
    const claim = {
      project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 10000, source: { durationSeconds: 60 } },
      batch: { deadline: 10000, selection: { x_posts: 1, linkedin_posts: 0 } },
      stage: scenario === 'transcription' ? 'transcribe' : 'generate',
      slot: { id: 'output', feature: scenario === 'render' ? 'carousels' : 'x_posts' },
    } as GenerationClaim;
    let failed: Parameters<GenerationStore['fail']>[1] | undefined;
    let invoked: Parameters<GenerationStore['markProviderInvoked']>[1] | undefined;
    const store = {
      claim: async () => claim,
      transcript: async () => scenario === 'before_request' ? null : { text: 'Source text', words: [] },
      outputs: async () => [],
      markProviderInvoked: async (_claim: GenerationClaim, metadata: Parameters<GenerationStore['markProviderInvoked']>[1]) => { invoked = metadata; return true; },
      renew: async () => true,
      fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
    } as unknown as GenerationStore;
    const measured = { ...unknownUsage(), inputTokens: 100, outputTokens: 20 };
    const providers: GenerationProviders = {
      transcribe: async (_project, _signal, onRequest) => {
        await onRequest({ provider: 'deepgram', model: 'transcription-model', rates: null, promptVersion: null });
        throw new GenerationError(503, 'transcription_failed', 'Unavailable.', true);
      },
      generate: async (_transcript, _slot, _selection, _signal, onRequest) => {
        await onRequest({ provider: 'anthropic', model: 'configured-model', rates: null, promptVersion: 'test-prompt-v2' });
        if (scenario === 'render') return { value: { status: 'ok', slides: [] }, usage: measured, provider: 'anthropic', model: 'resolved-model', promptVersion: 'test-prompt-v2', rates: null };
        const error = new GenerationError(502, 'text_generation_failed', 'Unavailable.', scenario === 'transport', scenario === 'validation' ? measured : unknownUsage());
        if (scenario === 'validation') error.model = 'resolved-model';
        throw error;
      },
    };
    const worker = createGenerationWorker({ store, providers, now: () => 1000, renderCarousel: async () => { throw Error('Render failed.'); } });
    assert.equal(await worker.runOnce(), true);
    assert.ok(failed);
    if (scenario === 'before_request') {
      assert.equal(invoked, undefined);
      assert.equal(failed.model, null);
      assert.equal(failed.promptVersion, null);
    } else if (scenario === 'transcription') {
      assert.equal(invoked!.promptVersion, null);
      assert.equal(failed.promptVersion, null);
      assert.equal(failed.model, 'transcription-model');
    } else {
      assert.equal(invoked!.promptVersion, 'test-prompt-v2');
      assert.equal(failed.promptVersion, 'test-prompt-v2');
      assert.equal(failed.model, scenario === 'transport' ? 'configured-model' : 'resolved-model');
    }
    assert.equal(failed.usage.inputTokens, scenario === 'validation' || scenario === 'render' ? 100 : null);
  });
}

for (const outcome of ['saved', 'failed', 'unresolved'] as const) {
  test(`ambiguous media delivery resolves durable ${outcome} ownership before any orphan fence`, async () => {
    let failureChecked = false;
    let canonical = false;
    const removed: string[] = [];
    const claim = { project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 10000, source: { durationSeconds: 10 } }, batch: { deadline: 10000, selection: { carousels: 1 } }, stage: 'generate', slot: { id: 'output', feature: 'carousels' } } as GenerationClaim;
    const asset = { id: 'slide-1', storagePath: 'owned-attempt', contentType: 'image/png', bytes: 1, width: 1080, height: 1350 } as const;
    const store = {
      claim: async () => claim, transcript: async () => ({ text: 'Source', words: [] }), outputs: async () => [], renew: async () => true,
      saveOutput: async () => { throw Error('Delivery reply lost.'); },
      fail: async () => { failureChecked = true; if (outcome === 'unresolved') throw Error('Failure reply lost.'); canonical = outcome === 'saved'; return !canonical; },
      referencesAssets: async () => { assert.equal(failureChecked, true); return canonical; },
      output: async () => { throw Error('Availability is not canonical ownership.'); },
    } as unknown as GenerationStore;
    const providers: GenerationProviders = { transcribe: async () => { throw Error('Unexpected transcription.'); }, generate: async () => ({ value: { status: 'ok', slides: [] }, usage: unknownUsage(), provider: 'fixture', model: 'fixture', promptVersion: null, rates: null }) };
    const run = createGenerationWorker({ store, providers, now: () => 1000, renderCarousel: async () => [asset], deleteAsset: async path => { removed.push(path); } }).runOnce();
    if (outcome === 'unresolved') await assert.rejects(run, /Failure reply lost/); else assert.equal(await run, true);
    assert.equal(failureChecked, true);
    assert.deepEqual(removed, outcome === 'failed' ? ['owned-attempt'] : []);
  });
}

test('worker persists safe validation measurements and logs only rule labels', async context => {
  const warnings = context.mock.method(console, 'warn', () => {});
  context.mock.method(console, 'info', () => {});
  const claim = {
    project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 10000, source: { durationSeconds: 60 } },
    batch: { deadline: 10000, selection: { x_posts: 1, linkedin_posts: 0 } },
    stage: 'generate', slot: { id: 'output', feature: 'x_posts' },
  } as GenerationClaim;
  let failed: Parameters<GenerationStore['fail']>[1] | undefined;
  const store = {
    claim: async () => claim,
    transcript: async () => ({ text: 'Source text', words: [] }),
    outputs: async () => [],
    fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
  } as unknown as GenerationStore;
  const providers = {
    generate: async () => validateShortPost({ status: 'ok', text: '界'.repeat(141) }, 'x_posts'),
  } as unknown as GenerationProviders;
  assert.equal(await createGenerationWorker({ store, providers, now: () => 1000 }).runOnce(), true);
  assert.deepEqual(failed!.validation, { reason: 'character_limit', field: 'text', actual: 282, limit: 280 });
  assert.equal(failed!.retryable, false);
  assert.match(JSON.stringify(warnings.mock.calls), /validationReason.*character_limit/);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /界/);

  providers.generate = async () => {
    const error = new GenerationError(502, 'invalid_generated_output', 'private-output');
    Object.defineProperty(error, 'validation', { get() { throw Error('private-output'); } });
    throw error;
  };
  assert.equal(await createGenerationWorker({ store, providers, now: () => 1000 }).runOnce(), true);
  assert.equal(failed!.validation, undefined);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls), /private-output/);
});

for (const outcome of ['success', 'failure', 'fixed-timeout'] as const) {
  test(`worker drains an in-flight resource renewal on ${outcome} without scheduling work after teardown`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    let releaseRenew!: (value: boolean) => void;
    let releaseProvider!: () => void;
    let renewals = 0;
    let finished = false;
    let clock = 1000;
    const claim = { project: { uid: 'renewal-fixture', id: 'project', sourceExpiresAt: 5000, source: { durationSeconds: 10 } }, batch: { deadline: 5000 }, stage: 'generate', slot: { id: 'output', feature: 'x_posts' }, transcriptExpiresAt: 5000 } as GenerationClaim;
    const store = {
      claim: async () => claim, transcript: async () => ({ text: 'source', words: [] }), outputs: async () => [],
      renew: () => { renewals++; return new Promise<boolean>(resolve => { releaseRenew = resolve; }); },
      saveOutput: async () => true, fail: async () => true,
    } as unknown as GenerationStore;
    const providers = { generate: async (_transcript: unknown, _slot: unknown, _selection: unknown, signal: AbortSignal) => {
      await new Promise<void>((resolve, reject) => {
        releaseProvider = () => outcome === 'failure' ? reject(Error('Provider failed.')) : resolve();
        signal.addEventListener('abort', () => reject(Error('Fixed stage deadline.')), { once: true });
      });
      return { value: { status: 'ok', text: 'output' }, usage: unknownUsage(), provider: 'fixture', model: 'fixture', rates: null, promptVersion: null };
    } } as unknown as GenerationProviders;
    const work = createGenerationWorker({ store, providers, now: () => clock, leaseMilliseconds: 30, stageTimeoutMilliseconds: 100 }).runOnce().then(value => { finished = true; return value; });
    await flush();
    context.mock.timers.tick(10);
    await flush();
    assert.equal(renewals, 1);
    if (outcome === 'fixed-timeout') { clock = 1100; context.mock.timers.tick(90); }
    else releaseProvider();
    await flush();
    assert.equal(finished, false, 'Teardown must wait for the already-running SDK request.');
    releaseRenew(true);
    assert.equal(await work, true);
    clock = 6000; context.mock.timers.tick(10000);
    await flush();
    assert.equal(renewals, 1, 'A late renewal must not recreate timers or access the SDK.');
  });
}


test('worker preserves retention authority failures without retrying', async () => {
  const claim = { project: { id: 'project', uid: 'alice' }, batch: { deadline: 10000 }, stage: 'generate', slot: { id: 'output', feature: 'x_posts' } } as GenerationClaim;
  let failed: Parameters<GenerationStore['fail']>[1] | undefined;
  const store = {
    claim: async () => claim,
    transcript: async () => { throw new ProjectError(409, 'retention_unavailable', 'Account storage settings are unavailable.'); },
    fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
  } as unknown as GenerationStore;
  await createGenerationWorker({ store, providers: {} as GenerationProviders, now: () => 1000 }).runOnce();
  assert.equal(failed?.code, 'retention_unavailable');
  assert.equal(failed?.retryable, false);
});

test('worker retries transient 503 HttpErrors, respects non-retryable config codes, threads cleanup signal, and bounds previousOutputs', async () => {
  const claim = { project: { id: 'project', uid: 'alice' }, batch: { deadline: 10000 }, stage: 'generate', slot: { id: 'output', feature: 'x_posts' } } as GenerationClaim;
  let failed: Parameters<GenerationStore['fail']>[1] | undefined;
  let observedLimit: number | undefined;
  let observedSignal: AbortSignal | undefined;
  let transcriptError: Error | undefined;
  const store = {
    claim: async () => claim,
    transcript: async () => {
      if (transcriptError) throw transcriptError;
      return { text: 'Source', words: [] };
    },
    outputs: async (_uid: string, _projectId: string, _now: number, _feature?: GeneratedOutput['feature'], limit?: number) => {
      observedLimit = limit;
      return [];
    },
    saveOutput: async () => true,
    fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
    cleanup: async (_now: number, signal?: AbortSignal) => { observedSignal = signal; },
  } as unknown as GenerationStore;
  const providers: GenerationProviders = {
    transcribe: async () => { throw new Error('unused'); },
    generate: async () => ({ value: 'Post', usage: unknownUsage(), provider: 'fixture', model: 'fixture', promptVersion: null, rates: null }),
  };
  const worker = createGenerationWorker({ store, providers, now: () => 1000 });

  await worker.runOnce();
  assert.equal(observedLimit, 50);

  transcriptError = new HttpError(503, 'service_unavailable', 'Transient outage.');
  await worker.runOnce();
  assert.equal(failed?.code, 'service_unavailable');
  assert.equal(failed?.retryable, true);

  transcriptError = new HttpError(503, 'source_not_configured', 'Missing config.');
  await worker.runOnce();
  assert.equal(failed?.code, 'source_not_configured');
  assert.equal(failed?.retryable, false);

  transcriptError = new HttpError(502, 'invalid_generation_controls', 'Bad controls.');
  await worker.runOnce();
  assert.equal(failed?.code, 'invalid_generation_controls');
  assert.equal(failed?.retryable, false);

  const controller = new AbortController();
  await worker.cleanup(controller.signal);
  assert.equal(observedSignal, controller.signal);
});

for (const scenario of ['shutdown', 'timeout', 'lease-lost'] as const) {
  test(`worker distinguishes ${scenario} between LLM completion and render`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const shutdown = new AbortController();
    let clock = 1000;
    let failed: Parameters<GenerationStore['fail']>[1] | undefined;
    const claim = {
      project: { uid: 'worker-fixture', id: 'project', sourceExpiresAt: 10000, source: { durationSeconds: 60 } },
      batch: { deadline: 10000, selection: { carousels: 1 } },
      stage: 'generate', slot: { id: 'output', feature: 'carousels' },
    } as GenerationClaim;
    const store = {
      claim: async () => claim,
      transcript: async () => ({ text: 'Source', words: [] }),
      outputs: async () => [],
      renew: async () => scenario !== 'lease-lost',
      fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
    } as unknown as GenerationStore;
    const providers = {
      transcribe: async () => { throw new Error('unused'); },
      generate: async () => {
        if (scenario === 'shutdown') shutdown.abort();
        if (scenario === 'timeout') { clock = 1500; context.mock.timers.tick(500); }
        return { value: { status: 'ok', slides: [] }, usage: { ...unknownUsage(), inputTokens: 10, outputTokens: 5 }, provider: 'anthropic', model: 'fixture', promptVersion: null, rates: null };
      },
    } as GenerationProviders;
    const worker = createGenerationWorker({ store, providers, now: () => clock, stageTimeoutMilliseconds: 500, renderCarousel: async () => assert.fail('must not render') });
    await worker.runOnce(shutdown.signal);
    assert.equal(failed?.code, scenario === 'shutdown' ? 'worker_shutdown' : scenario === 'timeout' ? 'generation_interrupted' : 'stale_generation');
    assert.equal(failed?.retryable, scenario !== 'lease-lost');
    assert.equal(failed?.usage.inputTokens, 10);
  });
}

test('short_videos render gets its own renderTimeoutMilliseconds budget while still honoring render and batch deadlines', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const videoAsset = { id: 'clip', storagePath: 'clip.mp4', contentType: 'video/mp4' as const, bytes: 10, width: 1080, height: 1920, durationSeconds: 15 };

  // 1) Render outlasts stageTimeoutMilliseconds (100ms) and succeeds inside renderTimeoutMilliseconds.short_videos (400ms).
  {
    let clock = 1000;
    let saved = false;
    let finishRender!: () => void;
    let renderStarted!: () => void;
    const started = new Promise<void>(resolve => { renderStarted = resolve; });
    const claim = {
      project: { uid: 'alice', id: 'project', sourceExpiresAt: 5000, source: { durationSeconds: 60 } },
      batch: { deadline: 5000, selection: { x_posts: 0, linkedin_posts: 0, short_videos: 1 } },
      stage: 'generate', slot: { id: 'video-1', feature: 'short_videos' }, transcriptExpiresAt: 5000,
    } as GenerationClaim;
    const store = {
      claim: async () => claim,
      transcript: async () => ({ text: 'Source', words: [] }),
      outputs: async () => [],
      renew: async () => true,
      saveOutput: async () => { saved = true; return true; },
      fail: async () => assert.fail('Render within renderTimeoutMilliseconds must not fail.'),
    } as unknown as GenerationStore;
    const providers = {
      transcribe: async () => { throw new Error('unused'); },
      generate: async () => {
        clock += 80;
        context.mock.timers.tick(80);
        return { value: { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 15 }] }, usage: unknownUsage(), provider: 'anthropic', model: 'fixture', promptVersion: null, rates: null };
      },
    } as GenerationProviders;
    const worker = createGenerationWorker({
      store, providers, now: () => clock, stageTimeoutMilliseconds: 100, renderTimeoutMilliseconds: { short_videos: 400 },
      renderVideo: async (_plan, _claim, _transcript, signal) => {
        renderStarted();
        await new Promise<void>((resolve, reject) => {
          finishRender = resolve;
          signal.addEventListener('abort', () => reject(new Error('Aborted prematurely.')), { once: true });
        });
        assert.equal(signal.aborted, false);
        return [videoAsset];
      },
    });
    const run = worker.runOnce();
    await started;
    // Advance well past original stageTimeoutMilliseconds (100ms) while staying within renderTimeoutMilliseconds (400ms).
    clock += 250;
    context.mock.timers.tick(250);
    await flush();
    finishRender();
    assert.equal(await run, true);
    assert.equal(saved, true);
  }

  // 2) Render still aborts when either renderTimeoutMilliseconds or batch.deadline expires.
  for (const scenario of ['render-timeout', 'batch-deadline'] as const) {
    let clock = 1000;
    let renderSignal!: AbortSignal;
    let renderStarted!: () => void;
    let failed: Parameters<GenerationStore['fail']>[1] | undefined;
    const started = new Promise<void>(resolve => { renderStarted = resolve; });
    const claim = {
      project: { uid: 'alice', id: 'project', sourceExpiresAt: 5000, source: { durationSeconds: 60 } },
      batch: { deadline: scenario === 'batch-deadline' ? 1250 : 5000, selection: { x_posts: 0, linkedin_posts: 0, short_videos: 1 } },
      stage: 'generate', slot: { id: 'video-1', feature: 'short_videos' }, transcriptExpiresAt: 5000,
    } as GenerationClaim;
    const store = {
      claim: async () => claim,
      transcript: async () => ({ text: 'Source', words: [] }),
      outputs: async () => [],
      renew: async () => true,
      fail: async (_claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { failed = failure; return true; },
    } as unknown as GenerationStore;
    const providers = {
      transcribe: async () => { throw new Error('unused'); },
      generate: async () => {
        clock += 50;
        context.mock.timers.tick(50);
        return { value: { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 15 }] }, usage: unknownUsage(), provider: 'anthropic', model: 'fixture', promptVersion: null, rates: null };
      },
    } as GenerationProviders;
    const worker = createGenerationWorker({
      store, providers, now: () => clock, stageTimeoutMilliseconds: 100, renderTimeoutMilliseconds: { short_videos: 400 },
      renderVideo: async (_plan, _claim, _transcript, signal) => {
        renderSignal = signal;
        renderStarted();
        return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Aborted at deadline.')), { once: true }));
      },
    });
    const run = worker.runOnce();
    await started;
    const limit = scenario === 'batch-deadline' ? 200 : 400;
    clock += limit - 1;
    context.mock.timers.tick(limit - 1);
    await flush();
    assert.equal(renderSignal.aborted, false);
    clock += 1;
    context.mock.timers.tick(1);
    await flush();
    assert.equal(renderSignal.aborted, true);
    assert.equal(await run, true);
    assert.equal(failed?.code, 'generation_interrupted');
  }
});

const planWords = Array.from({ length: 60 }, (_, index) => ({ text: `w${index}`, start: index, end: index + 1 }));
const planTranscript = { text: planWords.map(word => word.text).join(' '), words: planWords };
// Raw plans as Claude returns them; revalidation changes them (phrases split, text trimmed), so a render shows which one it got.
const plans = {
  short_videos: { status: 'ok', segments: [{ startSeconds: 0, endSeconds: 20 }], edit: { cuts: [], phrases: [{ from: 0, to: 19, keyword: 3 }], punchIns: [], captionStyle: 'line' } },
  carousels: { status: 'ok', slides: Array.from({ length: 5 }, (_, index) => ({ title: ` Slide ${index + 1} `, body: `Body ${index + 1}` })) },
};
const brokenPlans = { short_videos: { status: 'ok', segments: [{ startSeconds: 0.5, endSeconds: 20 }] }, carousels: { status: 'ok', slides: [] } };

function planWorld(feature: 'short_videos' | 'carousels', { savePlan = true }: { savePlan?: boolean } = {}) {
  const slot: GenerationClaim['slot'] & object = { id: 'slot-1', feature, ordinal: 0, status: 'pending', attempts: 0, errorCode: null };
  const eventUsage = new Map<number, number | null>();
  const state = { attempt: 0, generated: 0, saved: undefined as { value: unknown; model: string } | undefined, invokedAttempts: [] as number[], failures: [] as string[], rendered: [] as unknown[], staged: 0 };
  const store = {
    claim: async () => ({
      project: { uid: 'alice', id: 'project', sourceExpiresAt: 10000, source: { durationSeconds: 60 } },
      batch: { deadline: 10000, selection: { x_posts: 0, linkedin_posts: 0, [feature]: 1 } },
      stage: 'generate', slot: structuredClone({ ...slot, attempts: ++state.attempt }), attempt: state.attempt, transcriptExpiresAt: 10000,
    }) as GenerationClaim,
    transcript: async () => planTranscript,
    outputs: async () => [],
    markProviderInvoked: async (claim: GenerationClaim) => { state.invokedAttempts.push(claim.attempt); return true; },
    renew: async () => true,
    savePlan: async (claim: GenerationClaim, plan: NonNullable<typeof slot.plan>) => {
      if (!savePlan) return false;
      slot.plan = plan;
      eventUsage.set(claim.attempt, plan.usage.inputTokens);
      return true;
    },
    saveOutput: async (claim: GenerationClaim, result: Parameters<GenerationStore['saveOutput']>[1]) => {
      eventUsage.set(claim.attempt, result.usage.inputTokens);
      state.saved = { value: result.value, model: result.model };
      return true;
    },
    fail: async (claim: GenerationClaim, failure: Parameters<GenerationStore['fail']>[1]) => { state.failures.push(failure.code); eventUsage.set(claim.attempt, failure.usage.inputTokens); return true; },
  } as unknown as GenerationStore;
  const providers = {
    generate: async () => {
      state.generated++;
      return { value: structuredClone(plans[feature]), usage: { ...unknownUsage(), inputTokens: 100 }, provider: 'anthropic', model: 'fresh', promptVersion: 'v1', rates: null };
    },
  } as unknown as GenerationProviders;
  const render = async (value: unknown) => {
    state.rendered.push(value);
    if (state.rendered.length === 1) throw Error('render crashed.');
    return [{ id: 'asset', storagePath: 'asset', contentType: 'video/mp4' as const, bytes: 10, width: 1080, height: 1920, durationSeconds: 20 }];
  };
  const stageSource = async () => { state.staged++; return { source: '/staged', frames: async () => ({ width: 1920, height: 1080, frames: [] }), cleanup: async () => {} }; };
  const worker = createGenerationWorker({ store, providers, now: () => 1000, renderVideo: render, renderCarousel: render, stageSource });
  return { slot, eventUsage, state, worker };
}

for (const feature of ['short_videos', 'carousels'] as const) {
  for (const scenario of ['valid', 'invalid'] as const) {
    test(`a retried ${feature} render ${scenario === 'valid' ? 'reuses' : 'discards'} the saved plan and bills its usage once`, async () => {
      const { slot, eventUsage, state, worker } = planWorld(feature);
      if (scenario === 'invalid') slot.plan = { value: brokenPlans[feature] as never, usage: { ...unknownUsage(), inputTokens: 50 }, provider: 'anthropic', model: 'old', rates: null, promptVersion: 'old' };
      const revalidated = feature === 'carousels' ? validateCarousel(plans.carousels).content : validateShortVideo(plans.short_videos, planTranscript, 60).content;
      assert.notDeepEqual(revalidated, plans[feature]);
      assert.equal(await worker.runOnce(), true);
      assert.equal(state.saved, undefined);
      assert.equal(await worker.runOnce(), true);
      assert.equal(state.generated, 1);
      assert.deepEqual(state.rendered, [plans[feature], revalidated]);
      assert.deepEqual(state.saved, { value: revalidated, model: 'fresh' });
      assert.equal(eventUsage.get(1), 100);
      assert.equal(eventUsage.get(2), 0);
      // A reused attempt still counts as started, so a render that keeps crashing uses up the retry budget.
      assert.deepEqual(state.invokedAttempts, [2]);
      // Only the fresh plan's claim stages a source; the reused plan renders without staging.
      assert.equal(state.staged, feature === 'short_videos' ? 1 : 0);
    });
  }
}

test('a plan that cannot be saved leaves the attempt stale and skips the render', async () => {
  const { state, worker } = planWorld('short_videos', { savePlan: false });
  assert.equal(await worker.runOnce(), true);
  assert.equal(state.generated, 1);
  assert.deepEqual(state.rendered, []);
  assert.deepEqual(state.failures, ['stale_generation']);
  assert.equal(state.saved, undefined);
});

test('a short video claim stages its source once: stills for the edit, the same file for render, cleaned up after; a failed stage changes nothing', async (t) => {
  const warnings: any[] = [];
  t.mock.method(console, 'warn', (_prefix: string, json: string) => warnings.push(JSON.parse(json)));
  const claim = {
    project: { uid: 'alice', id: 'project', sourceExpiresAt: 5_000_000, source: { durationSeconds: 60 } },
    batch: { deadline: 5_000_000, selection: { x_posts: 0, linkedin_posts: 0, short_videos: 1 } },
    stage: 'generate', slot: { id: 'video-1', feature: 'short_videos' }, transcriptExpiresAt: 5_000_000,
  } as GenerationClaim;
  const store = { claim: async () => claim, transcript: async () => ({ text: 'Source', words: [] }), outputs: async () => [], renew: async () => true, saveOutput: async () => true, fail: async () => true } as unknown as GenerationStore;
  for (const [staged, throws] of [[true, false], [false, false], [true, true]]) {
    const events: string[] = [];
    const segments = [{ startSeconds: 0, endSeconds: 15 }];
    const providers = {
      generate: async (_transcript: unknown, _slot: unknown, _selection: unknown, _signal: unknown, _onRequest: unknown, options: { frames?: (segments: unknown) => Promise<unknown> }) => {
        await options.frames!(segments).then(() => events.push('frames'), () => events.push('no frames'));
        if (throws) throw new GenerationError(502, 'text_generation_failed', 'Edit failed.');
        return { value: { status: 'ok', segments }, usage: unknownUsage(), provider: 'anthropic', model: 'fixture', promptVersion: 'v1', rates: null };
      },
    } as unknown as GenerationProviders;
    const worker = createGenerationWorker({
      store, providers, now: () => 1000,
      stageSource: async () => {
        if (!staged) throw Error('storage down');
        return { source: '/staged/source.video', frames: async () => ({ width: 1920, height: 1080, frames: [] }), cleanup: async () => { events.push('cleanup'); } };
      },
      renderVideo: async (_plan, _claim, _transcript, _signal, options) => {
        events.push(`render ${options.localSource ?? 'downloads'}`);
        return [{ id: 'clip', storagePath: 'clip.mp4', contentType: 'video/mp4', bytes: 10, width: 1080, height: 1920, durationSeconds: 15 }];
      },
    });
    assert.equal(await worker.runOnce(), true);
    assert.deepEqual(events, throws ? ['frames', 'cleanup'] : staged ? ['frames', 'render /staged/source.video', 'cleanup'] : ['no frames', 'render downloads'], 'a generate failure still cleans up the staged source');
  }
  assert.ok(warnings.some(event => event.event === 'generation.source_stage_skipped'));
  // A download still running when the claim ends is aborted quietly, not logged as a skipped stage.
  warnings.length = 0;
  const failing = { generate: async () => { throw new GenerationError(502, 'text_generation_failed', 'Edit failed.'); } } as unknown as GenerationProviders;
  const aborted = createGenerationWorker({ store, providers: failing, now: () => 1000, renderVideo: async () => [],
    stageSource: (_claim, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  assert.equal(await aborted.runOnce(), true);
  assert.ok(!warnings.some(event => event.event === 'generation.source_stage_skipped'));
});
