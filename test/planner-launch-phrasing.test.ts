import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';

test('explicit save requests route to app-scoped durable file verification', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('save C:\\Users\\Owner\\Documents\\notes.txt in notepad', {
    requesterName: 'save-verification-test',
    timestamp: Date.now(),
  });
  assert.equal(plan.operations[0]?.operation, 'desktop:save_and_verify');
  assert.equal(plan.operations[0]?.parameters.path, 'C:\\Users\\Owner\\Documents\\notes.txt');
  assert.equal(plan.operations[0]?.parameters.expectProcess, 'notepad');
});

test('explicit toggle requests route to approval-bound desired-state operation', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('set toggle "Enable notifications" on in notepad', {
    requesterName: 'toggle-control-test',
    timestamp: Date.now(),
  });
  assert.equal(plan.operations[0]?.operation, 'desktop:set_toggle');
  assert.equal(plan.operations[0]?.parameters.state, true);
  assert.equal(plan.operations[0]?.parameters.expectProcess, 'notepad');
});

test('planner normalizes polite and punctuated common app launch requests', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'launch-phrasing-test', timestamp: Date.now() };
  const cases = [
    ['Open Notepad.', 'notepad'],
    ['Hey Jarvis open Notepad', 'notepad'],
    ['Hey Jarvis, open Notepad.', 'notepad'],
    ['Hey Jarvis, open Calculator please.', 'calc'],
    ['Run Paint for me', 'mspaint'],
    ['Jarvis, open Notepad please', 'notepad'],
    ['OK Jarvis open calculator', 'calc'],
    ['okay jarvis: launch paint', 'mspaint'],
    ['Hey Jarvis could you please open Notepad?', 'notepad'],
    // Defense in depth when the browser recognizer clips the first syllable.
    ['pen Notepad', 'notepad'],
    ['pen up Notepad', 'notepad'],
  ] as const;

  for (const [request, appId] of cases) {
    const plan = await planner.generatePlan(request, context);
    assert.equal(plan.operations[0]?.operation, 'app:launch', request);
    assert.equal(plan.operations[0]?.parameters.appId, appId, request);
  }
});

test('planner maps named close requests to approval-gated, app-scoped window targets', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'close-phrasing-test', timestamp: Date.now() };
  const cases = [
    ['Close Notepad', 'Notepad'],
    ['Please close Google Chrome', 'Google Chrome'],
    ['Quit Visual Studio Code', 'Visual Studio Code'],
    ['Close the budget report window', 'budget report window'],
  ] as const;

  for (const [request, appId] of cases) {
    const plan = await planner.generatePlan(request, context);
    assert.equal(plan.operations[0]?.operation, 'app:close', request);
    assert.deepEqual(plan.operations[0]?.parameters, { appId }, request);
    assert.equal(planner.validatePlanSchema(plan).valid, true, request);
  }
});

test('planner binds close-it references only to a recently verified application', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = {
    requesterName: 'close-phrasing-test',
    timestamp: Date.now(),
    activeAppProcess: 'notepad',
    activeAppName: 'notepad',
    activeAppWindowPid: 4100,
  };
  const plan = await planner.generatePlan('Close it', context);
  assert.equal(plan.operations[0]?.operation, 'desktop:close_window');
  assert.deepEqual(plan.operations[0]?.parameters, { pid: 4100, processName: 'notepad' });

  const unbound = await planner.generatePlan('Close it', { requesterName: 'close-phrasing-test', timestamp: Date.now() });
  assert.equal(unbound.operations.length, 0);
  assert.match(unbound.uncertainty ?? '', /target/i);
});

test('planner does not guess when asked to close an unspecified or preferred app', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = {
    requesterName: 'close-phrasing-test',
    timestamp: Date.now(),
    activeAppProcess: 'notepad',
    activeAppName: 'notepad',
    activeAppWindowPid: 4100,
  };
  for (const request of ['Close the app', 'Close my preferred application']) {
    const plan = await planner.generatePlan(request, context);
    assert.equal(plan.operations.length, 0, request);
    assert.match(plan.uncertainty ?? '', /ambiguous/i, request);
  }
});

test('wake-prefix stripping does not turn non-launch speech into a launch', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'launch-phrasing-test', timestamp: Date.now() };
  for (const request of ['Jarvis, what is Notepad?', 'Jarvisopen Notepad', 'Tell Jarvis about Notepad']) {
    const plan = await planner.generatePlan(request, context);
    assert.notEqual(plan.operations[0]?.operation, 'app:launch', request);
  }
});

test('planner supports opening a discovered app and dictating text into it', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'app-command-test', timestamp: Date.now() };
  const cases = [
    ['Open Notepad and write ------', 'notepad', '------'],
    ['Open Visual Studio Code and type hello world', 'Visual Studio Code', 'hello world'],
    ['open note pad write number 999888777', 'notepad', '999888777'],
    ['Open New App, enter "dynamic text"', 'New App', 'dynamic text'],
  ] as const;
  for (const [request, appId, text] of cases) {
    const plan = await planner.generatePlan(request, context);
    assert.equal(plan.operations[0]?.operation, 'desktop:launch_and_type', request);
    assert.equal(plan.operations[0]?.parameters.appId, appId, request);
    assert.equal(plan.operations[0]?.parameters.text, text, request);
    assert.equal(planner.validatePlanSchema(plan).valid, true, request);
  }
});

test('planner opens Notepad and types text when the destination follows the text', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('write hi in notepad', {
    requesterName: 'app-command-test',
    timestamp: Date.now(),
  });
  assert.equal(plan.operations[0]?.operation, 'desktop:launch_and_type');
  assert.deepEqual(plan.operations[0]?.parameters, { appId: 'notepad', text: 'hi' });
  assert.equal(planner.validatePlanSchema(plan).valid, true);
});

test('planner creates a browser-scoped web search operation', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'browser-search-test', timestamp: Date.now() };
  const plan = await planner.generatePlan('Search for weather tomorrow on Chrome', context);
  assert.equal(plan.operations[0]?.operation, 'desktop:browser_search');
  assert.equal(plan.operations[0]?.parameters.appId, 'Google Chrome');
  assert.equal(plan.operations[0]?.parameters.query, 'weather tomorrow');
});

test('planner binds follow-up dictated text to a recently verified app session', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = {
    requesterName: 'app-session-test',
    timestamp: Date.now(),
    activeAppProcess: 'notepad',
    activeAppName: 'Notepad',
  };
  const plan = await planner.generatePlan('Write ------', context);
  assert.equal(plan.operations[0]?.operation, 'desktop:type_text');
  assert.equal(plan.operations[0]?.parameters.text, '------');
  assert.equal(plan.operations[0]?.parameters.expectProcess, 'notepad');
});


test('planner safely declines media playback until an app-scoped verified adapter exists', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'media-playback-test', timestamp: Date.now() };
  for (const request of ['Play Blinding Lights on Spotify', 'Hey Jarvis, play my playlist in VLC']) {
    const plan = await planner.generatePlan(request, context);
    assert.equal(plan.operations.length, 0, request);
    assert.match(plan.explanation, /app-specific|dedicated/i, request);
    assert.match(plan.uncertainty || '', /adapter/i, request);
  }
});
