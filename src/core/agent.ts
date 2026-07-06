/**
 * Agent 薄门面（facade）
 *
 * 重构后：顶层编排者为 WorkflowEngine（src/core/workflow-engine.ts）。
 * 本类仅为兼容 TUI 等旧消费者而保留，所有方法委托给 WorkflowEngine。
 * 新代码应直接使用 WorkflowEngine。
 *
 * @module core/agent
 */

import type { AgentConfig, AgentEvent, AgentEventHandler } from '../types/index.js';
import type { CompactionResult, CompactionConfig, TokenEstimate } from '../types/compaction.js';
import type { Message } from '../types/api.js';
import { WorkflowEngine } from './workflow-engine.js';
import {
  ApiModule,
  ToolModule,
  SessionModule,
  MemoryModule,
  PlanningModule,
  CompactionModule,
  SkillModule,
} from './module-registry.js';
import type { ToolManager } from './tool-manager.js';
import type { MemoryManager } from './memory-manager.js';
import type { TaskManager } from './planning-tools.js';
import type { SkillManager } from './skill-manager.js';
import type { CompactionManager } from './compaction.js';
import type { SessionManager } from './session-manager.js';

/**
 * Agent 门面
 * 委托 WorkflowEngine 实现，保留旧公共 API
 */
export class Agent {
  private engine: WorkflowEngine;

  /** 方式一：传入 WorkflowEngine（推荐，cli 使用） */
  constructor(engine: WorkflowEngine);
  /** 方式二：传入配置（自动创建 WorkflowEngine，兼容旧用法/测试） */
  constructor(config?: Partial<AgentConfig>);
  constructor(engineOrConfig?: WorkflowEngine | Partial<AgentConfig>) {
    this.engine =
      engineOrConfig instanceof WorkflowEngine
        ? engineOrConfig
        : new WorkflowEngine(engineOrConfig);
  }

  /** 异步初始化（委托引擎） */
  async initialize(): Promise<void> {
    await this.engine.initialize();
  }

  /** 获取底层工作流引擎 */
  getEngine(): WorkflowEngine {
    return this.engine;
  }

  // ======================================================================
  // 模块访问（委托引擎的 ModuleRegistry）
  // ======================================================================

  getTools(): ToolManager {
    return this.engine.getModule<ToolModule>('tools')!.getManager();
  }

  getMemory(): MemoryManager {
    return this.engine.getModule<MemoryModule>('memory')!.getManager();
  }

  getTasks(): TaskManager {
    return this.engine.getModule<PlanningModule>('planning')!.getManager();
  }

  getSkills(): SkillManager {
    return this.engine.getModule<SkillModule>('skill')!.getManager();
  }

  getCompaction(): CompactionManager {
    return this.engine.getModule<CompactionModule>('compaction')!.getManager();
  }

  getSession(): SessionManager {
    return this.engine.getModule<SessionModule>('session')!.getManager();
  }

  // ======================================================================
  // 配置与状态
  // ======================================================================

  getConfig(): AgentConfig {
    return this.engine.getConfig();
  }

  getWorkspaceDir(): string {
    return this.engine.getWorkspaceDir();
  }

  isMemoryEnabled(): boolean {
    return this.engine.isMemoryEnabled();
  }

  isPlanningEnabled(): boolean {
    return this.engine.isPlanningEnabled();
  }

  isCompactionEnabled(): boolean {
    return this.engine.isCompactionEnabled();
  }

  /** Agent 是否正在运行（TUI 使用） */
  isAgentRunning(): boolean {
    return this.engine.isEngineRunning();
  }

  // ======================================================================
  // 模块开关
  // ======================================================================

  enableMemory(): void {
    this.engine.enableMemory();
  }

  disableMemory(): void {
    this.engine.disableMemory();
  }

  enablePlanning(): void {
    this.engine.enablePlanning();
  }

  disablePlanning(): void {
    this.engine.disablePlanning();
  }

  enableCompaction(): void {
    this.engine.enableCompaction();
  }

  disableCompaction(): void {
    this.engine.disableCompaction();
  }

  // ======================================================================
  // 模型管理
  // ======================================================================

  async getAvailableModels(): Promise<{ id: string; ownedBy: string }[]> {
    return this.engine.getAvailableModels();
  }

  async switchModel(modelName: string): Promise<void> {
    return this.engine.switchModel(modelName);
  }

  updateConfig(config: Partial<AgentConfig>): void {
    this.engine.updateConfig(config);
  }

  // ======================================================================
  // 事件系统
  // ======================================================================

  onEvent(handler: AgentEventHandler): () => void {
    return this.engine.onEvent(handler);
  }

  // ======================================================================
  // 中断控制
  // ======================================================================

  abort(): void {
    this.engine.abort();
  }

  // ======================================================================
  // 核心对话方法（委托引擎的锚点链编排）
  // ======================================================================

  async sendMessage(userMessage: string): Promise<string> {
    return this.engine.sendMessage(userMessage);
  }

  async *sendMessageStream(
    userMessage: string,
  ): AsyncGenerator<void, void, unknown> {
    yield* this.engine.sendMessageStream(userMessage);
  }

  // ======================================================================
  // 会话管理
  // ======================================================================

  clearSession(): void {
    this.engine.clearSession();
  }

  resetSession(): void {
    this.engine.resetSession();
  }

  getHistory(): Message[] {
    return this.engine.getHistory();
  }

  getTaskSummary(): string {
    return this.engine.getTaskSummary();
  }

  getCompactionStatus(): {
    tokenEstimate: TokenEstimate;
    autoCompactThreshold: number;
    warningThreshold: number;
    isNearLimit: boolean;
    shouldCompact: boolean;
    lastCompactTime: number;
    config: CompactionConfig;
  } {
    return this.engine.getCompactionStatus();
  }

  async compact(customInstructions?: string): Promise<CompactionResult> {
    return this.engine.compact(customInstructions);
  }
}

export default Agent;
