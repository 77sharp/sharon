/**
 * 单层 Config 加载器
 *
 * 设计目标（spec eliminate-string-hardcoding Task 1）：
 * - 单一来源：项目根 `.sharon/config.json`
 * - 不存在 → 使用 schema 默认值
 * - 首次启动自动生成 `config.example.json` 模板
 * - 支持 `invalidate()` 热更新
 *
 * 用法：
 * ```typescript
 * import { loadConfig, getConfig } from './config-loader.js';
 * const cfg = loadConfig();
 * const reviewCfg = getConfig(cfg, 'review');
 * ```
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { DEFAULT_CONFIG } from './config-schema.js';
import type { SharonConfig } from './config-schema.js';

const CONFIG_DIR = '.sharon';
const CONFIG_FILE = 'config.json';
const EXAMPLE_FILE = 'config.example.json';

/** 缓存，避免每次调用都读盘 */
let cached: SharonConfig | null = null;

/** 加载项目级 config */
export function loadConfig(projectRoot: string = process.cwd()): SharonConfig {
  if (cached) return cached;

  const configPath = join(projectRoot, CONFIG_DIR, CONFIG_FILE);
  const examplePath = join(projectRoot, CONFIG_DIR, EXAMPLE_FILE);

  if (!existsSync(configPath)) {
    if (!existsSync(dirname(examplePath))) {
      mkdirSync(dirname(examplePath), { recursive: true });
    }
    writeFileSync(examplePath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf-8');
    cached = deepClone(DEFAULT_CONFIG);
    return cached;
  }

  try {
    const raw = readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SharonConfig>;
    cached = mergeWithDefaults(parsed);
  } catch {
    cached = deepClone(DEFAULT_CONFIG);
  }

  return cached;
}

/** 失效缓存 */
export function invalidateConfig(): void {
  cached = null;
}

/** 类型安全的 get helper */
export function getConfig<K extends keyof SharonConfig>(cfg: SharonConfig, key: K): SharonConfig[K] {
  return cfg[key];
}

/** 用户配置与 schema 默认值 deep merge */
function mergeWithDefaults(user: Partial<SharonConfig>): SharonConfig {
  return deepMerge(deepClone(DEFAULT_CONFIG), user);
}

function deepMerge(base: SharonConfig, override: Partial<SharonConfig>): SharonConfig {
  const result = { ...base } as unknown as Record<string, unknown>;
  const overrideRec = override as unknown as Record<string, unknown>;
  for (const key of Object.keys(overrideRec)) {
    const baseVal = (base as unknown as Record<string, unknown>)[key];
    const overrideVal = overrideRec[key];
    if (
      baseVal !== null && typeof baseVal === 'object' && !Array.isArray(baseVal) &&
      overrideVal !== null && typeof overrideVal === 'object' && !Array.isArray(overrideVal)
    ) {
      result[key] = deepMerge(
        baseVal as unknown as SharonConfig,
        overrideVal as Partial<SharonConfig>,
      );
    } else {
      result[key] = overrideVal;
    }
  }
  return result as unknown as SharonConfig;
}

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}
