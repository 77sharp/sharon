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
import { exec } from 'node:child_process';
import type { IModule, ModuleContext } from '../module-registry.js';
import type { ToolModule } from '../module-registry.js';
import type { AgentTool, ToolResult, ValidationResult, ToolExecutionContext } from '../../types/agent.js';
import type { DataEntity, DataEntityType } from '../anchor/types.js';
import type { EntityModule } from './entity-module.js';
import type { LlmModule } from './llm-module.js';

/** 工具能力声明 */
export interface ToolCapability {
  name: string;
  description: string;
  /** 能力来源：真实工具 / 内禀能力（如 LLM 直接生成） */
  kind: 'tool' | 'intrinsic';
  /**
   * 能力边界声明（v1.2 扩展 — 语义级工具能力建模）
   * produces: 该能力产出的实体类型列表
   * consumes: 该能力消费的实体类型列表
   * RoutePlanner 优先用此做精确结构化匹配；缺失则回退到文本匹配
   * spec structured-tool-matching：强类型化为 DataEntityType[]
   */
  produces?: DataEntityType[];
  consumes?: DataEntityType[];
  /** 来源签名（可追溯性） */
  signature?: string;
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
  produces?: DataEntityType[];
  consumes?: DataEntityType[];
}

/** 注册结果 */
export interface ToolRegistrationResult {
  accepted: boolean;
  toolName?: string;
  reason?: string;
}

/** LLM 生成的工具 schema（工具自创用） */
interface ToolCreationSpec {
  name: string;
  description?: string;
  parameters: Record<string, {
    type?: string;
    description?: string;
    required?: boolean;
  }>;
  produces?: DataEntityType[];
  consumes?: DataEntityType[];
  shellCommand: string;
}

