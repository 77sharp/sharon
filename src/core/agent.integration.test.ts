/**
 * Agent 真实 API 集成测试
 *
 * 这些测试需要本地 llama.cpp 服务器在 http://localhost:7333 运行。
 * 如果服务器不可用，测试会自动跳过。
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { Agent } from './agent.js';
import type { AgentEvent } from '../types/agent.js';

const API_URL = process.env.SHARON_API_URL || 'http://localhost:7333';
const TEST_TIMEOUT = 120_000;

async function isApiAvailable(): Promise<boolean> {
  try {
    const response = await fetch(`${API_URL}/api/status`);
    if (!response.ok) return false;
    const data = (await response.json()) as { running?: boolean; ready?: boolean };
    return data.running === true && data.ready === true;
  } catch {
    return false;
  }
}

async function createMinimalAgent(): Promise<Agent> {
  const agent = new Agent({
    apiUrl: API_URL,
    maxToolRounds: 2,
  });
  await agent.initialize();

  // 注销所有工具以缩短系统提示词，适配小上下文模型
  for (const tool of agent.getTools().getAll()) {
    agent.getTools().unregister(tool.name);
  }

  return agent;
}

describe('Agent Integration', () => {
  let apiAvailable = false;

  beforeAll(async () => {
    apiAvailable = await isApiAvailable();
  });

  it(
    'should send a simple greeting and return final_output',
    async () => {
      if (!apiAvailable) {
        console.log(`[Integration] API at ${API_URL} not available, skipping test`);
        return;
      }

      const agent = await createMinimalAgent();

      const response = await agent.sendMessage('Say hello in one sentence.');

      expect(typeof response).toBe('string');
      expect(response.length).toBeGreaterThan(0);
      // final_output 应经过 stance 转换（对象格式 stance 输出为 [tone: friendly]）
      expect(response).toContain('[tone: friendly]');
    },
    TEST_TIMEOUT
  );

  it(
    'should emit stream events for real streaming response',
    async () => {
      if (!apiAvailable) {
        console.log(`[Integration] API at ${API_URL} not available, skipping test`);
        return;
      }

      const agent = await createMinimalAgent();

      const events: AgentEvent[] = [];
      agent.onEvent((event) => events.push(event));

      const generator = agent.sendMessageStream('Count from 1 to 3.');
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of generator) {
        // 事件由 onEvent 收集
      }

      const deltas = events.filter((e) => e.type === 'stream_delta');
      expect(deltas.length).toBeGreaterThanOrEqual(0);

      const endEvent = events.find((e) => e.type === 'stream_end');
      expect(endEvent).toBeDefined();

      const data = endEvent!.data as { fullContent: string; hasToolCalls: boolean; finishReason: string };
      expect(typeof data.fullContent).toBe('string');
      expect(data.fullContent.length).toBeGreaterThan(0);
      expect(data.hasToolCalls).toBe(false);
      expect(data.finishReason).toBe('stop');

      const doneEvent = events.find((e) => e.type === 'done');
      expect(doneEvent).toBeDefined();
    },
    TEST_TIMEOUT
  );

  it(
    'should track running state during real API call',
    async () => {
      if (!apiAvailable) {
        console.log(`[Integration] API at ${API_URL} not available, skipping test`);
        return;
      }

      const agent = await createMinimalAgent();

      expect(agent.isAgentRunning()).toBe(false);
      const promise = agent.sendMessage('Hi');
      expect(agent.isAgentRunning()).toBe(true);
      await promise;
      expect(agent.isAgentRunning()).toBe(false);
    },
    TEST_TIMEOUT
  );
});
