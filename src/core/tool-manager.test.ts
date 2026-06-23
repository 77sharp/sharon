/**
 * 工具管理器测试模块
 * 测试 ToolManager 的注册、验证、执行和格式转换功能
 * 
 * 测试覆盖范围：
 * - register: 工具注册（成功/重复/无效名称/缺少描述）
 * - unregister: 工具注销
 * - getAll: 获取所有已注册工具
 * - toApiFormat: 转换为 OpenAI API 格式
 * - execute: 工具执行（成功/不存在/参数传递/执行上下文）
 * - clear: 清空所有工具
 * 
 * Mock 策略：
 * - 使用 vi.fn() 创建 mock 工具的 execute 方法
 * - 验证 execute 被调用时的参数（含 ToolExecutionContext）
 * - 每个测试前重置 ToolManager 实例
 */

import { describe, it, expect, vi } from 'vitest';
import { ToolManager } from './tool-manager.js';
import type { AgentTool } from '../types/agent.js';

describe('ToolManager', () => {
  let toolManager: ToolManager;

  /** 每个测试前创建新的 ToolManager 实例 */
  beforeEach(() => {
    toolManager = new ToolManager();
  });

  /** 标准 mock 工具，用于大部分测试 */
  const mockTool: AgentTool = {
    name: 'test_tool',
    description: 'A test tool',
    parameters: {
      param1: { type: 'string', description: 'Test parameter' }
    },
    execute: vi.fn().mockResolvedValue({ success: true, data: 'result' })
  };

  /**
   * 工具注册测试套件
   * 验证注册成功、重复注册和无效工具定义的处理
   */
  describe('register', () => {
    /** 验证正常注册成功，工具可通过 has/get 查询到 */
    it('should register a tool successfully', () => {
      toolManager.register(mockTool);
      expect(toolManager.has('test_tool')).toBe(true);
      expect(toolManager.get('test_tool')).toBe(mockTool);
    });

    /** 验证重复注册同名工具时抛出错误 */
    it('should throw error when registering duplicate tool', () => {
      toolManager.register(mockTool);
      expect(() => toolManager.register(mockTool)).toThrow(
        'Tool "test_tool" is already registered'
      );
    });

    /** 验证工具名称为空时抛出错误 */
    it('should throw error for invalid tool name', () => {
      expect(() =>
        toolManager.register({
          name: '',
          description: 'test',
          parameters: {},
          execute: async () => ({ success: true, data: null })
        })
      ).toThrow('Tool must have a valid name');
    });

    /** 验证工具描述为空时抛出错误 */
    it('should throw error for missing description', () => {
      expect(() =>
        toolManager.register({
          name: 'tool',
          description: '',
          parameters: {},
          execute: async () => ({ success: true, data: null })
        })
      ).toThrow('must have a description');
    });
  });

  /**
   * 工具注销测试套件
   * 验证注销后工具不再可用
   */
  describe('unregister', () => {
    /** 验证注销后 has() 返回 false */
    it('should unregister a tool', () => {
      toolManager.register(mockTool);
      toolManager.unregister('test_tool');
      expect(toolManager.has('test_tool')).toBe(false);
    });
  });

  /**
   * 获取所有工具测试套件
   * 验证 getAll() 返回正确的工具数组
   */
  describe('getAll', () => {
    /** 验证返回所有已注册的工具 */
    it('should return all registered tools', () => {
      toolManager.register(mockTool);
      const tools = toolManager.getAll();
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('test_tool');
    });
  });

  /**
   * API 格式转换测试套件
   * 验证内部工具定义能正确转换为 OpenAI API 格式
   */
  describe('toApiFormat', () => {
    /** 验证转换后的格式包含 type、function.name、function.description */
    it('should convert tools to API format', () => {
      toolManager.register(mockTool);
      const apiTools = toolManager.toApiFormat();
      expect(apiTools).toHaveLength(1);
      expect(apiTools[0].type).toBe('function');
      expect(apiTools[0].function.name).toBe('test_tool');
      expect(apiTools[0].function.description).toBe('A test tool');
    });
  });

  /**
   * 工具执行测试套件
   * 验证工具执行的参数传递、上下文注入和错误处理
   */
  describe('execute', () => {
    /** 验证正常执行返回结果，且 execute 接收到正确的参数和上下文 */
    it('should execute a tool and return result', async () => {
      toolManager.register(mockTool);
      const result = await toolManager.execute('test_tool', { param1: 'value' });
      expect(result.success).toBe(true);
      expect(result.data).toBe('result');
      /** 验证 execute 被调用时传入了 ToolExecutionContext（isRetry, retryCount） */
      expect(mockTool.execute).toHaveBeenCalledWith(
        { param1: 'value' },
        expect.objectContaining({
          isRetry: false,
          retryCount: 0
        })
      );
    });

    /** 验证执行不存在的工具返回错误结果 */
    it('should return error for non-existent tool', async () => {
      const result = await toolManager.execute('nonexistent', {});
      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });
  });

  /**
   * 清空工具测试套件
   * 验证 clear() 后所有工具被移除
   */
  describe('clear', () => {
    /** 验证清空后 getAll() 返回空数组 */
    it('should clear all tools', () => {
      toolManager.register(mockTool);
      toolManager.clear();
      expect(toolManager.getAll()).toHaveLength(0);
    });
  });
});
