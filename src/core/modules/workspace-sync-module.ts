/**
 * 工作目录同步模块（理念 2：工作目录数据作为实体对象，持续映射）
 *
 * 启动时 fullScan 全量扫描工作目录为 file/folder/document 实体；
 * 任务级 incrementalSync 基于 mtime 增量更新，使任务过程中产出/修改的文件
 * 持续回写为实体，保证磁盘工作目录始终是锚点验证的依据。
 *
 * @module core/modules/workspace-sync-module
 */

import type { IModule, ModuleContext } from '../module-registry.js';
import { WorkspaceScanner } from '../anchor/workspace-scanner.js';
import type { EntityModule } from './entity-module.js';
import type { DataEntity } from '../anchor/types.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 实体内容中记录的文件路径字段 */
interface FileContent {
  path?: string;
  size?: number;
  ext?: string;
  truncated?: boolean;
  mtime?: number;
}

export class WorkspaceSyncModule implements IModule {
  readonly name = 'workspace-sync';

  private ctx: ModuleContext | null = null;
  private rootDir = '';

  async initialize(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.rootDir = (ctx.config.workspaceDir as string) || '';
  }

  /** 全量扫描工作目录，新建未存在的实体 */
  async fullScan(): Promise<number> {
    if (!this.rootDir) return 0;
    const scanner = new WorkspaceScanner({ rootDir: this.rootDir });
    const entity = this.ctx?.getModule<EntityModule>('entity');
    if (!entity) return 0;
    return scanner.scanAndAdd(entity.getRepository());
  }

  /**
   * 增量同步：比对磁盘 mtime 与已记录实体的 mtime，新增/更新变化项
   * @returns 新增或更新的实体数量
   */
  async incrementalSync(): Promise<number> {
    if (!this.rootDir || !this.ctx) return 0;
    const entity = this.ctx.getModule<EntityModule>('entity');
    if (!entity) return 0;

    const scanner = new WorkspaceScanner({ rootDir: this.rootDir });
    const diskEntities = await scanner.scan();
    let changed = 0;

    for (const disk of diskEntities) {
      const content = disk.content as FileContent | undefined;
      const filePath = content?.path;
      if (!filePath) continue;

      // 查找已存在的同路径实体
      const existing = entity
        .getAll()
        .find((e) => {
          const c = e.content as FileContent | undefined;
          return c?.path === filePath;
        });

      let diskMtime: number | undefined;
      try {
        diskMtime = (await fs.stat(filePath)).mtimeMs;
      } catch {
        continue;
      }

      if (!existing) {
        // 新文件：加入
        const withMtime: DataEntity = {
          ...disk,
          content: { ...content, mtime: diskMtime },
          updatedAt: Date.now(),
        };
        entity.add(withMtime);
        changed++;
        continue;
      }

      const existingMtime = (existing.content as FileContent | undefined)?.mtime;
      if (existingMtime !== diskMtime) {
        // 修改过的文件：更新 mtime 与内容元数据
        const updated: DataEntity = {
          ...existing,
          content: { ...content, mtime: diskMtime },
          updatedAt: Date.now(),
        };
        entity.update(updated);
        changed++;
      }
    }

    return changed;
  }

  /** 可选文件监听（P3 暂不实现 watch，预留接口） */
  watch(_enabled: boolean): void {
    // 预留：未来可接入 chokidar/fs.watch
  }

  /** 工作目录根 */
  getRootDir(): string {
    return this.rootDir;
  }
}

export default WorkspaceSyncModule;

/** 仅用于类型导入暴露 */
export type { FileContent as _WorkspaceFileContent };
