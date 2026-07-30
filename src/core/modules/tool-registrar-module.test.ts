/**
 * ToolRegistrarModule 测试
 * 覆盖：强验证注册、拒绝路径、三种注册实体流、describeCapabilities 含内禀能力
 */

import { describe, it, expect, vi } from 'vitest';
import { ToolRegistrarModule } from './tool-registrar-module.js';
import { ModuleRegistry, ApiModule, ToolModule } from '../module-registry.js';
import { EntityModule } from './entity-module.js';
import type { ToolResult } from '../../types/agent.js';

async function makeSetup() {
  const registry = new ModuleRegistry({ workspaceDir: '.' });
  registry.register(new ApiModule());
  registry.register(new ToolModule());
  registry.register(new EntityModule());
  registry.register(new ToolRegistrarModule());
  await registry.initializeAll();
  // 注册一个测试工具便于 describeCapabilities 测试
  const tools = registry.get<ToolModule>('tools')!.getManager();
  tools.register({
    name: 'test_tool',
    description: 'A test tool',
    parameters: {},
    async execute(): Promise<ToolResult> {
      return { success: true, data: 'ok' };
    },
  });
  const registrar = registry.get<ToolRegistrarModule>('tool-registrar')!;
  return { registry, tools, registrar };
}

describe('ToolRegistrarModule', () => {
  it('describeCapabilities includes real tools and intrinsic generate_final_output', async () => {
    const { registrar } = await makeSetup();
    const caps = registrar.describeCapabilities();
    const names = caps.map((c) => c.name);
    expect(names).toContain('generate_final_output');
    expect(caps.find((c) => c.name === 'generate_final_output')?.kind).toBe('intrinsic');
    expect(caps.some((c) => c.kind === 'tool')).toBe(true);
  });

  it('accepts a valid self-created tool and emits tool_registered entity', async () => {
    const { registrar, tools, registry } = await makeSetup();
    const entity = registry.get<EntityModule>('entity')!;
    const before = entity.getAll().length;

    const result = await registrar.requestRegister({
      name: 'my_tool',
      description: 'Does something useful',
      parameters: { x: { type: 'string', description: 'val' } },
      execute: async (): Promise<ToolResult> => ({ success: true, data: 'ok' }),
      source: 'llm',
      signature: 'sig-abc',
      produces: ['intermediate_data'],
      consumes: ['user_input'],
    });

    expect(result.accepted).toBe(true);
    expect(tools.has('my_tool')).toBe(true);
    // 写入了 request + registered 两个实体
    const after = entity.getAll().length;
    expect(after - before).toBe(2);
    const types = entity.getAll().map((e) => e.type);
    expect(types).toContain('tool_registration_request');
    expect(types).toContain('tool_registered');
  });

  it('rejects tool missing signature/source/produces and emits tool_registration_rejected', async () => {
    const { registrar, tools, registry } = await makeSetup();
    const entity = registry.get<EntityModule>('entity')!;

    const result = await registrar.requestRegister({
      name: 'bad_tool',
      description: 'missing fields',
      parameters: {},
      execute: async (): Promise<ToolResult> => ({ success: true, data: 'ok' }),
      // 缺 source/signature/produces
    } as never);

    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/source|signature|produces/);
    expect(tools.has('bad_tool')).toBe(false);
    const types = entity.getAll().map((e) => e.type);
    expect(types).toContain('tool_registration_rejected');
  });

  it('rejects tool whose dry-run throws', async () => {
    const { registrar, tools, registry } = await makeSetup();
    const entity = registry.get<EntityModule>('entity')!;

    const result = await registrar.requestRegister({
      name: 'crashy_tool',
      description: 'throws on dry-run',
      parameters: {},
      execute: async (): Promise<ToolResult> => {
        throw new Error('boom');
      },
      source: 'system',
      signature: 'sig',
      produces: ['intermediate_data'],
      consumes: ['user_input'],
    });

    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('dry-run failed');
    expect(tools.has('crashy_tool')).toBe(false);
    const types = entity.getAll().map((e) => e.type);
    expect(types).toContain('tool_registration_rejected');
  });

  it('rejected tool is not executable via ToolModule', async () => {
    const { registrar, tools } = await makeSetup();
    await registrar.requestRegister({
      name: 'rejected_tool',
      description: 'no produces',
      parameters: {},
      execute: async (): Promise<ToolResult> => ({ success: true, data: 'ok' }),
      source: 'user',
      signature: 'sig',
      // 缺 produces
    } as never);
    expect(tools.has('rejected_tool')).toBe(false);
    const res = await tools.execute('rejected_tool', {});
    expect(res.success).toBe(false);
  });

  // === v1.2 扩展 — 语义级工具能力建模：描述能力推断 ===

  it('describeCapabilities infers produces from tool name "to" pattern', async () => {
    const { tools, registrar } = await makeSetup();
    tools.register({
      name: 'docx_to_document',
      description: 'Convert a docx file to document',
      parameters: { path: { type: 'string' } },
      async execute(): Promise<ToolResult> { return { success: true, data: null }; },
    });
    const caps = registrar.describeCapabilities();
    const cap = caps.find((c) => c.name === 'docx_to_document');
    // spec structured-tool-matching：推断 produces 必须是有效 DataEntityType
    expect(cap?.produces).toEqual(['document']);
  });

  it('describeCapabilities infers consumes from parameter names', async () => {
    const { tools, registrar } = await makeSetup();
    tools.register({
      name: 'pdf_summarizer',
      description: 'Summarize a PDF',
      parameters: { file: { type: 'string' }, query: { type: 'string' } },
      async execute(): Promise<ToolResult> { return { success: true, data: null }; },
    });
    const caps = registrar.describeCapabilities();
    const cap = caps.find((c) => c.name === 'pdf_summarizer');
    expect(cap?.consumes).toContain('file');
    expect(cap?.consumes).toContain('user_input'); // query → user_input
  });

  it('describeCapabilities prefers explicit produces/consumes over inference', async () => {
    const { tools, registrar } = await makeSetup();
    tools.register({
      name: 'explicit_tool',
      description: 'Has explicit produces',
      parameters: {},
      async execute(): Promise<ToolResult> { return { success: true, data: null }; },
      produces: ['final_output'],
      consumes: ['user_input'],
    });
    const caps = registrar.describeCapabilities();
    const cap = caps.find((c) => c.name === 'explicit_tool');
    expect(cap?.produces).toEqual(['final_output']);
    expect(cap?.consumes).toEqual(['user_input']);
  });
});
