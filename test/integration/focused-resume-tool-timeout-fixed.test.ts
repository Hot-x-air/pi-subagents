import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { events, makeAgent, makeAgentConfigs, makeMinimalCtx } from '../support/helpers.ts';
import { createSubagentExecutor, installSingleExecutionHooks, makeExecutor, mockPi, runSync, tempDir } from '../support/single-execution-fixture.ts';
import { setupAbortResumeParams } from '../../src/workflows/scripted-workflow.ts';
import { prepareWorkflowLaunchParams } from '../../src/runs/foreground/subagent-executor.ts';

const toolTimeoutMs = 500;
const role = process.env.FOCUSED_ROLE || 'lane';
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };

it('the exact 90000ms value survives automatic resume into the revival request', () => {
  for (const key of ['lane', 'judge']) {
    const initial = { agent: 'echo', task: key, timeoutMs: 1_200_000, toolTimeoutMs: 90_000 };
    assert.equal(prepareWorkflowLaunchParams({}, initial, 'workflow-1', key).toolTimeoutMs, 90_000);
    const recovery = setupAbortResumeParams(initial, {
      ok: false, runId: 'first-child', error: 'This operation was aborted',
      results: [{ error: 'This operation was aborted', usage: zero, messages: [] }],
    } as never, new AbortController().signal);
    assert.equal(recovery?.toolTimeoutMs, 90_000);
    const revival = prepareWorkflowLaunchParams({}, recovery!, 'workflow-1', key);
    assert.equal(revival.action, 'resume');
    assert.equal(revival.timeoutMs, 1_200_000);
    assert.equal(revival.toolTimeoutMs, 90_000);
    console.log(`${key}: 90000ms at setupAbortResumeParams; 90000ms at revival request; child deadline retained at 1200000ms`);
  }
});

describe('focused check of resumed host watchdog (fixed)', () => {
  installSingleExecutionHooks();
  it('positive control: the same fake Bash tool times out on a direct launch', { timeout: 12_000 }, async () => {
    mockPi.onCall({ steps: [{ jsonl: [events.toolStart('bash')] }, { delay: toolTimeoutMs + 6000 }] });
    const result = await runSync(tempDir, makeAgentConfigs(['echo']), 'echo', 'Direct fixture', { toolTimeoutMs });
    assert.equal(result.error, `Tool 'bash' exceeded its timeout of ${toolTimeoutMs}ms.`);
    console.log(`direct launch: ${result.error}`);
  });
  it(`keeps the ${toolTimeoutMs}ms tool deadline after ${role} setup-abort resume`, { timeout: toolTimeoutMs + 20_000 }, async () => {
    assert.ok(createSubagentExecutor, 'candidate executor must load; this check may not skip');
    mockPi.onCall({ jsonl: [
      events.toolStart('read', { path: 'fixture.txt' }),
      events.toolEnd('read'),
      events.toolResult('read', 'fixture contents'),
      { type: 'message_end', message: { role: 'assistant', content: [], model: 'mock', stopReason: 'error',
        errorMessage: 'This operation was aborted', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },
    ], exitCode: 1 });
    mockPi.onCall({ steps: [{ jsonl: [events.toolStart('bash', { command: 'fixture only; no command is executed' })] }, { delay: toolTimeoutMs + 6000 }] });
    const begin = performance.now();
    const result = await makeExecutor([makeAgent('echo')]).execute(`focused-resume-${role}`,
      { async: false, workflowScript: `return runs.run(${JSON.stringify(role)}, { agent: 'echo', task: 'Fixture for ${role}', acceptance: false, timeoutMs: 1200000, toolTimeoutMs: ${toolTimeoutMs} });` },
      new AbortController().signal, undefined, makeMinimalCtx(tempDir));
    const elapsed = Math.round(performance.now() - begin);
    const child = result.details.workflow?.value as { ok?: boolean; error?: string; continuation?: { runIds?: string[] } };
    const workflow = result.details.workflow as { trace?: { phase?: string; error?: string }[] } | undefined;
    const trace = workflow?.trace ?? [];
    const errors = [child?.error, ...trace.map(x => x.error), ...result.details.results.map(x => x.error), result.content[0]?.text].filter(Boolean).join('\n');
    assert.equal(mockPi.callCount(), 2);
    assert.ok(child?.continuation?.runIds?.length === 2 || trace.some(x => x.phase === 'auto-resume'), JSON.stringify({ child, trace, errors }));
    const message = `Tool 'bash' exceeded its timeout of ${toolTimeoutMs}ms`;
    assert.ok(errors.includes(message), `expected resumed child to hit the tool deadline, got: ${errors}`);
    assert.ok(elapsed < toolTimeoutMs + 5000, `resumed child should be cut at ~${toolTimeoutMs}ms, elapsed ${elapsed}ms`);
    console.log(`${role}: resumed once, Bash timed out at ${toolTimeoutMs}ms; end-to-end ${elapsed}ms, tool deadline receipt present`);
  });
});
