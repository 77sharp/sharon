/**
 * API 类型定义模块
 * 定义与 llama.cpp 服务器交互所需的所有类型接口
 * 基于 OpenAI API 兼容格式
 */

/** 消息角色类型 */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * 聊天消息接口
 * 表示对话中的一条消息，支持多种角色和工具调用
 */
export interface Message {
  /** 消息发送者角色 */
  role: MessageRole;
  
  /** 消息内容，工具消息可能为 null */
  content: string | null;
  
  /** 助手发起的工具调用列表 */
  toolCalls?: ToolCall[];
  
  /** 工具响应时对应的工具调用 ID */
  toolCallId?: string;
}

/**
 * 工具调用请求
 * 描述 AI 模型请求执行的具体工具和参数
 */
export interface ToolCall {
  /** 唯一标识符，用于关联请求和响应 */
  id: string;
  
  /** 调用类型，当前仅支持 function */
  type: 'function';
  
  /** 要调用的函数详细信息 */
  function: {
    /** 函数/工具名称 */
    name: string;
    
    /** JSON 格式的参数字符串 */
    arguments: string;
  };
}

/**
 * 工具定义（API 格式）
 * 用于向 AI 模型注册可用工具的元数据
 */
export interface Tool {
  /** 工具类型 */
  type: 'function';
  
  /** 工具的详细定义 */
  function: ToolDefinition;
}

/**
 * 工具定义详情
 * 包含工具的名称、描述和参数 schema
 */
export interface ToolDefinition {
  /** 工具的唯一名称 */
  name: string;
  
  /** 工具功能描述，帮助 AI 理解何时使用该工具 */
  description: string;
  
  /** 参数定义，遵循 JSON Schema 格式 */
  parameters: {
    /** 参数类型，固定为 object */
    type: 'object';
    
    /** 各参数的属性定义 */
    properties: Record<string, ParameterSchema>;
    
    /** 必需参数名称列表 */
    required?: string[];
  };
}

/**
 * 参数 schema 定义
 * 描述单个参数的类型、描述和可选值
 */
export interface ParameterSchema {
  /** 参数数据类型 (string, number, boolean, array 等) */
  type: string;
  
  /** 参数功能说明 */
  description?: string;
  
  /** 可选的枚举值列表，限制参数取值范围 */
  enum?: string[];
  
  /** 参数默认值 */
  default?: unknown;
}

/**
 * 聊天补全请求
 * 发送给 AI API 的完整请求结构
 */
export interface ChatCompletionRequest {
  /** 对话历史消息列表 */
  messages: Message[];
  
  /** 使用的模型名称，可选（使用服务器默认模型） */
  model?: string;
  
  /** 最大生成 token 数 */
  maxTokens?: number;
  
  /** 温度参数，控制随机性 (0-2) */
  temperature?: number;
  
  /** 核采样参数，控制多样性 (0-1) */
  topP?: number;
  
  /** 是否启用流式输出 */
  stream?: boolean;
  
  /** 可用工具列表 */
  tools?: Tool[];
}

/**
 * 聊天补全响应（非流式）
 * API 返回的完整响应结构
 */
export interface ChatCompletionResponse {
  /** 响应唯一 ID */
  id: string;
  
  /** 响应对象类型 */
  object: 'chat.completion';
  
  /** 响应生成时间戳 (Unix 时间戳) */
  created: number;
  
  /** 使用的模型名称 */
  model: string;
  
  /** 生成的选项列表 */
  choices: Choice[];
  
  /** Token 使用统计 */
  usage: Usage;
}

/**
 * 响应选项
 * 包含生成的消息和完成原因
 */
export interface Choice {
  /** 选项索引 */
  index: number;
  
  /** 生成的消息内容 */
  message: Message;
  
  /** 生成结束原因：
   * - stop: 正常结束
   * - tool_calls: 需要调用工具
   * - length: 达到最大长度限制
   */
  finishReason: 'stop' | 'tool_calls' | 'length';
}

/**
 * 流式响应块
 * SSE 流式传输中的单个数据块
 */
export interface ChatCompletionChunk {
  /** 块 ID */
  id: string;
  
  /** 对象类型标识 */
  object: 'chat.completion.chunk';
  
  /** 创建时间戳 */
  created: number;
  
  /** 使用的模型 */
  model: string;
  
  /** 流式选项列表 */
  choices: ChunkChoice[];
}

/**
 * 流式选项块
 * 包含增量内容或工具调用信息
 */
export interface ChunkChoice {
  /** 选项索引 */
  index: number;
  
  /** 增量数据 */
  delta: {
    /** 角色信息（仅在首个块中） */
    role?: string;
    
    /** 文本内容增量 */
    content?: string;
    
    /** 工具调用增量 */
    toolCalls?: ToolCallDelta[];
  };
  
  /** 当前块的结束原因 */
  finishReason: string | null;
}

/**
 * 工具调用增量数据
 * 流式传输中的工具调用片段
 */
export interface ToolCallDelta {
  /** 工具调用索引 */
  index: number;
  
  /** 工具调用 ID */
  id?: string;
  
  /** 调用类型 */
  type?: string;
  
  /** 函数信息增量 */
  function?: {
    /** 函数名称 */
    name?: string;
    
    /** 参数字符串增量 */
    arguments?: string;
  };
}

/**
 * Token 使用统计
 * 记录请求消耗的 token 数量
 */
export interface Usage {
  /** 输入（提示）token 数 */
  promptTokens: number;
  
  /** 输出（补全）token 数 */
  completionTokens: number;
  
  /** 总 token 数 */
  totalTokens: number;
}

/**
 * 模型信息
 * 描述可用模型的元数据
 */
export interface ModelInfo {
  /** 模型唯一标识符 */
  id: string;
  
  /** 对象类型 */
  object: 'model';
  
  /** 模型所有者/来源 */
  ownedBy: string;
}

/**
 * 模型列表响应
 * 返回所有可用模型的集合
 */
export interface ModelListResponse {
  /** 列表对象类型 */
  object: 'list';
  
  /** 模型信息数组 */
  data: ModelInfo[];
}

/**
 * 服务器状态
 * 描述 API 服务器的运行状态和加载的模型
 */
export interface ServerStatus {
  /** 服务器是否正在运行 */
  running: boolean;

  /** 当前加载的模型名称 */
  model: string;

  /** llama.cpp 服务是否准备就绪 */
  ready?: boolean;

  /** llama.cpp 服务监听主机 */
  llamaHost?: string;

  /** llama.cpp 服务监听端口 */
  llamaPort?: number;
}
