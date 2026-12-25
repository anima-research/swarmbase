import assert from 'node:assert/strict';
import module from 'node:module';
import { test } from 'node:test';

// Allow running TypeScript tests directly under Node 26 without a prior tsc build
// (src/runner/runner.ts imports './wrap.js' per NodeNext).
if (typeof (module as any).registerHooks === 'function') {
  (module as any).registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
      if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.endsWith('.ts')) {
        try { return nextResolve(specifier, context); }
        catch { return nextResolve(specifier.slice(0, -3) + '.ts', context); }
      }
      return nextResolve(specifier, context);
    },
  });
}

const { createRunner } = await import('../src/runner/runner.ts');

async function runWorkflow(
  script: string,
  args: unknown,
  onAgent?: (m: { callId: number; prompt: string; optsJson: string }, ctrl: ReturnType<typeof createRunner>) => void,
) {
  const msgs: Record<string, any>[] = [];
  let resolveDone!: (end: Record<string, any>) => void;
  const done = new Promise<Record<string, any>>((r) => { resolveDone = r; });

  const ctrl = createRunner((raw: unknown) => {
    const m = raw as Record<string, any>;
    msgs.push(m);
    if (m.type === 'agent' && onAgent) {
      queueMicrotask(() => onAgent(m as any, ctrl));
    }
    if (m.type === 'done' || m.type === 'fail' || m.type === 'cancelled') {
      resolveDone(m);
    }
  });

  ctrl.handleMessage({ type: 'start', script, args, budgetUsd: 10 });
  const end = await done;
  return { msgs, end, ctrl };
}

test('runner blocks performance.now, crypto.getRandomValues, crypto.randomUUID, Math.random, and unseeded Date', async () => {
  const blocked: [string, string][] = [
    ['performance.now()', 'return performance.now();'],
    ['crypto.getRandomValues()', 'return crypto.getRandomValues(new Uint8Array(4));'],
    ['crypto.randomUUID()', 'return crypto.randomUUID();'],
    ['Math.random()', 'return Math.random();'],
    ['Date.now()', 'return Date.now();'],
    ['new Date()', 'return new Date().toISOString();'],
    ['Date()', 'return Date();'],
  ];

  for (const [label, script] of blocked) {
    const { end, ctrl } = await runWorkflow(script, null);
    assert.equal(end.type, 'fail', `${label} must fail`);
    assert.match(end.message, /unavailable in SwarmBase scripts/, `${label} error message: ${end.message}`);
    assert.equal(ctrl.pendingSize(), 0);
  }

  // performance and crypto are non-writable / non-configurable
  const { end: overwriteEnd } = await runWorkflow(
    'performance = { now: () => 1 }; return performance.now();',
    null,
  );
  assert.equal(overwriteEnd.type, 'fail');

  // Seeded deterministic Date construction still works
  const { end: okEnd } = await runWorkflow(
    'return { iso: new Date(args.t).toISOString(), utc: Date.UTC(2026, 0, 1) };',
    { t: 1_700_000_000_000 },
  );
  assert.equal(okEnd.type, 'done');
  assert.deepEqual(JSON.parse(okEnd.json), {
    iso: '2023-11-14T22:13:20.000Z',
    utc: Date.UTC(2026, 0, 1),
  });
});

test('runner deterministic replay: identical workflow and recorded agent trace produce identical outputs', async () => {
  const script = `
    phase('fanout');
    const first = await parallel(args.items.map((x) => () => agent('map:' + x, { label: x })));
    phase('reduce');
    const summary = await agent('reduce:' + first.join(','), { label: 'summary' });
    log('finished', summary);
    return { first, summary, at: new Date(args.ts).toISOString() };
  `;
  const args = { items: ['alpha', 'beta', 'gamma'], ts: 1_750_000_000_000 };
  const recorded: Record<string, unknown> = {
    'map:alpha': 'A1',
    'map:beta': 'B2',
    'map:gamma': 'C3',
    'reduce:A1,B2,C3': { ok: true, score: 42 },
  };

  const replayOnce = () => runWorkflow(script, args, (m, ctrl) => {
    ctrl.handleMessage({ type: 'agentResult', callId: m.callId, json: JSON.stringify(recorded[m.prompt]) });
  });

  const r1 = await replayOnce();
  const r2 = await replayOnce();

  assert.equal(r1.end.type, 'done');
  assert.equal(r2.end.type, 'done');
  assert.equal(r1.end.json, r2.end.json);
  assert.deepEqual(r1.msgs, r2.msgs);
  assert.equal(r1.ctrl.pendingSize(), 0);
  assert.equal(r2.ctrl.pendingSize(), 0);
});

test('runner cancel/abort clears all unresolved pending entries and prevents post-cancel leaks', async () => {
  const msgs: Record<string, any>[] = [];
  const ctrl = createRunner((m) => msgs.push(m as Record<string, any>));

  const script = `
    const caught = [];
    const p1 = agent('slow-1').catch((e) => { caught.push(e.message); return 'c1'; });
    const p2 = agent('slow-2').catch((e) => { caught.push(e.message); return 'c2'; });
    await Promise.all([p1, p2]);
    // Attempt a post-cancel agent call; it must fail immediately and not populate pending
    try { await agent('after-cancel'); } catch (e) { caught.push(e.message); }
    log('caught:' + caught.join('|'));
    return caught;
  `;

  ctrl.handleMessage({ type: 'start', script, args: null, budgetUsd: 5 });
  // Wait a microtask tick for both agent() calls to register
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.pendingSize(), 2, 'two agent calls should be pending before cancel');

  ctrl.handleMessage({ type: 'cancel', reason: 'operator cancelled' });
  assert.equal(ctrl.pendingSize(), 0, 'cancel must drain pending map immediately');
  assert.equal(ctrl.isFinished(), true);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.pendingSize(), 0, 'post-cancel agent() must not leak into pending map');

  const cancelledMsg = msgs.find((m) => m.type === 'cancelled');
  assert.ok(cancelledMsg);
  assert.equal(cancelledMsg.cleared, 2);
  const logMsg = msgs.find((m) => m.type === 'log' && String(m.message).startsWith('caught:'));
  assert.ok(logMsg, 'script catch handlers should observe cancellation rejection');
  assert.match(logMsg.message, /operator cancelled/);
  assert.match(logMsg.message, /run already finished/);
});

test('runner cleans up orphaned pending promises on early done (Promise.race) and on fail', async () => {
  // 1. Early done via Promise.race while a second agent stays unresolved
  const raceScript = `
    const fast = agent('fast');
    const slow = agent('slow');
    slow.catch(() => {}); // avoid unhandled rejection in script
    return await Promise.race([fast, slow]);
  `;
  const raceRes = await runWorkflow(raceScript, null, (m, ctrl) => {
    if (m.prompt === 'fast') {
      ctrl.handleMessage({ type: 'agentResult', callId: m.callId, json: JSON.stringify('winner') });
    }
  });
  assert.equal(raceRes.end.type, 'done');
  assert.equal(JSON.parse(raceRes.end.json), 'winner');
  assert.equal(raceRes.ctrl.pendingSize(), 0, 'done must clear orphaned pending entries');

  // 2. Fail while another agent call is still pending
  const failScript = `
    const slow = agent('never-answers');
    slow.catch(() => {});
    throw new Error('boom');
  `;
  const failRes = await runWorkflow(failScript, null);
  assert.equal(failRes.end.type, 'fail');
  assert.equal(failRes.end.message, 'boom');
  assert.equal(failRes.ctrl.pendingSize(), 0, 'fail must clear orphaned pending entries');
});
