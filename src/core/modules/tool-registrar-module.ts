/**
 * 工具注册认证模块（理念 4：有限工具集 + 强验证 + 自创工具认证）
 *
 * - requestRegister：对自创工具做强验证（schema 完整性 + dry-run + 能力边界声明 + 来源签名），
 *   通过后写入 tool_registered 实体并注册到 ToolManager；拒绝则写 tool_registration_rejected。
 * - describeCapabilities：向规划器声明可用能力（真实工具 + 内禀能力如 generate_final_output），
 *   取代 AnchorPlannerModule 中的合成工具 hack。
 *
 * @module core/modules/tool-registrar-module
 */

import { randomUUID } from 'node:crypto';
import type { IModule, ModuleContext } from '../module-registry.js';
import type { ToolModule } from '../module-registry.js';
import type { AgentTool, ToolResult, ValidationResult } from '../../types/agent.js';
import type { DataEntity } from '../anchor/types.js';
import type { EntityModule } from './entity-module.js';

/** 工具能力声明 */
export interface ToolCapability {
  name: string;
  description: string;
  /** 能力来源：真实工具 / 内禀能力（如 LLM 直接生成） */
  kind: 'tool' | 'intrinsic';
}

/** 工具注册请求 */
export interface ToolRegistrationRequest {
  name: string;
  description: string;
  parameters: Record<string, AgentTool['parameters'][string]>;
  execute: (args: Record<string, unknown>, context?: AgentTool['execute'] extends (a: infer A, c?: infer C) => unknown ? C : never) => Promise<ToolResult>;
  inputSchema?: AgentTool['inputSchema'];
  validateInput?: (args: Record<string, unknown>) => Promise<ValidationResult | null>;
  /** 来源：系统 / 用户 / LLM 自创 */
  source: 'system' | 'user' | 'llm';
  /** 来源签名（标识来源可信度） */
  signature?: string;
  /** 能力边界声明：该工具产出/消费的实体类型 */
  produces?: string[];
  consumes?: string[];
}

/** 注册结果 */
export interface ToolRegistrationResult {
  accepted: boolean;
  toolName?: string;
  reason?: string;
}

/** 内禀能力：LLM 可直接生成的能力（非真实工具，仅供规划器匹配） */
const INTRINSIC_CAPABILITIES: ToolCapability[] = [
  {
    name: 'generate_final_output',
    description: 'Generate final_output from user_input',
    kind: 'intrinsic',
  },
];

export class ToolRegistrarModule implements IModule {
  readonly name = 'tool-registrar';