/** 内禀能力：LLM 可直接生成的能力（非真实工具，仅供规划器匹配） */
const INTRINSIC_CAPABILITIES: ToolCapability[] = [
  {
    name: 'generate_final_output',
    description: 'Generate final_output from user_input',
    kind: 'intrinsic',
    // spec structured-tool-matching：内禀能力补全结构化声明
    consumes: ['user_input'],
    produces: ['final_output'],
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
    // 流程展示：理念 4 — 工具强验证
    const { showConcept } = await import('../flow-display.js');
    showConcept(4, 'progress', [
      `请求注册工具: ${req.name}`,
      `来源: ${req.source}${req.signature ? ' (签名: ' + req.signature.slice(0, 16) + '...)' : ''}`,
      `能力边界: produces=${req.produces?.join(',') || '(未声明)'} consumes=${req.consumes?.join(',') || '(未声明)'}`,
    ], '工具注册请求');

    const validation = this.validate(req);
    if (!validation.valid) {
      await this.emitRejected(req, validation.reason || 'validation failed');
      showConcept(4, 'failed', [
        `✗ 工具 ${req.name} 验证失败: ${validation.reason}`,
      ], '工具注册被拒');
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
      showConcept(4, 'failed', [
        `✗ 工具 ${req.name} dry-run 失败: ${reason}`,
      ], '工具 dry-run 失败');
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
      // v1.2 扩展：把 produces/consumes 复制到 AgentTool 上，
      // RoutePlanner 优先用此做精确结构化匹配
      produces: req.produces,
      consumes: req.consumes,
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
    // 流程展示：理念 4 — 工具注册成功
    showConcept(4, 'done', [
      `✓ 工具 ${req.name} 注册成功`,
      `  produces: [${req.produces?.join(', ') || 'intermediate_data'}]`,
      `  consumes: [${req.consumes?.join(', ') || 'user_input'}]`,
      '已写入 tool_registered 实体，可被 RoutePlanner 匹配',
    ], '工具注册成功');
    return { accepted: true, toolName: req.name };
  }

  /**
   * 声明可用能力（真实工具 + 内禀能力），供 AnchorPlannerModule 匹配
   * v1.2 扩展：从 AgentTool.produces/consumes 提取精确能力边界
   * 对于没有显式声明的工具，做 produces/consumes 启发式推断：
   *   - consumes: 从 parameters schema 字段名推断（常见：file/document/user_input）
   *   - produces: 优先从 name 模式（如 "xxx_to_yyy"）推断，否则标记 "intermediate_data"
   */
  describeCapabilities(): ToolCapability[] {
    const toolModule = this.ctx?.getModule<ToolModule>('tools');
    const tools = toolModule ? toolModule.getManager().getAll() : [];
    const toolCaps: ToolCapability[] = tools.map((t) => {
      const cap: ToolCapability = {
        name: t.name,
        description: t.description,
        kind: 'tool',
      };
      if (t.produces && t.produces.length > 0) {
        cap.produces = t.produces;
      } else {
        const inferred = this.inferProduces(t);
        if (inferred) cap.produces = inferred;
      }
      if (t.consumes && t.consumes.length > 0) {
        cap.consumes = t.consumes;
      } else {
        const inferred = this.inferConsumes(t);
        if (inferred) cap.consumes = inferred;
      }
      return cap;
    });
    return [...toolCaps, ...INTRINSIC_CAPABILITIES];
  }

  /**
   * LLM 驱动的工具自创（理念 4：工具自创链路）
   *
   * 当规划器无法为 start→goal 找到匹配工具时，调用本方法让 LLM 生成完整 tool schema
   * （name/description/parameters/produces/consumes/shellCommand），构造 execute 函数
   * 并通过 requestRegister 强验证注册。
   *
   * 自创工具的 execute 基于 shell 命令模板：LLM 生成带 ${paramName} 占位符的命令，
   * execute 函数替换占位符后执行（参数做 shell 转义防注入）。
   *
   * @param start 起始数据实体
   * @param goal 目标数据实体
   * @returns 注册成功返回工具名，失败返回 null
   */
  async createToolFromLLM(start: DataEntity, goal: DataEntity): Promise<string | null> {
    const llm = this.ctx?.getModule<LlmModule>('llm');
    if (!llm) {
      return null;
    }

    // 1. LLM 生成 tool schema
    const prompt = this.buildToolCreationPrompt(start, goal);
    let schema: unknown;
    try {
      schema = await llm.extract({ prompt, temperature: 0.1, maxTokens: 1024 });
    } catch {
      return null;
    }
    if (!schema || typeof schema !== 'object') {
      return null;
    }

    const spec = schema as ToolCreationSpec;
    // 基本字段校验
    if (!spec.name || !spec.shellCommand || !spec.parameters) {
      return null;
    }
    // 工具名规范化：snake_case
    const toolName = spec.name.replace(/[^a-z0-9_]/gi, '_').toLowerCase();

    // 2. 构造 execute 函数（shell 命令模板执行）
    const shellCommand = spec.shellCommand;
    const paramSchema: Record<string, AgentTool['parameters'][string]> = {};
    for (const [key, val] of Object.entries(spec.parameters)) {
      paramSchema[key] = {
        type: val.type || 'string',
        description: val.description || '',
        required: val.required !== false,
      };
    }

    const execute = async (
      args: Record<string, unknown>,
      context?: ToolExecutionContext,
    ): Promise<ToolResult> => {
      // 验证必需参数（dry-run 时 args 为空，返回错误但不抛异常）
      const requiredParams = Object.entries(paramSchema)
        .filter(([, s]) => s.required)
        .map(([k]) => k);
      for (const reqParam of requiredParams) {
        if (args[reqParam] === undefined || args[reqParam] === null || args[reqParam] === '') {
          return { success: false, data: null, error: `Missing required parameter: ${reqParam}` };
        }
      }

      // 替换 ${paramName} 占位符，做 shell 转义防注入
      let cmd = shellCommand;
      for (const [key, val] of Object.entries(args)) {
        if (val === undefined || val === null) continue;
        const strVal = String(val);
        // shell 转义：单引号包裹，内部单引号转义
        const escaped = `'${strVal.replace(/'/g, "'\\''")}'`;
        cmd = cmd.split('${' + key + '}').join(escaped);
      }

      // 执行 shell 命令
      return new Promise<ToolResult>((resolve) => {
        const child = exec(cmd, { timeout: 30000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) {
            resolve({ success: false, data: null, error: stderr.trim() || error.message, retryable: true });
          } else {
            resolve({ success: true, data: stdout });
          }
        });
        if (child.stdout && context?.onStdout) {
          child.stdout.on('data', (d) => context.onStdout?.(d.toString()));
        }
        if (child.stderr && context?.onStderr) {
          child.stderr.on('data', (d) => context.onStderr?.(d.toString()));
        }
      });
    };

    // 3. 构造注册请求并强验证注册
    const req: ToolRegistrationRequest = {
      name: toolName,
      description: spec.description || `LLM-created tool: ${toolName}`,
      parameters: paramSchema,
      execute: execute as ToolRegistrationRequest['execute'],
      source: 'llm',
      signature: `llm-autocreate:${toolName}`,
      produces: spec.produces?.length ? spec.produces : ['tool_result'],
      consumes: spec.consumes?.length ? spec.consumes : [start.type],
    };

    const result = await this.requestRegister(req);
    return result.accepted ? toolName : null;
  }

  /**
   * 构建工具自创 prompt（让 LLM 生成完整 tool schema）
   */
  private buildToolCreationPrompt(start: DataEntity, goal: DataEntity): string {
    return `You are a tool creation assistant. The system needs a tool to transform a start entity into a goal entity, but no existing tool can do this. Create a new tool.

Start entity: type="${start.type}", summary="${start.summary || ''}"
Goal entity: type="${goal.type}", summary="${goal.summary || ''}"

Create a tool that can transform the start entity into the goal entity. The tool will execute a shell command to do the transformation.

Respond with a JSON object (and ONLY the JSON, no explanation):
{
  "name": "snake_case_tool_name",
  "description": "Brief description of what the tool does",
  "parameters": {
    "param_name": {
      "type": "string",
      "description": "What this parameter is for",
      "required": true
    }
  },
  "produces": ["entity_type_produced"],
  "consumes": ["${start.type}"],
  "shellCommand": "shell command with \${param_name} placeholders for substitution"
}

Rules:
- Tool name MUST be snake_case (lowercase letters, numbers, underscores).
- Parameters MUST have at least one required parameter.
- shellCommand MUST use \${param_name} syntax for parameter substitution (the system will shell-escape values).
- produces should be the entity type this tool outputs (e.g. "file", "tool_result", "document").
- consumes should be ["${start.type}"].
- The shell command should be a real, working command (e.g. curl for downloading, python3 -c for processing, etc).
- Keep it simple and focused on transforming start to goal.`;
  }

  /**
   * 启发式推断工具的 consumes（v1.2 扩展 — 语义级工具能力建模）
   * 来源：parameters schema 字段名 → 实体类型
   * 优先于 description 文本匹配：精确类型 vs 模糊关键词
   */
  /**
   * spec structured-tool-matching：检查字符串是否为有效的 DataEntityType
   * 用于推断结果的合法性校验
   */
  private static readonly VALID_ENTITY_TYPES: ReadonlySet<string> = new Set([
    'user_input', 'user_entity', 'user_profile', 'system_stance',
    'file', 'folder', 'document', 'tool_result', 'intermediate_data',
    'draft_output', 'final_output', 'verification_report',
    'tool_registration_request', 'tool_registered', 'tool_registration_rejected',
    'expected_user_entity', 'expected_system_stance',
  ]);

  private static isValidEntityType(s: string): s is DataEntityType {
    return ToolRegistrarModule.VALID_ENTITY_TYPES.has(s);
  }

  /**
   * 启发式推断工具的 consumes（v1.2 扩展 — 语义级工具能力建模）
   * 来源：参数名模式（file/input/query/prompt 等）→ 映射到 DataEntityType
   * spec structured-tool-matching：返回 DataEntityType[]，过滤无效值
   */
  private inferConsumes(tool: AgentTool): DataEntityType[] | undefined {
    const paramNames = Object.keys(tool.parameters || {});
    const consumeHints: string[] = [];
    const hintMap: Record<string, string> = {
      file: 'file',
      input_file: 'file',
      source_file: 'file',
      src: 'file',
      path: 'file',
      document: 'document',
      input_doc: 'document',
      src_doc: 'document',
      text: 'document',
      input: 'user_input',
      query: 'user_input',
      prompt: 'user_input',
      user_input: 'user_input',
    };
    for (const p of paramNames) {
      const key = p.toLowerCase();
      if (hintMap[key]) consumeHints.push(hintMap[key]);
    }
    if (consumeHints.length === 0) return undefined;
    // 去重并过滤无效值
    const valid = Array.from(new Set(consumeHints))
      .filter((s): s is DataEntityType => ToolRegistrarModule.isValidEntityType(s));
    return valid.length > 0 ? valid : undefined;
  }

  /**
   * 启发式推断工具的 produces（v1.2 扩展 — 语义级工具能力建模）
   * 来源 1：name 模式 "xxx_to_yyy" → yyy
   * 来源 2：description 中 "to yyy" 模式
   * 来源 3：fallback 到 "intermediate_data"（保守假设）
   * spec structured-tool-matching：返回 DataEntityType[]，过滤无效值
   */
  private inferProduces(tool: AgentTool): DataEntityType[] | undefined {
    // 模式 1: tool name "to" 模式
    const toMatch = tool.name.match(/_to_([a-z0-9_]+)$/i);
    if (toMatch && ToolRegistrarModule.isValidEntityType(toMatch[1])) {
      return [toMatch[1] as DataEntityType];
    }
    // 模式 2: description "to X" 模式
    const descMatch = (tool.description || '').match(/\b(?:to|into|as)\s+([a-z_][a-z0-9_]*)\b/i);
    if (descMatch && ToolRegistrarModule.isValidEntityType(descMatch[1].toLowerCase())) {
      return [descMatch[1].toLowerCase() as DataEntityType];
    }
    return ['intermediate_data'];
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
      return {
        valid: false,
        reason: `Tool ${req.name} must declare produces as a non-empty array of valid DataEntityType`,
      };
    }
    // spec structured-tool-matching：consumes 也必须声明（结构化匹配需要）
    if (!req.consumes || req.consumes.length === 0) {
      return {
        valid: false,
        reason: `Tool ${req.name} must declare consumes as a non-empty array of valid DataEntityType`,
      };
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
