/**
 * 锚点有限状态机：工作目录扫描器
 * 启动时扫描 workspaceDir，把文件/目录转化为 DataEntity 加入仓库
 *
 * 设计要点：
 * - 递归扫描（深度可配，默认 3）
 * - 忽略规则：默认忽略 .git / node_modules / dist / .sharon
 * - 文件大小限制：超过 N MB 跳过（默认 50MB）
 * - 实体分类：file / document（按扩展名）
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DataEntity, DataEntityType, EntityRepository } from './types.js';
import { ImportanceScorer } from './importance-scorer.js';

const DOCUMENT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'docx', 'pdf', 'html', 'htm',
  'json', 'yaml', 'yml', 'xml', 'csv', 'rst',
]);

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php', 'sh', 'sql',
]);

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
const BINARY_EXTENSIONS = new Set(['zip', 'tar', 'gz', 'bz2', '7z', 'rar', 'exe', 'dll', 'so', 'dylib']);

/** 扫描器配置 */
export interface WorkspaceScannerConfig {
  /** 根目录 */
  rootDir: string;
  /** 最大递归深度，默认 3 */
  maxDepth?: number;
  /** 最大文件大小（bytes），超过跳过，默认 50MB */
  maxFileSize?: number;
  /** 忽略目录名集合 */
  ignoreDirs?: Set<string>;
  /** 自定义扩展名映射 */
  typeOverrides?: Partial<Record<string, DataEntityType>>;
  /** 是否对实体打分，默认 true */
  scoreImportance?: boolean;
}

const DEFAULT_IGNORE_DIRS = new Set([
  '.git', '.sharon', 'node_modules', 'dist', 'build', 'out',
  '.next', '.cache', 'coverage', '__pycache__', '.venv', 'venv',
]);

/**
 * 工作目录扫描器
 */
export class WorkspaceScanner {
  private readonly rootDir: string;
  private readonly maxDepth: number;
  private readonly maxFileSize: number;
  private readonly ignoreDirs: Set<string>;
  private readonly typeOverrides: Partial<Record<string, DataEntityType>>;
  private readonly scorer: ImportanceScorer;

  constructor(config: WorkspaceScannerConfig) {
    this.rootDir = path.resolve(config.rootDir);
    this.maxDepth = config.maxDepth ?? 3;
    this.maxFileSize = config.maxFileSize ?? 50 * 1024 * 1024;
    this.ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(config.ignoreDirs ?? [])]);
    this.typeOverrides = config.typeOverrides ?? {};
    this.scorer = new ImportanceScorer();
  }

  /**
   * 扫描整个工作目录，返回所有 DataEntity
   * 不写入仓库，由调用方决定是否 add
   */
  async scan(): Promise<DataEntity[]> {
    const entities: DataEntity[] = [];
    try {
      await this.scanDir(this.rootDir, 0, entities);
    } catch {
      // rootDir 不可访问：返回空
    }
    return entities;
  }

  /** 扫描并写入仓库（带 importance 评分） */
  async scanAndAdd(repository: EntityRepository): Promise<number> {
    const entities = await this.scan();
    let added = 0;
    for (const e of entities) {
      // 跳过已存在的
      if (repository.findById(e.id)) continue;
      const scored = this.scorer.score(e, repository);
      const final = { ...e, importance: scored, updatedAt: Date.now() };
      repository.add(final);
      added++;
    }
    return added;
  }

  /** 递归扫描目录 */
  private async scanDir(
    dir: string,
    depth: number,
    out: DataEntity[],
  ): Promise<void> {
    if (depth > this.maxDepth) return;

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // 扫描时先输出目录实体本身
    const folderName = path.basename(dir);
    if (folderName && folderName !== path.basename(this.rootDir)) {
      out.push(this.makeFolderEntity(dir, depth));
    }

    for (const entry of entries) {
      if (this.ignoreDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.scanDir(full, depth + 1, out);
      } else if (entry.isFile()) {
        const entity = await this.makeFileEntity(full, depth);
        if (entity) out.push(entity);
      }
    }
  }

  private makeFolderEntity(fullPath: string, depth: number): DataEntity {
    return {
      id: `folder_${randomUUID().slice(0, 8)}`,
      type: 'folder',
      content: { path: fullPath, depth },
      provenance: { anchorId: 'workspace-scanner', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: `Folder: ${path.basename(fullPath)}`,
      tags: ['workspace'],
    };
  }

  private async makeFileEntity(fullPath: string, depth: number): Promise<DataEntity | null> {
    const ext = path.extname(fullPath).slice(1).toLowerCase();
    if (!ext) return null; // 跳过无扩展名

    let size = 0;
    try {
      const stat = await fs.stat(fullPath);
      size = stat.size;
    } catch {
      return null;
    }

    if (size > this.maxFileSize) {
      // 大文件：只记元数据，不读内容
      return {
        id: `file_${randomUUID().slice(0, 8)}`,
        type: 'file',
        content: { path: fullPath, size, truncated: true },
        provenance: { anchorId: 'workspace-scanner', llm: false },
        verified: false,
        dependencies: [],
        createdAt: Date.now(),
        summary: `Large file: ${path.basename(fullPath)} (${formatSize(size)})`,
        tags: ['workspace', 'large'],
      };
    }

    const type: DataEntityType = this.inferType(ext);
    const idPrefix = type === 'document' ? 'document' : 'file';

    return {
      id: `${idPrefix}_${randomUUID().slice(0, 8)}`,
      type,
      content: { path: fullPath, size, ext },
      provenance: { anchorId: 'workspace-scanner', llm: false },
      verified: false,
      dependencies: [],
      createdAt: Date.now(),
      summary: `${type === 'document' ? 'Doc' : 'File'}: ${path.basename(fullPath)}`,
      tags: ['workspace'],
    };
  }

  /** 推断实体类型 */
  private inferType(ext: string): DataEntityType {
    if (this.typeOverrides[ext]) return this.typeOverrides[ext]!;
    if (DOCUMENT_EXTENSIONS.has(ext)) return 'document';
    if (CODE_EXTENSIONS.has(ext)) return 'document';
    if (IMAGE_EXTENSIONS.has(ext)) return 'file';
    if (BINARY_EXTENSIONS.has(ext)) return 'file';
    return 'file';
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

export default WorkspaceScanner;