  private ctx: ModuleContext | null = null;

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
  }

  /**
   * 强验证注册（理念 4）
   * 1. schema 完整性：name/description/execute/parameters 齐全
   * 2. 来源签名：source 与 signature 必须提供
   * 3. 能力边界声明：produces/consumes 至少声明产出
   * 4. 沙箱 dry-run：用空参数试调 execute，不得同步抛错
   * 通过 → tool_registered 实体 + 注册到 ToolManager；拒绝 → tool_registration_rejected 实体
   */
  async requestRegister(req: ToolRegistrationRequest): Promise<ToolRegistrationResult> {
    const validation = this.validate(req);
    if (!validation.valid) {
      await this.emitRejected(req, validation.reason || 'validation failed');
      return { accepted: false, reason: validation.reason };
    }

    // 沙箱 dry-run：空参数试调，捕获同步异常
    try {
      await Promise.race([
        req.execute({}, undefined as never),
        new Promise<ToolResult>((_, reject) =>
          setTimeout(() => reject(new Error('dry-run timeout')), 2000),
        ),
      ]);
    } catch (e) {
      const reason = `dry-run failed: ${e instanceof Error ? e.message : String(e)}`;
      await this.emitRejected(req, reason);
      return { accepted: false, reason };
    }

    // 注册到 ToolManager
    const tool: AgentTool = {
      name: req.name,
      description: req.description,
      parameters: req.parameters,
      execute: req.execute as AgentTool['execute'],
      inputSchema: req.inputSchema,
      validateInput: req.validateInput,
    };

    const toolModule = this.ctx?.getModule<ToolModule>('tools');
    if (!toolModule) {
      await this.emitRejected(req, 'ToolModule not available');
      return { accepted: false, reason: 'ToolModule not available' };
    }

    try {
      toolModule.getManager().register(tool);
    } catch (e) {
      const reason = `register failed: ${e instanceof Error ? e.message : String(e)}`;
      await this.emitRejected(req, reason);
      return { accepted: false, reason };
    }

    await this.emitRegistered(req);
    return { accepted: true, toolName: req.name };
  }

  /**
   * 声明可用能力（真实工具 + 内禀能力），供 AnchorPlannerModule 匹配
   */
  describeCapabilities(): ToolCapability[] {
    const toolModule = this.ctx?.getModule<ToolModule>('tools');
    const tools = toolModule ? toolModule.getManager().getAll() : [];
    const toolCaps: ToolCapability[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      kind: 'tool',
    }));
    return [...toolCaps, ...INTRINSIC_CAPABILITIES];
  }

  // === 强验证 ===

  private validate(req: ToolRegistrationRequest): { valid: boolean; reason?: string } {
    if (!req.name || typeof req.name !== 'string') {
      return { valid: false, reason: 'name must be a non-empty string' };
    }
    if (!req.description || typeof req.description !== 'string') {
      return { valid: false, reason: 'description must be a non-empty string' };
    }
    if (typeof req.execute !== 'function') {
      return { valid: false, reason: 'execute must be a function' };
    }
    if (!req.parameters || typeof req.parameters !== 'object') {
      return { valid: false, reason: 'parameters must be an object' };
    }
    if (!req.source || !['system', 'user', 'llm'].includes(req.source)) {
      return { valid: false, reason: 'source must be one of system/user/llm' };
    }
    if (!req.signature) {
      return { valid: false, reason: 'signature is required for traceability' };
    }
    if (!req.produces || req.produces.length === 0) {
      return { valid: false, reason: 'produces must declare at least one output entity type' };
    }
    return { valid: true };
  }

  // === 注册实体流（理念 4：tool_registration_request → registered/rejected） ===

  private async emitRequestEntity(req: ToolRegistrationRequest): Promise<DataEntity> {
    const entity: DataEntity = {
      id: `tool_registration_request_${randomUUID().slice(0, 8)}`,
      type: 'tool_registration_request',
      content: {
        name: req.name,
        description: req.description,
        source: req.source,
        signature: req.signature,
        produces: req.produces,
        consumes: req.consumes,
      },
      provenance: { anchorId: 'tool-registrar', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: `Tool registration request: ${req.name}`,
    };
    await this.addEntity(entity);
    return entity;
  }

  private async emitRegistered(req: ToolRegistrationRequest): Promise<void> {
    const requestEntity = await this.emitRequestEntity(req);
    const entity: DataEntity = {
      id: `tool_registered_${randomUUID().slice(0, 8)}`,
      type: 'tool_registered',
      content: { name: req.name, source: req.source, signature: req.signature },
      provenance: { anchorId: 'tool-registrar', llm: false },
      verified: true,
      dependencies: [requestEntity.id],
      createdAt: Date.now(),
      summary: `Tool registered: ${req.name}`,
    };
    await this.addEntity(entity);
  }

  private async emitRejected(req: ToolRegistrationRequest, reason: string): Promise<void> {
    const requestEntity = await this.emitRequestEntity(req);
    const entity: DataEntity = {
      id: `tool_registration_rejected_${randomUUID().slice(0, 8)}`,
      type: 'tool_registration_rejected',
      content: { name: req.name, reason, source: req.source },
      provenance: { anchorId: 'tool-registrar', llm: false },
      verified: false,
      dependencies: [requestEntity.id],
      createdAt: Date.now(),
      summary: `Tool registration rejected: ${req.name} (${reason})`,
    };
    await this.addEntity(entity);
  }

  private async addEntity(entity: DataEntity): Promise<void> {
    const entityModule = this.ctx?.getModule<EntityModule>('entity');
    entityModule?.add(entity);
    await entityModule?.flush().catch(() => {});
  }
}

export default ToolRegistrarModule;
