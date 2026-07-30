/**
 * Sharon config schema 与默认值
 *
 * 所有可配置项的默认值集中在这里。代码中不出现硬编码值，都从这里读取。
 *
 * spec eliminate-string-hardcoding Task 1
 */

export interface ReviewConfig {
  /** LLM 主导审查：单次 LLM 调用推理 4 维判定（推荐 true） */
  useLLMReview: boolean;
  /** 自定义反问模式（用户追加；LLM 主导审查下仅作辅助参考） */
  refusalPatterns: string[];
  /** 可选质量 hint（传入 LLM prompt 作为参考） */
  qualityHints: {
    maxLLMRefusalCount?: number;
    maxToolFailureRate?: number;
    minConfidence?: number;
  };
}

export interface StreamConfig {
  /** 思考行模式（默认空：不过滤） */
  thinkingPatterns: string[];
  /** 分段标题模式（默认空：按 response 块自然分段） */
  sectionPatterns: string[];
}

export interface PlannerConfig {
  /** 文件操作关键词（默认空：让 LLM 判断） */
  fileOperationKeywords: string[];
}

export interface RecorderConfig {
  /** LLM 交换记录超过此值时落盘 */
  autoFlushThreshold: number;
}

export interface EntityManagerConfig {
  /** 实体驱逐阈值 */
  evictThreshold: number;
}

export interface ApiConfig {
  /** LLM API 地址（环境变量 SHARON_API_URL 优先） */
  apiUrl: string;
  /** Dashboard 端口（环境变量 SHARON_DASHBOARD_PORT 优先） */
  dashboardPort: number;
  /** 最大 token 数 */
  maxTokens: number;
  /** 上下文窗口大小 */
  contextWindowSize: number;
}

export interface SharonConfig {
  api: ApiConfig;
  review: ReviewConfig;
  stream: StreamConfig;
  planner: PlannerConfig;
  recorder: RecorderConfig;
  entityManager: EntityManagerConfig;
}

export const DEFAULT_CONFIG: SharonConfig = {
  api: {
    apiUrl: 'http://127.0.0.1:7080',
    dashboardPort: 7890,
    maxTokens: 4096,
    contextWindowSize: 16384,
  },
  review: {
    useLLMReview: true,
    refusalPatterns: [],
    qualityHints: {},
  },
  stream: {
    thinkingPatterns: [],
    sectionPatterns: [],
  },
  planner: {
    fileOperationKeywords: [],
  },
  recorder: {
    autoFlushThreshold: 5,
  },
  entityManager: {
    evictThreshold: 0.15,
  },
};
