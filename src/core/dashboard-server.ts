/**
 * Web Dashboard 服务器
 *
 * 提供 EFSM 节点规划和流转的实时可视化。
 * 使用 SSE (Server-Sent Events) 推送事件，纯 SVG 渲染有向图，零外部依赖。
 *
 * 启动方式：
 *   - 环境变量 SHARON_DASHBOARD=on 时自动启动
 *   - 环境变量 SHARON_DASHBOARD_PORT 可自定义端口（默认 7890）
 *   - 浏览器访问 http://localhost:7890
 *
 * @module core/dashboard-server
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execSync } from 'node:child_process';
import type { AgentEvent, AgentEventHandler } from '../types/agent.js';

/**
 * Dashboard SSE 服务器（带事件缓存/重放）
 */
export class DashboardServer {
  private httpServer: ReturnType<typeof createServer> | null = null;
  private clients: Set<ServerResponse> = new Set();
  private port: number;
  /** 事件缓存：新客户端连接时重放 */
  private eventCache: AgentEvent[] = [];
  private readonly maxCacheSize = 500;
  /** 端口被占用时的最大重试次数 */
  private readonly maxKillRetries = 3;
  private killRetryCount = 0;

  constructor(port?: number) {
    this.port = port || parseInt(process.env.SHARON_DASHBOARD_PORT || '7890', 10);
  }

  /**
   * 杀掉占用指定端口的进程
   * 使用 lsof 查找 PID，然后 kill -9
   * @returns true 表示成功找到并杀掉了进程
   */
  private killPortOccupant(): boolean {
    try {
      const pid = execSync(`lsof -ti :${this.port} 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (!pid) return false;

      process.stdout.write(`\n⚠️ Dashboard: 端口 ${this.port} 被进程 ${pid} 占用，正在终止...\n`);
      execSync(`kill -9 ${pid} 2>/dev/null`, { encoding: 'utf-8' });
      // 等待端口释放
      execSync('sleep 0.5', { encoding: 'utf-8' });
      process.stdout.write(`✓ 进程 ${pid} 已终止\n`);
      return true;
    } catch {
      return false;
    }
  }

  start(): void {
    this.httpServer = createServer((req, res) => {
      if (req.url === '/events') {
        this.handleSSE(req, res);
      } else {
        this.handlePage(req, res);
      }
    });

    this.httpServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        if (this.killRetryCount < this.maxKillRetries) {
          this.killRetryCount++;
          process.stdout.write(`\n⚠️ Dashboard: 端口 ${this.port} 已被占用 (第 ${this.killRetryCount} 次重试)\n`);
          // 先关闭当前失败的 server，再杀进程，最后重试
          this.httpServer?.close();
          this.httpServer = null;
          if (this.killPortOccupant()) {
            this.start(); // 在同一端口重试
          } else {
            process.stdout.write(`\n❌ Dashboard: 无法释放端口 ${this.port}（找不到占用进程或无权限终止）\n`);
          }
        } else {
          process.stdout.write(`\n❌ Dashboard: 端口 ${this.port} 重试 ${this.maxKillRetries} 次仍被占用，放弃启动\n`);
        }
      } else {
        process.stdout.write(`\n⚠️ Dashboard 启动失败: ${err.message}\n`);
      }
    });

    this.httpServer.listen(this.port, () => {
      this.killRetryCount = 0; // 成功启动后重置计数
      process.stdout.write(`\n🎨 Dashboard: http://localhost:${this.port}\n`);
    });
  }

  stop(): void {
    for (const client of this.clients) {
      try { client.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.httpServer?.close();
    this.httpServer = null;
  }

  /**
   * SSE 连接处理 — 新客户端先接收缓存事件，再接收实时事件
   */
  private handleSSE(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 2000\n\n');

    // 重放缓存的历史事件
    for (const event of this.eventCache) {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch { /* ignore */ }
    }

    this.clients.add(res);

    req.on('close', () => {
      this.clients.delete(res);
    });
  }

  private broadcast(event: AgentEvent): void {
    // 缓存事件
    this.eventCache.push(event);
    if (this.eventCache.length > this.maxCacheSize) {
      this.eventCache.shift();
    }

    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) {
      try { client.write(data); } catch { /* client disconnected */ }
    }
  }

  handleEvent: AgentEventHandler = (event: AgentEvent): void => {
    this.broadcast(event);
  };

  private handlePage(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(DASHBOARD_HTML);
  }
}

/**
 * 判断是否启用 Dashboard
 */
export function isDashboardEnabled(): boolean {
  const v = (process.env.SHARON_DASHBOARD ?? 'off').toLowerCase();
  return v === 'on' || v === '1' || v === 'true' || v === 'yes';
}

// ======================================================================
// Dashboard HTML — 纯 SVG 有向图 + Claude 橙白配色，零外部依赖
// ======================================================================

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Sharon Dashboard</title>
<style>
:root {
  --bg: #FAF9F7;
  --surface: #FFFFFF;
  --border: #E5E5E5;
  --border-light: #F0EEEC;
  --text: #1A1A1A;
  --text-secondary: #6B6B6B;
  --text-tertiary: #999999;
  --accent: #D97757;
  --accent-light: #FDF4F0;
  --accent-border: #E8C5B5;
  --shadow: 0 1px 3px rgba(0,0,0,0.04), 0 1px 2px rgba(0,0,0,0.03);
  --radius: 6px;
  --s-planned: #E5E5E5;
  --s-planned-text: #6B6B6B;
  --s-active: #D97757;
  --s-active-text: #FFFFFF;
  --s-done: #5B9F8E;
  --s-done-text: #FFFFFF;
  --s-failed: #C75050;
  --s-failed-text: #FFFFFF;
  --s-alternate: #8B5CF6;
  --s-alternate-text: #FFFFFF;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Helvetica Neue', sans-serif;
  background: var(--bg);
  color: var(--text);
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  font-size: 14px;
  -webkit-font-smoothing: antialiased;
}
header {
  background: var(--surface);
  padding: 12px 24px;
  display: flex;
  align-items: center;
  gap: 16px;
  border-bottom: 1px solid var(--border);
}
header .logo {
  display: flex;
  align-items: center;
  gap: 8px;
}
header .logo-icon {
  width: 24px; height: 24px;
  background: var(--accent);
  border-radius: 5px;
  display: flex; align-items: center; justify-content: center;
  color: white; font-size: 13px; font-weight: 700;
}
header h1 { font-size: 15px; font-weight: 600; color: var(--text); }
header .subtitle { font-size: 12px; color: var(--text-tertiary); }
#status { font-size: 12px; color: var(--text-secondary); display: flex; align-items: center; gap: 6px; }
#status .dot { width: 7px; height: 7px; border-radius: 50%; background: #D4D4D4; transition: background 0.3s; }
#status.connected .dot { background: var(--s-done); }
#efsm-info { margin-left: auto; font-size: 12px; color: var(--text-tertiary); font-variant-numeric: tabular-nums; }
.main { display: flex; flex: 1; overflow: hidden; }
#graph-panel {
  flex: 1;
  position: relative;
  border-right: 1px solid var(--border);
  background: var(--bg);
  overflow: hidden;
  min-width: 200px;
}
#panel-divider {
  width: 5px;
  cursor: col-resize;
  background: var(--border);
  flex-shrink: 0;
  transition: background 0.15s;
  position: relative;
}
#panel-divider:hover, #panel-divider.dragging {
  background: var(--accent);
}
#panel-divider::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 2px;
  height: 24px;
  background: var(--text-tertiary);
  border-radius: 1px;
  opacity: 0.4;
}
#panel-divider:hover::after, #panel-divider.dragging::after {
  opacity: 0;
}
#graph-svg { width: 100%; height: 100%; cursor: grab; }
#graph-svg:active { cursor: grabbing; }
#graph-empty {
  position: absolute; top: 50%; left: 50%;
  transform: translate(-50%, -50%);
  color: var(--text-tertiary); font-size: 13px; text-align: center;
}
#graph-empty .spinner {
  width: 28px; height: 28px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  margin: 0 auto 10px;
}
@keyframes spin { to { transform: rotate(360deg); } }
#legend {
  position: absolute; bottom: 12px; left: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 8px 14px;
  font-size: 11px;
  display: none;
  gap: 14px;
  align-items: center;
  box-shadow: var(--shadow);
}
#legend.show { display: flex; }
#legend .item { display: flex; align-items: center; gap: 5px; color: var(--text-secondary); }
#legend .swatch { width: 10px; height: 10px; border-radius: 3px; }
#detail-panel { width: 420px; min-width: 280px; display: flex; flex-direction: column; background: var(--surface); flex-shrink: 0; }
.tabs { display: flex; border-bottom: 1px solid var(--border); padding: 0 8px; }
.tab {
  padding: 10px 14px; cursor: pointer; font-size: 13px;
  color: var(--text-secondary); border-bottom: 2px solid transparent;
  transition: all 0.15s; font-weight: 500;
}
.tab.active { color: var(--accent); border-bottom-color: var(--accent); }
.tab:hover { color: var(--text); }
.tab .count { font-size: 10px; color: var(--text-tertiary); margin-left: 4px; }
.tab-content { flex: 1; overflow-y: auto; padding: 16px; }
.tab-content::-webkit-scrollbar { width: 5px; }
.tab-content::-webkit-scrollbar-track { background: transparent; }
.tab-content::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
.section { margin-bottom: 20px; }
.section h3 {
  font-size: 11px; color: var(--text-tertiary);
  text-transform: uppercase; margin-bottom: 8px;
  letter-spacing: 0.8px; font-weight: 600;
}
.row { display: flex; gap: 10px; margin-bottom: 5px; font-size: 13px; line-height: 1.5; }
.row .label { color: var(--text-tertiary); min-width: 65px; flex-shrink: 0; }
.row .value { color: var(--text); word-break: break-all; }
.entity-card {
  background: var(--bg); border: 1px solid var(--border-light);
  border-radius: var(--radius); padding: 10px 12px; margin-bottom: 6px;
  font-size: 13px; transition: border-color 0.15s;
}
.entity-card:hover { border-color: var(--border); }
.entity-card .type { color: var(--accent); font-weight: 600; font-size: 12px; }
.entity-card .verified { color: var(--s-done); font-size: 11px; margin-left: 4px; }
.entity-card .summary { color: var(--text-secondary); margin-top: 3px; font-size: 12px; line-height: 1.4; }
.entity-card .prov { color: var(--text-tertiary); font-size: 11px; margin-top: 4px; }
.tl-entry {
  display: flex; align-items: flex-start; gap: 10px;
  margin-bottom: 6px; font-size: 12px; line-height: 1.5;
  padding: 6px 0; border-bottom: 1px solid var(--border-light);
}
.tl-entry:last-child { border-bottom: none; }
.tl-entry .icon { width: 20px; text-align: center; flex-shrink: 0; font-size: 13px; }
.tl-entry .body { flex: 1; min-width: 0; }
.tl-entry .tag {
  display: inline-block; padding: 1px 7px; border-radius: 4px;
  font-size: 10px; margin-right: 5px; font-weight: 500;
}
.tag.concept { background: var(--accent-light); color: var(--accent); }
.tag.step { background: #FEF3C7; color: #92400E; }
.tag.phase { background: var(--border-light); color: var(--text-secondary); }
.tag.tool { background: #EDE9FE; color: #6D28D9; }
.tag.tool-result { background: #D1FAE5; color: #065F46; }
.tag.planning { background: #FFF3E0; color: #D97757; }
.tl-entry .title { color: var(--text); font-weight: 500; }
.tl-entry .desc { color: var(--text-secondary); margin-top: 2px; }
.tl-entry .ts { color: var(--text-tertiary); font-size: 10px; margin-left: 4px; font-variant-numeric: tabular-nums; }
.ctx-line { color: var(--text-secondary); font-size: 11px; margin-left: 14px; margin-top: 2px; }
.tool-args {
  background: var(--bg); border: 1px solid var(--border-light);
  border-radius: 4px; padding: 4px 8px; margin-top: 3px;
  font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
  font-size: 11px; color: var(--text-secondary); word-break: break-all;
}
.tool-result-text {
  margin-top: 3px; font-size: 11px; color: var(--text-secondary);
  max-height: 60px; overflow: hidden; text-overflow: ellipsis;
}
.empty { color: var(--text-tertiary); text-align: center; padding: 48px 20px; font-size: 13px; }
.badge { display: inline-block; padding: 2px 10px; border-radius: 12px; font-size: 11px; font-weight: 500; }
.badge.planned { background: #F3F4F6; color: #6B7280; }
.badge.active { background: var(--accent-light); color: var(--accent); }
.badge.done { background: #D1FAE5; color: #065F46; }
.badge.failed { background: #FEE2E2; color: #991B1B; }
.badge.alternate { background: #EDE9FE; color: #6D28D9; }
/* SVG node styles */
.node-group { cursor: pointer; }
.node-rect { transition: fill 0.3s, stroke 0.3s; }
.node-rect:hover { filter: brightness(0.97); }
.node-rect.selected { stroke-width: 3; }
.edge-path { fill: none; stroke: #D4D4D4; stroke-width: 1.5; transition: stroke 0.3s; }
.edge-path.highlight { stroke: var(--accent); stroke-width: 2; }
.edge-label { font-size: 10px; fill: var(--text-tertiary); font-family: -apple-system, sans-serif; }
.node-label { font-size: 12px; font-family: -apple-system, sans-serif; pointer-events: none; }
/* Planning tree styles */
#tab-planning { padding: 0; overflow: hidden; display: flex; flex-direction: column; }
.planning-summary {
  padding: 10px 16px; border-bottom: 1px solid var(--border-light);
  font-size: 12px; color: var(--text-secondary); display: flex; gap: 16px; flex-shrink: 0;
}
.planning-summary .stat { display: flex; align-items: center; gap: 4px; }
.planning-summary .stat strong { color: var(--text); font-weight: 600; }
#planning-svg-wrap { flex: 1; overflow: auto; padding: 16px; }
#planning-svg { display: block; margin: 0 auto; }
.pt-node { cursor: pointer; transition: opacity 0.15s; }
.pt-node:hover { opacity: 0.9; }
.pt-node-rect { transition: fill 0.3s, stroke 0.3s, filter 0.3s; }
.pt-node-rect.active-glow { filter: drop-shadow(0 0 8px rgba(217,119,87,0.55)); }
.pt-edge { fill: none; stroke: #A0A0A0; stroke-width: 2.4; transition: stroke 0.3s; }
.pt-edge.recurse { stroke: var(--accent); stroke-width: 2.6; }
.pt-edge.executed { stroke: #5B9F8E; stroke-width: 2.8; }
.pt-edge.failed { stroke: #C75050; stroke-width: 2.8; }
.pt-edge.alternate { stroke: #8B5CF6; stroke-width: 2.8; stroke-dasharray: 6,4; }
.pt-edge-baseline { stroke: #8B5CF6; stroke-width: 1.5; stroke-dasharray: 6,4; opacity: 0.45; fill: none; }
.pt-edge-skip { fill: none; stroke: #C5C5C5; stroke-width: 0.8; stroke-dasharray: 3,3; opacity: 0.35; }
.pt-edge-pending { fill: none; stroke: #D4D4D4; stroke-width: 2.2; }
.pt-label { font-size: 11px; font-family: -apple-system, sans-serif; pointer-events: none; }
.pt-depth-badge { font-size: 9px; font-weight: 700; font-family: -apple-system, sans-serif; pointer-events: none; }
.pt-decision-tag { font-size: 9px; font-family: -apple-system, sans-serif; pointer-events: none; font-weight: 600; }
.pt-entity-type { font-size: 10px; font-family: -apple-system, sans-serif; pointer-events: none; }
.pt-entity-summary { font-size: 9px; font-family: -apple-system, sans-serif; pointer-events: none; }
.pt-baseline-label { font-size: 10px; fill: var(--text-tertiary); font-family: -apple-system, sans-serif; }
.planning-toolbar { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.planning-toolbar .pt-zoom-info {
  font-size: 11px; color: var(--text-tertiary); font-variant-numeric: tabular-nums;
  min-width: 38px; text-align: right;
}
.planning-toolbar button {
  background: var(--surface); border: 1px solid var(--border); color: var(--text-secondary);
  padding: 3px 8px; border-radius: 4px; font-size: 12px; cursor: pointer;
  font-family: -apple-system, sans-serif; transition: all 0.15s;
}
.planning-toolbar button:hover { background: var(--accent-light); color: var(--accent); border-color: var(--accent-border); }
.planning-toolbar .pt-toggle { padding: 3px 10px; }
.planning-toolbar .pt-toggle.active { background: var(--accent-light); color: var(--accent); border-color: var(--accent-border); font-weight: 500; }
.planning-toolbar .pt-toggle:not(.active) { opacity: 0.55; }
#planning-svg-wrap { flex: 1; overflow: auto; padding: 16px; cursor: grab; }
#planning-svg-wrap.dragging { cursor: grabbing; user-select: none; }
#planning-svg { display: block; margin: 0 auto; transform-origin: 0 0; }
.pt-skip-hidden .pt-edge-skip { display: none; }
.pt-skip-hidden .pt-edge-baseline { display: none; }
/* 规划树锚点信息面板 */
#pt-info-panel {
  border-top: 1px solid var(--border-light); flex-shrink: 0;
  max-height: 240px; overflow-y: auto; padding: 12px 16px;
  font-size: 12px; display: none;
}
#pt-info-panel.show { display: block; }
#pt-info-panel .pt-info-empty { color: var(--text-tertiary); }
#pt-info-panel .pt-info-title {
  font-size: 14px; font-weight: 700; color: var(--text);
  margin-bottom: 8px; display: flex; align-items: center; gap: 8px;
}
#pt-info-panel .pt-info-title .pt-info-id {
  font-family: monospace; background: var(--surface); padding: 2px 8px;
  border-radius: 4px; border: 1px solid var(--border);
}
#pt-info-panel .pt-info-row {
  display: flex; gap: 8px; padding: 3px 0; line-height: 1.5;
}
#pt-info-panel .pt-info-row .label {
  min-width: 70px; color: var(--text-tertiary); flex-shrink: 0;
}
#pt-info-panel .pt-info-row .value { color: var(--text); word-break: break-word; }
#pt-info-panel .pt-info-section {
  margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border-light);
}
#pt-info-panel .pt-info-section h4 {
  font-size: 11px; font-weight: 600; color: var(--text-secondary);
  margin: 0 0 4px 0; text-transform: uppercase; letter-spacing: 0.5px;
}

/* ===== v1.4 Part III: UI 与 Part II 能力对齐 ===== */

/* EFSM 进度条（B4） */
#efsm-progress-bar {
  position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 20px; padding: 6px 16px; display: none; align-items: center; gap: 12px;
  font-size: 12px; color: var(--text-secondary); z-index: 10;
  box-shadow: var(--shadow); min-width: 280px;
}
#efsm-progress-bar.show { display: flex; }
#efsm-progress-bar .progress-text { color: var(--text); font-weight: 500; font-variant-numeric: tabular-nums; }
#efsm-progress-bar .progress-original-goal { color: var(--text-tertiary); font-size: 11px; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#efsm-progress-bar .progress-track { flex: 1; height: 4px; background: var(--border-light); border-radius: 2px; min-width: 60px; overflow: hidden; }
#efsm-progress-bar .progress-fill { height: 100%; background: var(--accent); width: 0%; transition: width 0.4s, background 0.4s; border-radius: 2px; }

/* ExecutionLog 行（B1） */
.el-entry {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 10px; margin-bottom: 4px; font-size: 12px; line-height: 1.5;
  border-radius: var(--radius); border: 1px solid var(--border-light);
  background: var(--surface); transition: background 0.15s, border-color 0.15s;
}
.el-entry.active { background: var(--accent-light); border-color: var(--accent-border); }
.el-entry .el-step { display: inline-block; padding: 1px 7px; border-radius: 4px; font-size: 10px; font-weight: 600; min-width: 80px; text-align: center; }
.el-entry .el-step.capture-input { background: #DBEAFE; color: #1E40AF; }
.el-entry .el-step.build-and-call { background: #FEF3C7; color: #92400E; }
.el-entry .el-step.execute-tools { background: #EDE9FE; color: #6D28D9; }
.el-entry .el-step.emit-and-stance { background: #D1FAE5; color: #065F46; }
.el-entry .el-tool { font-size: 11px; color: var(--accent); font-family: monospace; }
.el-entry .el-duration { color: var(--text-tertiary); font-variant-numeric: tabular-nums; font-size: 11px; min-width: 50px; }
.el-entry .el-time { color: var(--text-tertiary); font-size: 10px; margin-left: auto; font-variant-numeric: tabular-nums; }
.el-entry .el-round { font-size: 10px; color: var(--text-tertiary); }

/* StateStack 行（B2） */
.ss-frame {
  border: 1px solid var(--border); border-radius: var(--radius);
  padding: 10px 12px; margin-bottom: 6px; background: var(--surface);
  display: flex; gap: 10px; align-items: center; font-size: 12px; position: relative;
}
.ss-frame.top { border-color: var(--accent); border-width: 2px; }
.ss-frame.evicting { animation: ssPulse 1s ease-in-out infinite; border-color: #C75050; }
@keyframes ssPulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(199,80,80,0.0); }
  50% { box-shadow: 0 0 0 4px rgba(199,80,80,0.4); }
}
.ss-frame .ss-depth {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; background: var(--bg); border-radius: 50%;
  font-size: 10px; font-weight: 600; color: var(--text-secondary);
  border: 1px solid var(--border);
}
.ss-frame.top .ss-depth { background: var(--accent-light); color: var(--accent); border-color: var(--accent-border); }
.ss-frame .ss-id { font-family: monospace; font-size: 11px; color: var(--text); }
.ss-frame .ss-time { color: var(--text-tertiary); font-size: 10px; margin-left: auto; }
.ss-frame .ss-tag { font-size: 9px; padding: 1px 6px; border-radius: 8px; }
.ss-frame .ss-tag.top { background: var(--accent-light); color: var(--accent); }
.ss-stack-meta { font-size: 11px; color: var(--text-tertiary); padding: 8px 4px; margin-bottom: 6px; display: flex; gap: 14px; }
.ss-stack-meta strong { color: var(--text); font-weight: 600; }

/* Stance Tab（v1.4 spec time-aware-stance） */
.stance-now-banner {
  background: linear-gradient(135deg, #FEF3C7 0%, #FDE68A 100%);
  border: 1px solid #F59E0B;
  border-radius: 8px;
  padding: 14px 18px;
  margin-bottom: 14px;
  font-family: -apple-system, BlinkMacSystemFont, sans-serif;
}
.stance-now-banner .stance-now-label { font-size: 11px; color: #92400E; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 4px; }
.stance-now-banner .stance-now-time { font-size: 18px; color: #78350F; font-weight: 700; font-variant-numeric: tabular-nums; }
.stance-now-banner .stance-now-tz { font-size: 12px; color: #B45309; margin-left: 8px; font-weight: 500; }
.stance-now-banner .stance-now-meta { font-size: 11px; color: #B45309; margin-top: 6px; font-family: monospace; }
.stance-content { font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
.stance-section {
  background: #FAFAFA;
  border: 1px solid #E5E7EB;
  border-radius: 6px;
  padding: 12px 16px;
  margin-bottom: 10px;
}
.stance-section-title { font-size: 11px; color: var(--text-tertiary); font-weight: 600; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 8px; }
.stance-row { display: flex; gap: 12px; padding: 4px 0; font-size: 12px; border-bottom: 1px dashed #F0F0F0; }
.stance-row:last-child { border-bottom: none; }
.stance-row .key { color: var(--text-tertiary); min-width: 110px; font-family: monospace; }
.stance-row .val { color: var(--text); flex: 1; word-break: break-all; }
.stance-row .val.is-time { color: #B45309; font-weight: 600; }
.stance-tone-badge {
  display: inline-block;
  font-size: 9px;
  padding: 1px 6px;
  border-radius: 8px;
  font-weight: 600;
  letter-spacing: 0.5px;
  margin-left: 4px;
  text-transform: uppercase;
}
.stance-tone-badge.auto { background: #FEF3C7; color: #92400E; border: 1px solid #F59E0B; }
.stance-tone-badge.user { background: #DBEAFE; color: #1E40AF; border: 1px solid #3B82F6; }

/* v1.4 spec identity-aware-stance：Identity 段（防角色扮演） */
.stance-identity {
  background: linear-gradient(135deg, #FEF2F2 0%, #FECACA 100%) !important;
  border: 2px solid #DC2626 !important;
  border-radius: 6px;
}
.stance-identity .stance-section-title { color: #991B1B !important; }
.stance-identity-text { font-size: 13px; color: #7F1D1D; line-height: 1.5; padding: 6px 0; font-weight: 500; }
.stance-identity-warning { font-size: 11px; color: #DC2626; font-weight: 600; padding-top: 6px; border-top: 1px dashed #FCA5A5; }
.stance-history-item {
  background: #FFF;
  border-left: 3px solid #F59E0B;
  padding: 8px 12px;
  margin-bottom: 6px;
  font-size: 12px;
  font-family: monospace;
}
.stance-history-item .ts { color: var(--text-tertiary); font-size: 10px; }

/* Checkpoints 行（B3） */
.cp-row {
  display: flex; gap: 10px; align-items: center; padding: 7px 10px; margin-bottom: 4px;
  background: var(--surface); border: 1px solid var(--border-light); border-radius: var(--radius);
  font-size: 12px; cursor: pointer; transition: border-color 0.15s;
}
.cp-row:hover { border-color: var(--border); }
.cp-row .cp-step { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 500; background: #EDE9FE; color: #6D28D9; }
.cp-row .cp-round { font-size: 11px; color: var(--text-tertiary); min-width: 56px; }
.cp-row .cp-count { font-size: 11px; color: var(--text-secondary); }
.cp-row .cp-hash { font-family: monospace; font-size: 10px; color: var(--text-tertiary); margin-left: auto; }
.cp-detail { padding: 8px 12px; background: var(--bg); border-radius: 4px; margin: 4px 0 6px 12px; font-size: 11px; color: var(--text-secondary); display: none; }
.cp-detail.show { display: block; }
.cp-detail .cp-inter-id { font-family: monospace; font-size: 10px; color: var(--text-tertiary); }

/* 锚点双栏布局（B5） */
.anchor-dual-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px; }
.anchor-req, .anchor-state { padding: 8px 10px; border-radius: var(--radius); font-size: 12px; }
.anchor-req { border: 1px solid #94A3B8; background: rgba(148,163,184,0.04); }
.anchor-state { border: 1px solid #10B981; background: rgba(16,185,129,0.04); }
.anchor-req h4, .anchor-state h4 { font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px; color: var(--text-tertiary); }
.anchor-req .ar-type, .anchor-state .ar-type { color: var(--accent); font-size: 11px; font-weight: 600; }
.anchor-req .ar-list, .anchor-state .ar-list { margin-top: 4px; font-size: 11px; color: var(--text-secondary); }
.anchor-req .ar-list .matched, .anchor-state .ar-list .matched { color: var(--s-done); font-weight: 600; }

/* 验证器结果（B6） */
.verifier-results { margin-top: 8px; }
.verifier-row { display: flex; align-items: center; gap: 6px; padding: 4px 0; font-size: 12px; }
.verifier-row .vr-name { min-width: 110px; color: var(--text); }
.verifier-row .vr-badge { font-size: 9px; padding: 2px 7px; border-radius: 8px; font-weight: 600; }
.verifier-row .vr-badge.intermediate { background: #DBEAFE; color: #1E40AF; }
.verifier-row .vr-badge.preStanceOutput { background: #F3E8FF; color: #6B21A8; }
.verifier-row .vr-badge.output { background: #FFEDD5; color: #C2410C; }
.verifier-row .vr-valid { color: var(--s-done); font-weight: 500; }
.verifier-row .vr-invalid { color: var(--s-failed); font-weight: 500; }
.verifier-row .vr-reason { color: var(--text-tertiary); font-size: 11px; margin-left: 6px; }

/* 实体 taskContext 标记（B7） */
.entity-card .task-relevance { font-size: 9px; padding: 1px 6px; border-radius: 8px; margin-left: 6px; font-weight: 600; }
.entity-card .task-relevance.relevant { background: #FFEDD5; color: #C2410C; }
.entity-card .task-relevance.irrelevant { background: #DBEAFE; color: #1E40AF; }
.entity-card .task-relevance.neutral { display: none; }
.entity-card .importance { font-size: 10px; color: var(--text-tertiary); margin-left: 6px; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<header>
  <div class="logo">
    <div class="logo-icon">S</div>
    <div>
      <h1>Sharon Dashboard</h1>
      <span class="subtitle">EFSM 状态锚点可视化</span>
    </div>
  </div>
  <span id="status"><span class="dot"></span><span class="text">连接中...</span></span>
  <span id="efsm-info"></span>
</header>
<div class="main">
  <div id="graph-panel">
    <div id="efsm-progress-bar">
      <span class="progress-text">🔄 Segment <span id="ep-current">0</span> / <span id="ep-total">0</span></span>
      <span class="progress-original-goal">原始目标: <span id="ep-goal"></span></span>
      <div class="progress-track"><div class="progress-fill" id="ep-fill"></div></div>
    </div>
    <svg id="graph-svg"></svg>
    <div id="graph-empty">
      <div class="spinner"></div>
      <div>等待 EFSM 规划...</div>
    </div>
    <div id="legend">
      <div class="item"><span class="swatch" style="background:var(--s-planned)"></span>已规划</div>
      <div class="item"><span class="swatch" style="background:var(--s-active)"></span>执行中</div>
      <div class="item"><span class="swatch" style="background:var(--s-done)"></span>完成</div>
      <div class="item"><span class="swatch" style="background:var(--s-failed)"></span>失败</div>
      <div class="item"><span class="swatch" style="background:var(--s-alternate)"></span>备用路径</div>
      <div class="item"><span class="swatch" style="background:#94A3B8"></span>requiredState 需求（主观约束）</div>
      <div class="item"><span class="swatch" style="background:#10B981"></span>entryState 状态（客观快照）</div>
    </div>
  </div>
  <div id="panel-divider"></div>
  <div id="detail-panel">
    <div class="tabs">
      <div class="tab active" data-tab="anchor">锚点详情</div>
      <div class="tab" data-tab="entities">数据实体<span class="count" id="entity-count"></span></div>
      <div class="tab" data-tab="planning">规划树<span class="count" id="planning-count"></span></div>
      <div class="tab" data-tab="timeline">时间线<span class="count" id="timeline-count"></span></div>
      <div class="tab" data-tab="stance">Stance<span class="count" id="stance-count"></span></div>
      <div class="tab" data-tab="execution-log">执行日志<span class="count" id="execution-log-count"></span></div>
      <div class="tab" data-tab="state-stack">状态栈<span class="count" id="state-stack-count"></span></div>
      <div class="tab" data-tab="checkpoints">检查点<span class="count" id="checkpoints-count"></span></div>
    </div>
    <div class="tab-content" id="tab-anchor"><div class="empty">点击图中节点查看详情</div></div>
    <div class="tab-content" id="tab-entities" style="display:none"><div class="empty">等待数据...</div></div>
    <div class="tab-content" id="tab-planning" style="display:none">
      <div class="planning-summary" id="planning-summary" style="display:none">
        <span class="stat">规划步骤: <strong id="ps-step-count">0</strong></span>
        <span class="stat">递归深度: <strong id="ps-max-depth">0</strong></span>
        <span class="stat">中间锚点: <strong id="ps-recurse-count">0</strong></span>
        <span class="stat">叶节点: <strong id="ps-leaf-count">0</strong></span>
        <div class="planning-toolbar">
          <button id="pt-toggle-skip" class="pt-toggle active" title="切换分割路径显示">分割路径</button>
          <span class="pt-zoom-info" id="pt-zoom-info">100%</span>
          <button id="pt-zoom-out" title="缩小">−</button>
          <button id="pt-zoom-in" title="放大">+</button>
          <button id="pt-zoom-reset" title="重置视角">重置</button>
        </div>
      </div>
      <div id="planning-svg-wrap"><div class="empty" id="planning-empty">等待规划事件...</div>
        <svg id="planning-svg" xmlns="http://www.w3.org/2000/svg" style="display:none">
          <defs>
            <marker id="pt-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#A0A0A0"/>
            </marker>
            <marker id="pt-arrow-recurse" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#D97757"/>
            </marker>
            <marker id="pt-arrow-executed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#5B9F8E"/>
            </marker>
            <marker id="pt-arrow-failed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#C75050"/>
            </marker>
            <marker id="pt-arrow-alternate" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#8B5CF6"/>
            </marker>
            <filter id="pt-active-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="3" result="blur"/>
              <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
            </filter>
          </defs>
        </svg>
      </div>
      <div id="pt-info-panel"><div class="pt-info-empty">点击规划树中的锚点查看详情</div></div>
    </div>
    <div class="tab-content" id="tab-timeline" style="display:none"><div class="empty">等待事件...</div></div>
    <div class="tab-content" id="tab-stance" style="display:none">
      <div id="stance-now-banner" class="stance-now-banner"><div class="empty">等待 system_stance 实体...</div></div>
      <div id="stance-content" class="stance-content"></div>
    </div>
    <div class="tab-content" id="tab-execution-log" style="display:none">
      <div class="efsm-progress-info" id="execution-log-empty" style="display:none"></div>
      <div id="execution-log-list"></div>
    </div>
    <div class="tab-content" id="tab-state-stack" style="display:none">
      <div class="efsm-progress-info" id="state-stack-empty" style="display:none"></div>
      <div id="state-stack-list"></div>
    </div>
    <div class="tab-content" id="tab-checkpoints" style="display:none">
      <div class="efsm-progress-info" id="checkpoints-empty" style="display:none"></div>
      <div id="checkpoints-list"></div>
    </div>
  </div>
</div>
<script>
// ===== 状态 =====
var anchors = {};
var edges = [];
var anchorOrder = [];
var entityList = [];
var timelineEntries = [];
var selectedAnchorId = null;
var activeAnchorId = null;
var selectedPtNodeId = null;
var ptTreeModel = null;
var planningSteps = [];
var planningTree = null;
var planningStack = [];
// v1.4 Part III：UI 与 Part II 能力对齐新增状态
var executionLogEntries = [];
var stateStackFrames = []; // { stateId, capturedAt, kind }
var topStateId = null;
var checkpointList = []; // { id, stepName, roundIndex, intermediateIds, contextHash, timestamp }
var lastEfsmProgress = null; // { currentIndex, totalCount, originalGoal }
var verifierDecisions = []; // { name, valid, reason, hitSource, outputType }
var lastStateLoaded = null; // { stateId, capturedAt, source, entityCount }
var activeLogStep = null; // 当前激活的 4 步字符串
var svg = document.getElementById('graph-svg');
var graphEmpty = document.getElementById('graph-empty');
var legend = document.getElementById('legend');
var panX = 0, panY = 0, scale = 1;
var isDragging = false, dragStartX = 0, dragStartY = 0;

var statusColors = {
  planned: { fill: '#FFFFFF', stroke: '#D4D4D4', text: '#6B6B6B' },
  active: { fill: '#D97757', stroke: '#B85A3E', text: '#FFFFFF' },
  done: { fill: '#5B9F8E', stroke: '#4A8074', text: '#FFFFFF' },
  failed: { fill: '#C75050', stroke: '#A04040', text: '#FFFFFF' },
  alternate: { fill: '#8B5CF6', stroke: '#6D28D9', text: '#FFFFFF' },
};

// ===== SVG 渲染 =====
function renderGraph() {
  var anchorIds = Object.keys(anchors);
  if (anchorIds.length === 0) return;

  graphEmpty.style.display = 'none';
  legend.classList.add('show');

  // 计算层次布局（BFS from start）
  var levels = computeLevels();
  var nodeW = 200, nodeH = 50;
  var hGap = 80, vGap = 20;
  var positions = {};

  for (var level = 0; level < levels.length; level++) {
    var nodesAtLevel = levels[level];
    var totalH = nodesAtLevel.length * nodeH + (nodesAtLevel.length - 1) * vGap;
    var startY = -totalH / 2;
    for (var i = 0; i < nodesAtLevel.length; i++) {
      var id = nodesAtLevel[i];
      positions[id] = {
        x: level * (nodeW + hGap),
        y: startY + i * (nodeH + vGap),
        w: nodeW,
        h: nodeH,
      };
    }
  }

  // 计算边界
  var maxX = 0, maxY = 0, minY = 0;
  for (var id in positions) {
    var p = positions[id];
    if (p.x + p.w > maxX) maxX = p.x + p.w;
    if (p.y + p.h > maxY) maxY = p.y + p.h;
    if (p.y < minY) minY = p.y;
  }

  // 构建 SVG
  var padding = 40;
  var width = maxX + padding * 2;
  var height = (maxY - minY) + padding * 2;
  var offsetX = padding;
  var offsetY = padding - minY;

  var html = '';
  html += '<defs>';
  html += '<marker id="arrowhead" markerWidth="8" markerHeight="6" refX="8" refY="3" orient="auto">';
  html += '<polygon points="0 0, 8 3, 0 6" fill="#D4D4D4" /></marker>';
  html += '<marker id="arrowhead-hl" markerWidth="8" markerHeight="6" refX="8" refY="3" orient="auto">';
  html += '<polygon points="0 0, 8 3, 0 6" fill="#D97757" /></marker>';
  html += '</defs>';

  // 绘制边
  for (var ei = 0; ei < edges.length; ei++) {
    var e = edges[ei];
    var from = positions[e.from];
    var to = positions[e.to];
    if (!from || !to) continue;

    var x1 = offsetX + from.x + from.w;
    var y1 = offsetY + from.y + from.h / 2;
    var x2 = offsetX + to.x;
    var y2 = offsetY + to.y + to.h / 2;
    var midX = (x1 + x2) / 2;

    var path = 'M ' + x1 + ' ' + y1 + ' C ' + midX + ' ' + y1 + ', ' + midX + ' ' + y2 + ', ' + x2 + ' ' + y2;
    var isHighlight = (e.from === selectedAnchorId || e.to === selectedAnchorId);
    var cls = 'edge-path' + (isHighlight ? ' highlight' : '');
    var marker = isHighlight ? 'url(#arrowhead-hl)' : 'url(#arrowhead)';
    html += '<path class="' + cls + '" d="' + path + '" marker-end="' + marker + '" />';

    // 边标签
    if (e.label) {
      var labelY = (y1 + y2) / 2;
      var labelText = e.label.length > 25 ? e.label.substring(0, 22) + '...' : e.label;
      html += '<text class="edge-label" x="' + midX + '" y="' + (labelY - 4) + '" text-anchor="middle">' + escXml(labelText) + '</text>';
    }
  }

  // 绘制节点
  for (var aid in anchors) {
    var a = anchors[aid];
    var pos = positions[aid];
    if (!pos) continue;
    var px = offsetX + pos.x;
    var py = offsetY + pos.y;
    var colors = statusColors[a.status] || statusColors.planned;
    var isSelected = aid === selectedAnchorId;
    var label = a.name || a.inputTypes.join(',') || a.id;
    if (label.length > 35) label = label.substring(0, 32) + '...';

    html += '<g class="node-group" data-anchor-id="' + escXml(aid) + '" transform="translate(' + px + ',' + py + ')">';
    html += '<rect class="node-rect' + (isSelected ? ' selected' : '') + '" width="' + pos.w + '" height="' + pos.h + '" rx="6" ry="6" fill="' + colors.fill + '" stroke="' + colors.stroke + '" stroke-width="1.5" />';
    // 文字截断
    var displayLabel = label;
    var charLimit = 28;
    if (displayLabel.length > charLimit) displayLabel = displayLabel.substring(0, charLimit - 1) + '\\u2026';
    html += '<text class="node-label" x="' + (pos.w / 2) + '" y="' + (pos.h / 2 + 4) + '" text-anchor="middle" fill="' + colors.text + '">' + escXml(displayLabel) + '</text>';
    html += '</g>';
  }

  // 应用 pan/zoom
  var transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
  svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  svg.style.transform = transform;
  svg.style.transformOrigin = '0 0';
  svg.innerHTML = html;

  // 绑定点击事件
  var groups = svg.querySelectorAll('.node-group');
  groups.forEach(function(g) {
    g.addEventListener('click', function(e) {
      e.stopPropagation();
      selectedAnchorId = g.getAttribute('data-anchor-id');
      renderGraph();
      renderAnchorDetail();
    });
  });
}

// 计算节点层次（BFS from start）
function computeLevels() {
  var startId = anchorOrder.length > 0 ? anchorOrder[0] : Object.keys(anchors)[0];
  if (!startId) return [];

  var levels = [];
  var visited = {};
  var queue = [{ id: startId, level: 0 }];
  visited[startId] = true;

  while (queue.length > 0) {
    var item = queue.shift();
    var level = item.level;
    if (!levels[level]) levels[level] = [];
    levels[level].push(item.id);

    for (var i = 0; i < edges.length; i++) {
      if (edges[i].from === item.id && !visited[edges[i].to]) {
        visited[edges[i].to] = true;
        queue.push({ id: edges[i].to, level: level + 1 });
      }
    }
  }

  // 处理未访问到的节点（如备用路径节点）
  for (var aid in anchors) {
    if (!visited[aid]) {
      var maxLevel = levels.length;
      if (!levels[maxLevel]) levels[maxLevel] = [];
      levels[maxLevel].push(aid);
    }
  }

  return levels;
}

// ===== Pan & Zoom =====
svg.addEventListener('mousedown', function(e) {
  if (e.target.tagName === 'rect' || e.target.tagName === 'text' || e.target.tagName === 'tspan') return;
  isDragging = true;
  dragStartX = e.clientX - panX;
  dragStartY = e.clientY - panY;
});
document.addEventListener('mousemove', function(e) {
  if (!isDragging) return;
  panX = e.clientX - dragStartX;
  panY = e.clientY - dragStartY;
  svg.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
});
document.addEventListener('mouseup', function() { isDragging = false; });
svg.addEventListener('wheel', function(e) {
  e.preventDefault();
  var delta = e.deltaY > 0 ? 0.9 : 1.1;
  scale *= delta;
  scale = Math.max(0.3, Math.min(3, scale));
  svg.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
});

// ===== 规划树 Pan & Zoom =====
var ptPanX = 0, ptPanY = 0, ptScale = 1;
var ptIsDragging = false, ptDragStartX = 0, ptDragStartY = 0;
var ptUserInteracted = false;  // 用户手动 pan/zoom 后置 true，避免后续渲染自动 fit
var ptShowSkip = false; // 是否显示分割路径（skip 边 + baseline），默认隐藏以保持主链清晰
var ptSvg = document.getElementById('planning-svg');
var ptWrap = document.getElementById('planning-svg-wrap');
var ptZoomInfo = document.getElementById('pt-zoom-info');

function applyPtTransform() {
  ptSvg.style.transform = 'translate(' + ptPanX + 'px,' + ptPanY + 'px) scale(' + ptScale + ')';
  ptZoomInfo.textContent = Math.round(ptScale * 100) + '%';
}
function resetPtView() {
  ptPanX = 0; ptPanY = 0; ptScale = 1;
  applyPtTransform();
}
function ptZoom(factor, anchorX, anchorY) {
  ptUserInteracted = true;
  // 以锚点为中心缩放（anchorX, anchorY 是 wrap 内的屏幕坐标）
  var wrapRect = ptWrap.getBoundingClientRect();
  var ax = (anchorX !== undefined) ? (anchorX - wrapRect.left) : (wrapRect.width / 2);
  var ay = (anchorY !== undefined) ? (anchorY - wrapRect.top) : (wrapRect.height / 2);
  var newScale = Math.max(0.15, Math.min(3, ptScale * factor));
  // 调整 pan 保持锚点视觉位置不变
  var ratio = newScale / ptScale;
  ptPanX = ax - (ax - ptPanX) * ratio;
  ptPanY = ay - (ay - ptPanY) * ratio;
  ptScale = newScale;
  applyPtTransform();
}
function ptFitToView() {
  // 自适应缩放，让 viewBox 完整显示在 wrap 内（带 8% 余量）
  var vb = ptSvg.getAttribute('viewBox');
  if (!vb) { resetPtView(); return; }
  var parts = vb.split(' ').map(Number);
  var vbW = parts[2], vbH = parts[3];
  var wrapRect = ptWrap.getBoundingClientRect();
  var availW = wrapRect.width - 32;  // 减去 padding
  var availH = wrapRect.height - 32;
  if (availW <= 0 || availH <= 0) { resetPtView(); return; }
  var fit = Math.min(availW / vbW, availH / vbH) * 0.92;
  ptScale = Math.max(0.15, Math.min(3, fit));
  // 居中
  ptPanX = (wrapRect.width - vbW * ptScale) / 2;
  ptPanY = (wrapRect.height - vbH * ptScale) / 2;
  applyPtTransform();
}

ptWrap.addEventListener('mousedown', function(e) {
  // 只对非节点点击触发拖拽
  if (e.target.closest('.pt-node')) return;
  if (e.button !== 0) return;
  ptIsDragging = true;
  ptUserInteracted = true;
  ptDragStartX = e.clientX - ptPanX;
  ptDragStartY = e.clientY - ptPanY;
  ptWrap.classList.add('dragging');
  e.preventDefault();
});
document.addEventListener('mousemove', function(e) {
  if (!ptIsDragging) return;
  ptPanX = e.clientX - ptDragStartX;
  ptPanY = e.clientY - ptDragStartY;
  applyPtTransform();
});
document.addEventListener('mouseup', function() {
  if (ptIsDragging) {
    ptIsDragging = false;
    ptWrap.classList.remove('dragging');
  }
});
ptWrap.addEventListener('wheel', function(e) {
  e.preventDefault();
  var factor = e.deltaY > 0 ? 0.9 : 1.1;
  ptZoom(factor, e.clientX, e.clientY);
}, { passive: false });

// 工具栏按钮
document.getElementById('pt-zoom-in').addEventListener('click', function() { ptZoom(1.2); });
document.getElementById('pt-zoom-out').addEventListener('click', function() { ptZoom(0.83); });
document.getElementById('pt-zoom-reset').addEventListener('click', ptFitToView);
document.getElementById('pt-toggle-skip').addEventListener('click', function() {
  ptShowSkip = !ptShowSkip;
  this.classList.toggle('active', ptShowSkip);
  document.body.classList.toggle('pt-skip-hidden', !ptShowSkip);
});
applyPtTransform();

// wrap 尺寸变化时（如窗口大小变化、分隔条拖动）若未交互则自动 fit
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(function() {
    if (!ptUserInteracted && document.getElementById('tab-planning').style.display !== 'none') {
      ptFitToView();
    }
  }).observe(ptWrap);
}

// ===== Tab 切换 =====
document.querySelectorAll('.tab').forEach(function(tab) {
  tab.addEventListener('click', function() {
    document.querySelectorAll('.tab').forEach(function(t) { t.classList.remove('active'); });
    tab.classList.add('active');
    document.querySelectorAll('.tab-content').forEach(function(c) { c.style.display = 'none'; });
    document.getElementById('tab-' + tab.dataset.tab).style.display = '';
    // 切到规划树标签时，若 wrap 尺寸可用且未交互过，重新 fit
    if (tab.dataset.tab === 'planning' && typeof ptFitToView === 'function' && !ptUserInteracted) {
      setTimeout(ptFitToView, 30);  // 等布局稳定
    }
    // 切到 Stance 标签时强制重新渲染（可能是在 system_stance 更新前点击的）
    if (tab.dataset.tab === 'stance' && typeof renderStance === 'function') {
      renderStance();
    }
  });
});

// ===== 可拖拽分隔条 =====
var divider = document.getElementById('panel-divider');
var detailPanel = document.getElementById('detail-panel');
var isResizing = false;
divider.addEventListener('mousedown', function(e) {
  isResizing = true;
  divider.classList.add('dragging');
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'col-resize';
  e.preventDefault();
});
document.addEventListener('mousemove', function(e) {
  if (!isResizing) return;
  var mainEl = document.querySelector('.main');
  var rect = mainEl.getBoundingClientRect();
  var detailWidth = rect.right - e.clientX;
  if (detailWidth < 280) detailWidth = 280;
  if (detailWidth > rect.width - 250) detailWidth = rect.width - 250;
  detailPanel.style.width = detailWidth + 'px';
});
document.addEventListener('mouseup', function() {
  if (isResizing) {
    isResizing = false;
    divider.classList.remove('dragging');
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  }
});

// ===== SSE =====
var evtSource = new EventSource('/events');
var statusEl = document.getElementById('status');
evtSource.onopen = function() {
  statusEl.classList.add('connected');
  statusEl.querySelector('.text').textContent = '已连接';
};
evtSource.onerror = function() {
  statusEl.classList.remove('connected');
  statusEl.querySelector('.text').textContent = '重连中...';
};
evtSource.onmessage = function(event) {
  try {
    var agentEvent = JSON.parse(event.data);
    handleEvent(agentEvent);
  } catch(e) {}
};

// ===== 事件处理 =====
function handleEvent(agentEvent) {
  var d = agentEvent.data;
  switch(agentEvent.type) {
    case 'efsm_graph': handleEFSMGraph(d); break;
    case 'flow_step': handleFlowStep(agentEvent); break;
    case 'tool_call': handleToolCall(d, agentEvent.timestamp); break;
    case 'tool_result': handleToolResult(d, agentEvent.timestamp); break;
    // v1.4 Part III：UI 与 Part II 能力对齐
    case 'execution_log_entry': handleExecutionLogEntry(d); break;
    case 'state_stack_update': handleStateStackUpdate(d); break;
    case 'checkpoint_created': handleCheckpointCreated(d); break;
    case 'efsm_progress': handleEfsmProgress(d); break;
    case 'verifier_decision': handleVerifierDecision(d); break;
    case 'last_state_loaded': handleLastStateLoaded(d); break;
  }
  updateCounts();
}

// v1.4 Part III：execution_log_entry 处理
function handleExecutionLogEntry(d) {
  if (!d || !d.entry) return;
  executionLogEntries.push(d.entry);
  // 同步记录当前激活 step
  if (d.entry.step) activeLogStep = d.entry.step;
  renderExecutionLog();
}

// v1.4 Part III：state_stack_update 处理
function handleStateStackUpdate(d) {
  if (!d) return;
  if (d.kind === 'push' && d.stateId) {
    stateStackFrames.push({ stateId: d.stateId, capturedAt: d.capturedAt, kind: 'push' });
    topStateId = d.topStateId || d.stateId;
  } else if (d.kind === 'pop') {
    stateStackFrames.push({ stateId: d.stateId, kind: 'pop' });
    if (stateStackFrames.length > 0) {
      // 移除最顶层 push 帧
      for (var i = stateStackFrames.length - 1; i >= 0; i--) {
        if (stateStackFrames[i].kind === 'push') {
          stateStackFrames.splice(i, 1);
          break;
        }
      }
    }
    topStateId = d.topStateId || null;
  } else if (d.kind === 'overflow_evict') {
    stateStackFrames.push({ stateId: d.stateId, kind: 'overflow_evict' });
    // 移除最底层 push 帧
    for (var i = 0; i < stateStackFrames.length; i++) {
      if (stateStackFrames[i].kind === 'push') {
        stateStackFrames.splice(i, 1);
        break;
      }
    }
  }
  renderStateStack();
}

// v1.4 Part III：checkpoint_created 处理
function handleCheckpointCreated(d) {
  if (!d || !d.checkpoint) return;
  checkpointList.push(d.checkpoint);
  renderCheckpoints();
}

// v1.4 Part III：efsm_progress 处理
function handleEfsmProgress(d) {
  if (!d) return;
  lastEfsmProgress = d;
  var bar = document.getElementById('efsm-progress-bar');
  if (!bar) return;
  if (d.totalCount <= 0) {
    bar.classList.remove('show');
    return;
  }
  bar.classList.add('show');
  document.getElementById('ep-current').textContent = String(d.currentIndex + 1);
  document.getElementById('ep-total').textContent = String(d.totalCount);
  document.getElementById('ep-goal').textContent = d.originalGoal || '(无)';
  var pct = Math.max(0, Math.min(100, (d.currentIndex + 1) / d.totalCount * 100));
  var fill = document.getElementById('ep-fill');
  fill.style.width = pct + '%';
  // 黄→绿渐变 (按比例 0-100%)
  var r = Math.round(217 + (91 - 217) * (pct / 100));
  var g = Math.round(119 + (159 - 119) * (pct / 100));
  var b = Math.round(87 + (142 - 87) * (pct / 100));
  fill.style.background = 'rgb(' + r + ',' + g + ',' + b + ')';
}

// v1.4 Part III：verifier_decision 处理
function handleVerifierDecision(d) {
  if (!d) return;
  verifierDecisions.push(d);
  renderVerifierResults();
}

// v1.4 Part III：last_state_loaded 处理
function handleLastStateLoaded(d) {
  if (!d) return;
  lastStateLoaded = d;
  // 提示可以加到 timeline
  timelineEntries.push({
    type: 'flow', icon: '♻\ufe0f', color: '#5B9F8E',
    tag: '<span class="tag phase">跨任务衔接</span>',
    title: '已加载上次任务状态 (stateId=' + d.stateId + ')',
    desc: 'entityCount=' + d.entityCount + ' source=' + d.source,
    ts: new Date(d.capturedAt).toLocaleTimeString('zh-CN', { hour12: false }),
  });
  renderTimeline();
}

function handleEFSMGraph(d) {
  if (d.kind === 'planned' && d.efsm) {
    anchors = {};
    edges = [];
    anchorOrder = [];

    d.efsm.anchors.forEach(function(a) {
      anchors[a.id] = { anchor: a, status: 'planned', verification: null,
        name: a.name, inputTypes: a.inputTypes || [] };
      anchorOrder.push(a.id);
    });
    d.efsm.transitions.forEach(function(t) {
      var label = '';
      if (t.availableTools && t.availableTools.length > 0 && t.availableTools[0] !== '[\\u5168\\u90e8]') {
        label = t.availableTools.join(', ');
      }
      edges.push({ from: t.from, to: t.to, label: label, tools: t.availableTools, maxRounds: t.maxRounds, verifiers: t.verifiers,
        inputType: t.inputType, inputDescription: t.inputDescription, outputType: t.outputType, outputDescription: t.outputDescription });
    });

    document.getElementById('efsm-info').textContent = d.efsm.anchors.length + ' \\u951a\\u70b9 \\u00b7 ' + d.efsm.transitions.length + ' \\u8f6c\\u6362';
    renderGraph();
    // 规划树：将 EFSM 锚点分配到规划树叶节点
    assignAnchorsToTreeLeaves(d.efsm.anchors);
    renderPlanningTree();
  }

  if (d.kind === 'anchor_status' && d.anchorId && anchors[d.anchorId]) {
    anchors[d.anchorId].status = d.anchorStatus;
    if (d.anchorStatus === 'active') {
      activeAnchorId = d.anchorId;
      if (!selectedAnchorId) { selectedAnchorId = d.anchorId; renderAnchorDetail(); }
    }
    renderGraph();
    renderPlanningTree();
    if (selectedAnchorId === d.anchorId) renderAnchorDetail();
  }

  if (d.kind === 'verification' && d.anchorId && anchors[d.anchorId]) {
    anchors[d.anchorId].verification = d.verificationResult;
    if (selectedAnchorId === d.anchorId) renderAnchorDetail();
  }

  if (d.kind === 'entity_update' && d.entity) {
    var existing = entityList.findIndex(function(e) { return e.id === d.entity.id; });
    if (existing >= 0) entityList[existing] = d.entity;
    else entityList.push(d.entity);
    renderEntities();
    // v1.4 spec time-aware-stance：system_stance 实体更新时同步渲染 Stance Tab
    if (d.entity.type === 'system_stance') renderStance();
  }

  if (d.kind === 'planning_step' && d.planningStep) {
    handlePlanningStep(d.planningStep);
  }
}

function handleFlowStep(agentEvent) {
  var d = agentEvent.data;
  var icons = { start: '\\u25cb', progress: '\\u25cf', done: '\\u2713', failed: '\\u2717', rollback: '\\u21b6', alternate: '\\u21aa' };
  var colors = { start: '#F59E0B', progress: '#D97757', done: '#5B9F8E', failed: '#C75050', rollback: '#C75050', alternate: '#8B5CF6' };
  var icon = icons[d.status] || '\\u00b7';
  var color = colors[d.status] || '#999';
  var tag = '';
  if (d.concept) tag = '<span class="tag concept">\\u7406\\u5ff5' + d.concept + '</span>';
  else if (d.step) tag = '<span class="tag step">\\u6b65\\u9aa4' + d.step + '/6</span>';
  else tag = '<span class="tag phase">\\u9636\\u6bb5</span>';
  var ts = agentEvent.timestamp ? new Date(agentEvent.timestamp).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  timelineEntries.push({ type: 'flow', icon: icon, color: color, tag: tag, title: d.title, desc: d.description, context: d.context, ts: ts });
  renderTimeline();
}

function handleToolCall(d, timestamp) {
  var ts = timestamp ? new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  var args = '';
  try { args = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments); } catch(e) { args = String(d.arguments); }
  if (args.length > 200) args = args.substring(0, 197) + '...';
  timelineEntries.push({ type: 'tool_call', icon: '\\u2699', color: '#8B5CF6', tag: '<span class="tag tool">\\u5de5\\u5177\\u8c03\\u7528</span>', title: d.name, desc: '', toolArgs: args, ts: ts });
  renderTimeline();
}

function handleToolResult(d, timestamp) {
  var ts = timestamp ? new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  var result = d.result || '';
  if (result.length > 300) result = result.substring(0, 297) + '...';
  timelineEntries.push({ type: 'tool_result', icon: d.success ? '\\u2713' : '\\u2717', color: d.success ? '#5B9F8E' : '#C75050', tag: '<span class="tag tool-result">\\u5de5\\u5177\\u7ed3\\u679c</span>', title: d.name, desc: '', toolResult: result, success: d.success, ts: ts });
  renderTimeline();
}

function updateCounts() {
  var ec = document.getElementById('entity-count');
  var tc = document.getElementById('timeline-count');
  var pc = document.getElementById('planning-count');
  var elc = document.getElementById('execution-log-count');
  var ssc = document.getElementById('state-stack-count');
  var cpc = document.getElementById('checkpoints-count');
  if (entityList.length > 0) ec.textContent = '(' + entityList.length + ')';
  if (timelineEntries.length > 0) tc.textContent = '(' + timelineEntries.length + ')';
  if (planningSteps.length > 0) pc.textContent = '(' + planningSteps.length + ')';
  if (executionLogEntries.length > 0) elc.textContent = '(' + executionLogEntries.length + ')';
  if (stateStackFrames.length > 0) ssc.textContent = '(' + stateStackFrames.length + ')';
  if (checkpointList.length > 0) cpc.textContent = '(' + checkpointList.length + ')';
}

// ===== v1.4 Part III：B1/B2/B3/B5/B6/B7 渲染函数 =====

// B1: ExecutionLog 渲染
function renderExecutionLog() {
  var listEl = document.getElementById('execution-log-list');
  var emptyEl = document.getElementById('execution-log-empty');
  if (!listEl) return;
  if (executionLogEntries.length === 0) {
    if (emptyEl) { emptyEl.style.display = ''; emptyEl.textContent = '等待执行日志...'; }
    listEl.innerHTML = '';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  var html = '';
  executionLogEntries.forEach(function(entry, i) {
    var isActive = entry.step === activeLogStep;
    var stepLabel = entry.step || '?';
    var stepClass = (entry.step || '').replace(/[^a-z-]/g, '');
    var time = new Date(entry.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    var dur = entry.durationMs !== undefined ? (entry.durationMs + 'ms') : '';
    var tool = entry.toolName ? ('tool:' + entry.toolName) : '';
    var round = entry.roundIndex !== undefined ? ('round:' + (entry.roundIndex + 1)) : '';
    html += '<div class="el-entry' + (isActive ? ' active' : '') + '">';
    html += '<span class="el-step ' + escXml(stepClass) + '">' + escXml(stepLabel) + '</span>';
    if (tool) html += '<span class="el-tool">' + escXml(tool) + '</span>';
    if (round) html += '<span class="el-round">' + escXml(round) + '</span>';
    if (dur) html += '<span class="el-duration">' + escXml(dur) + '</span>';
    html += '<span class="el-time">' + escXml(time) + '</span>';
    html += '</div>';
  });
  listEl.innerHTML = html;
  listEl.scrollTop = listEl.scrollHeight;
}

// B2: StateStack 渲染
function renderStateStack() {
  var listEl = document.getElementById('state-stack-list');
  var emptyEl = document.getElementById('state-stack-empty');
  if (!listEl) return;
  // 只保留 push 帧（不重复显示 pop/evict 操作）
  var pushFrames = stateStackFrames.filter(function(f) { return f.kind === 'push'; });
  if (pushFrames.length === 0) {
    if (emptyEl) { emptyEl.style.display = ''; emptyEl.textContent = '等待状态栈事件...'; }
    listEl.innerHTML = '';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  var html = '<div class="ss-stack-meta">';
  html += '<span>栈深: <strong>' + pushFrames.length + '</strong></span>';
  if (topStateId) html += '<span>栈顶: <strong>' + escXml(topStateId.slice(0, 12)) + '</strong></span>';
  html += '</div>';
  // 从栈顶到栈底展示
  for (var i = pushFrames.length - 1; i >= 0; i--) {
    var f = pushFrames[i];
    var isTop = (i === pushFrames.length - 1);
    var time = f.capturedAt ? new Date(f.capturedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    html += '<div class="ss-frame' + (isTop ? ' top' : '') + '">';
    html += '<span class="ss-depth">' + (i + 1) + '</span>';
    html += '<span class="ss-id">' + escXml(f.stateId || '?') + '</span>';
    if (isTop) html += '<span class="ss-tag top">TOP</span>';
    html += '<span class="ss-time">' + escXml(time) + '</span>';
    html += '</div>';
  }
  // 显示最近的 pop/evict 操作
  var recentPops = stateStackFrames.filter(function(f) { return f.kind === 'pop' || f.kind === 'overflow_evict'; }).slice(-3);
  if (recentPops.length > 0) {
    html += '<div class="ss-stack-meta" style="margin-top:12px">';
    html += '<span>最近弹出/驱逐: ' + recentPops.map(function(f) { return f.kind + ' ' + (f.stateId ? f.stateId.slice(0, 12) : '?'); }).join(', ') + '</span>';
    html += '</div>';
  }
  listEl.innerHTML = html;
}

// B3: Checkpoints 渲染
function renderCheckpoints() {
  var listEl = document.getElementById('checkpoints-list');
  var emptyEl = document.getElementById('checkpoints-empty');
  if (!listEl) return;
  if (checkpointList.length === 0) {
    if (emptyEl) { emptyEl.style.display = ''; emptyEl.textContent = '等待检查点事件...'; }
    listEl.innerHTML = '';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';
  // 按 roundIndex 排序
  var sorted = checkpointList.slice().sort(function(a, b) { return a.roundIndex - b.roundIndex; });
  var html = '';
  sorted.forEach(function(cp, i) {
    var time = new Date(cp.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    html += '<div class="cp-row" data-cp-index="' + i + '">';
    html += '<span class="cp-step">' + escXml(cp.stepName || '?') + '</span>';
    html += '<span class="cp-round">round ' + (cp.roundIndex + 1) + '</span>';
    html += '<span class="cp-count">' + (cp.intermediateIds ? cp.intermediateIds.length : 0) + ' intermediates</span>';
    html += '<span class="cp-hash">' + escXml((cp.contextHash || '').slice(0, 8)) + '</span>';
    html += '<span class="cp-hash" style="margin-left:6px">' + escXml(time) + '</span>';
    html += '</div>';
    // 详情行（默认隐藏）
    var detailHtml = '<div class="cp-detail" data-cp-detail="' + i + '">';
    detailHtml += '<div style="font-size:11px;color:var(--text-tertiary);margin-bottom:4px">intermediateIds:</div>';
    if (cp.intermediateIds && cp.intermediateIds.length > 0) {
      cp.intermediateIds.forEach(function(id) {
        detailHtml += '<div class="cp-inter-id">' + escXml(id) + '</div>';
      });
    } else {
      detailHtml += '<div class="cp-inter-id">(none)</div>';
    }
    detailHtml += '</div>';
    html += detailHtml;
  });
  listEl.innerHTML = html;
  // 绑定点击展开
  listEl.querySelectorAll('.cp-row').forEach(function(row) {
    row.addEventListener('click', function() {
      var idx = row.getAttribute('data-cp-index');
      var detail = listEl.querySelector('[data-cp-detail="' + idx + '"]');
      if (detail) detail.classList.toggle('show');
    });
  });
}

// B6: Verifier Results 渲染（在锚点详情 tab 内）
function renderVerifierResults() {
  if (verifierDecisions.length === 0) return;
  var anchorEl = document.getElementById('tab-anchor');
  if (!anchorEl) return;
  // 找到或创建 verifier-results 区块
  var section = anchorEl.querySelector('.verifier-results');
  if (!section) {
    section = document.createElement('div');
    section.className = 'verifier-results section';
    var h3 = document.createElement('h3');
    h3.textContent = '验证器决策';
    section.appendChild(h3);
    anchorEl.appendChild(section);
  }
  var html = '';
  verifierDecisions.forEach(function(v) {
    var src = v.hitSource || 'output';
    var validClass = v.valid ? 'vr-valid' : 'vr-invalid';
    var validText = v.valid ? '✓ 通过' : '✗ 失败';
    html += '<div class="verifier-row">';
    html += '<span class="vr-name">' + escXml(v.name) + '</span>';
    html += '<span class="vr-badge ' + escXml(src) + '">' + escXml(src) + '</span>';
    html += '<span class="' + validClass + '">' + validText + '</span>';
    if (v.outputType) html += '<span style="color:var(--text-tertiary);font-size:11px">type=' + escXml(v.outputType) + '</span>';
    if (!v.valid && v.reason) html += '<span class="vr-reason">' + escXml(v.reason) + '</span>';
    html += '</div>';
  });
  section.innerHTML = '<h3>验证器决策</h3>' + html;
}

// ===== 渲染 =====
function renderAnchorDetail() {
  var el = document.getElementById('tab-anchor');
  if (!selectedAnchorId || !anchors[selectedAnchorId]) {
    el.innerHTML = '<div class="empty">\\u70b9\\u51fb\\u56fe\\u4e2d\\u8282\\u70b9\\u67e5\\u770b\\u8be6\\u60c5</div>';
    return;
  }
  var info = anchors[selectedAnchorId];
  var a = info.anchor;
  var html = '<div class="section"><h3>\\u951a\\u70b9\\u4fe1\\u606f</h3>';
  html += '<div class="row"><span class="label">ID</span><span class="value" style="font-family:monospace;font-size:12px">' + escXml(a.id) + '</span></div>';
  html += '<div class="row"><span class="label">\\u540d\\u79f0</span><span class="value">' + escXml(a.name || '(\\u672a\\u547d\\u540d)') + '</span></div>';
  html += '<div class="row"><span class="label">\\u72b6\\u6001</span><span class="value"><span class="badge ' + info.status + '">' + info.status + '</span></span></div>';
  html += '</div>';

  // v1.4 Part III (B5)：双栏布局 requiredState vs entryState
  if (a.inputTypes && a.inputTypes.length > 0) {
    // 收集当前已存在的实体（entryState 实际状态）
    var inputTypeSet = {};
    a.inputTypes.forEach(function(t) { inputTypeSet[t] = true; });
    var actualEntities = entityList.filter(function(e) { return inputTypeSet[e.type]; });

    html += '<div class="section"><h3>\\u72b6\\u6001 vs \\u9700\\u6c42\\uff08\\u951a\\u70b9\\u53cc\\u680f\\uff09</h3>';
    html += '<div class="anchor-dual-col">';
    // 左栏：requiredState 需求
    html += '<div class="anchor-req">';
    html += '<h4>requiredState \\u9700\\u6c42\\uff08\\u4e3b\\u89c2\\u7ea6\\u675f\\uff09</h4>';
    a.inputTypes.forEach(function(t, i) {
      var desc = a.inputDescriptions ? (a.inputDescriptions[i] || '') : '';
      var hasMatch = actualEntities.some(function(e) { return e.type === t; });
      html += '<div class="ar-type' + (hasMatch ? ' matched' : '') + '">' + escXml(t) + '</div>';
      html += '<div class="ar-list">';
      if (hasMatch) {
        actualEntities.filter(function(e) { return e.type === t; }).forEach(function(e) {
          html += '<div class="matched">\\u2713 ' + escXml(e.summary || e.id).substring(0, 60) + '</div>';
        });
      } else {
        html += '<div>(' + escXml(desc || '\\u672a\\u63d0\\u4f9b') + ')</div>';
      }
      html += '</div>';
    });
    html += '</div>';
    // 右栏：entryState 实际状态
    html += '<div class="anchor-state">';
    html += '<h4>entryState \\u72b6\\u6001\\uff08\\u5ba2\\u89c2\\u5feb\\u7167\\uff09</h4>';
    if (actualEntities.length > 0) {
      actualEntities.forEach(function(e) {
        var isRequired = inputTypeSet[e.type];
        html += '<div class="ar-type' + (isRequired ? ' matched' : '') + '">' + escXml(e.type) + '</div>';
        html += '<div class="ar-list">';
        html += '<div' + (isRequired ? ' class="matched"' : '') + '>' + escXml(e.summary || e.id).substring(0, 60) + '</div>';
        html += '</div>';
      });
    } else {
      html += '<div class="ar-list" style="color:var(--text-tertiary)">(\\u5c1a\\u672a\\u6355\\u83b7\\u5b9e\\u4f53\\uff0c\\u951a\\u70b9\\u672a\\u5230\\u8fbe)</div>';
    }
    html += '</div>';
    html += '</div>'; // anchor-dual-col
    html += '</div>';
  }

  // 理念 14：Anchor 无 outputEntity，输出实体属于 Transition（路径）
  // 查找与该锚点相关的 transition 信息（输入/输出实体、可用工具、验证器、最大轮数）
  var relatedEdges = edges.filter(function(e) { return e.from === selectedAnchorId || e.to === selectedAnchorId; });
  if (relatedEdges.length > 0) {
    html += '<div class="section"><h3>\\u8f6c\\u6362\\u4fe1\\u606f</h3>';
    relatedEdges.forEach(function(e) {
      var isIncoming = e.to === selectedAnchorId;
      var dir = isIncoming ? '\\u2190 ' + e.from : e.to + ' \\u2192';
      html += '<div class="row"><span class="label">' + (isIncoming ? '\\u5165\\u8fb9' : '\\u51fa\\u8fb9') + '</span><span class="value" style="font-family:monospace;font-size:11px">' + escXml(dir) + '</span></div>';
      // 理念 14：Transition 拥有 inputEntity 和 outputEntity
      if (e.inputType) {
        html += '<div class="row"><span class="label">\\u8f93\\u5165\\u5b9e\\u4f53</span><span class="value">' + escXml(e.inputType) + (e.inputDescription ? ' (' + escXml(e.inputDescription) + ')' : '') + '</span></div>';
      }
      if (e.outputType) {
        html += '<div class="row"><span class="label">\\u8f93\\u51fa\\u5b9e\\u4f53</span><span class="value">' + escXml(e.outputType) + (e.outputDescription ? ' (' + escXml(e.outputDescription) + ')' : '') + '</span></div>';
      }
      if (e.tools && e.tools.length > 0) {
        html += '<div class="row"><span class="label">\\u53ef\\u7528\\u5de5\\u5177</span><span class="value">' + escXml(e.tools.join(', ')) + '</span></div>';
      }
      if (e.maxRounds) {
        html += '<div class="row"><span class="label">\\u6700\\u5927\\u8f6e\\u6570</span><span class="value">' + e.maxRounds + '</span></div>';
      }
      if (e.verifiers && e.verifiers.length > 0) {
        html += '<div class="row"><span class="label">\\u9a8c\\u8bc1\\u5668</span><span class="value">' + escXml(e.verifiers.join(', ')) + '</span></div>';
      }
    });
    html += '</div>';
  }

  if (info.verification) {
    html += '<div class="section"><h3>\\u9a8c\\u8bc1\\u7ed3\\u679c</h3>';
    var valid = info.verification.valid;
    html += '<div class="row"><span class="label">\\u7ed3\\u679c</span><span class="value" style="color:' + (valid ? '#5B9F8E' : '#C75050') + ';font-weight:500">' + (valid ? '\\u2713 \\u901a\\u8fc7' : '\\u2717 \\u5931\\u8d25') + '</span></div>';
    if (!valid && info.verification.reason) {
      html += '<div class="row"><span class="label">\\u539f\\u56e0</span><span class="value">' + escXml(info.verification.reason) + '</span></div>';
    }
    html += '</div>';
  }
  el.innerHTML = html;
}

function renderEntities() {
  var el = document.getElementById('tab-entities');
  if (entityList.length === 0) { el.innerHTML = '<div class="empty">\\u7b49\\u5f85\\u6570\\u636e...</div>'; return; }
  var html = '';
  // v1.4 Part III (B7)：按 importance 降序排列
  var sorted = entityList.slice().sort(function(a, b) {
    var ai = (a.importance !== undefined) ? a.importance : 0.5;
    var bi = (b.importance !== undefined) ? b.importance : 0.5;
    return bi - ai;
  });
  var byType = {};
  sorted.forEach(function(e) { if (!byType[e.type]) byType[e.type] = []; byType[e.type].push(e); });
  Object.keys(byType).forEach(function(type) {
    html += '<div class="section"><h3>' + escXml(type) + ' (' + byType[type].length + ')</h3>';
    byType[type].forEach(function(e) {
      var prov = e.provenance || {};
      // v1.4 Part III (B7)：taskContext 角标
      // importance 0-1：>0.7 视为"任务相关"(🔥)，<0.3 视为"任务无关"(❄️)，其余无角标
      var imp = (e.importance !== undefined) ? e.importance : 0.5;
      var relevanceBadge = '';
      if (imp > 0.7) {
        relevanceBadge = '<span class="task-relevance relevant">\\ud83d\\udd25 \\u4efb\\u52a1\\u76f8\\u5173</span>';
      } else if (imp < 0.3) {
        relevanceBadge = '<span class="task-relevance irrelevant">\\u2744\\ufe0f \\u4efb\\u52a1\\u65e0\\u5173</span>';
      }
      html += '<div class="entity-card">';
      html += '<span class="type">' + escXml(e.type) + '</span>';
      if (e.verified) html += '<span class="verified">\\u2713</span>';
      html += relevanceBadge;
      if (e.importance !== undefined) html += '<span class="importance">imp=' + e.importance.toFixed(2) + '</span>';
      html += '<div class="summary">' + escXml(e.summary || '(\\u65e0\\u6458\\u8981)').substring(0, 120) + '</div>';
      html += '<div class="prov">' + (prov.tool ? '\\u5de5\\u5177: ' + escXml(prov.tool) : '') + (prov.llm ? ' \\u00b7 LLM' : '') + (prov.anchorId ? ' \\u00b7 ' + escXml(prov.anchorId) : '') + '</div>';
      html += '</div>';
    });
    html += '</div>';
  });
  el.innerHTML = html;
}

// v1.4 spec time-aware-stance：渲染 Stance Tab
// 专门展示 system_stance 实体的当前内容（含 currentTime / environment / baseline 字段）
var stanceHistory = []; // { ts, currentTimeHuman, tone, summary }
function renderStance() {
  var banner = document.getElementById('stance-now-banner');
  var contentEl = document.getElementById('stance-content');
  var stance = entityList.find(function(e) { return e.type === 'system_stance'; });
  if (!stance) {
    banner.innerHTML = '<div class="empty">等待 system_stance 实体...</div>';
    contentEl.innerHTML = '';
    document.getElementById('stance-count').textContent = '(0)';
    return;
  }
  var c = stance.content;
  if (typeof c === 'string') c = { text: c };

  // 1) Top banner（高亮当前时间）
  var bannerHtml = '<div class="stance-now-label">Current Time (system_stance)</div>';
  if (c.currentTimeHuman) {
    bannerHtml += '<div><span class="stance-now-time">' + escXml(c.currentTimeHuman) + '</span>';
    if (c.timezone) bannerHtml += '<span class="stance-now-tz">' + escXml(c.timezone) + '</span>';
    bannerHtml += '</div>';
  }
  if (c.currentTime) {
    bannerHtml += '<div class="stance-now-meta">ISO: ' + escXml(c.currentTime) + '</div>';
  }
  // v1.4 spec time-aware-stance：时段 + tone banner
  if (c.timeOfDay) {
    var toneBadge = c.toneAutoInferred === true
      ? '<span class="stance-tone-badge auto">auto</span>'
      : '<span class="stance-tone-badge user">user-set</span>';
    bannerHtml += '<div class="stance-now-meta">时段: <strong>' + escXml(c.timeOfDay) + '</strong>';
    if (c.suggestedTone) {
      bannerHtml += ' → 推荐 tone: <strong>' + escXml(c.suggestedTone) + '</strong> ' + toneBadge;
    }
    bannerHtml += '</div>';
  }
  banner.innerHTML = bannerHtml;

  // 2) Time section
  var timeHtml = '<div class="stance-section">';
  timeHtml += '<div class="stance-section-title">⏰ Time</div>';
  timeHtml += stanceRow('currentTimeHuman', c.currentTimeHuman, true);
  timeHtml += stanceRow('currentTime (ISO)', c.currentTime, true);
  timeHtml += stanceRow('timezone', c.timezone);
  timeHtml += stanceRow('timeOfDay', c.timeOfDay);
  timeHtml += stanceRow('suggestedTone', c.suggestedTone);
  timeHtml += stanceRow('toneAutoInferred', c.toneAutoInferred);
  timeHtml += '</div>';

  // 2.5) v1.4 spec identity-aware-stance：Identity 单独成段（防角色扮演，红色边框高亮）
  var identityHtml = '';
  if (typeof c.identity === 'string' && c.identity.trim().length > 0) {
    identityHtml = '<div class="stance-section stance-identity">';
    identityHtml += '<div class="stance-section-title">⚠️ Identity (AI 助手身份)</div>';
    identityHtml += '<div class="stance-identity-text">' + escXml(c.identity.trim()) + '</div>';
    identityHtml += '<div class="stance-identity-warning">NEVER pretend to be a human or claim physical activities (drinking tea, eating, sleeping, etc.).</div>';
    identityHtml += '</div>';
  }

  // 3) Environment section
  var envHtml = '<div class="stance-section">';
  envHtml += '<div class="stance-section-title">🌍 Environment</div>';
  if (c.environment && typeof c.environment === 'object') {
    Object.keys(c.environment).forEach(function(k) {
      envHtml += stanceRow(k, c.environment[k]);
    });
  } else {
    envHtml += '<div class="stance-row"><span class="key">(无)</span></div>';
  }
  envHtml += '</div>';

  // 4) Baseline fields（自定义字段）
  var baselineHtml = '<div class="stance-section">';
  baselineHtml += '<div class="stance-section-title">⚙️ Baseline Stance</div>';
  var skip = new Set([
    'currentTime', 'currentTimeHuman', 'timezone', 'environment',
    'timeOfDay', 'suggestedTone', 'toneAutoInferred',  // v1.4 spec time-aware-stance
    'identity',  // v1.4 spec identity-aware-stance：已单独置顶
  ]);
  var hasBaseline = false;
  Object.keys(c).forEach(function(k) {
    if (skip.has(k)) return;
    if (c[k] === undefined || c[k] === null) return;
    baselineHtml += stanceRow(k, c[k]);
    hasBaseline = true;
  });
  if (!hasBaseline) baselineHtml += '<div class="stance-row"><span class="key">(无 baseline 字段)</span></div>';
  baselineHtml += '</div>';

  contentEl.innerHTML = timeHtml + identityHtml + envHtml + baselineHtml;
  document.getElementById('stance-count').textContent = '(1)';

  // 5) 记录到 history（每个 entity_update 追加）
  var ts = stance.updatedAt || Date.now();
  stanceHistory.push({ ts: ts, currentTimeHuman: c.currentTimeHuman || '', tone: c.tone || '', summary: stance.summary || '' });
  if (stanceHistory.length > 50) stanceHistory = stanceHistory.slice(-50);
}

function stanceRow(key, val, isTime) {
  var display = val;
  if (typeof val === 'object' && val !== null) display = JSON.stringify(val);
  if (val === undefined || val === null || val === '') display = '(空)';
  var valClass = 'val' + (isTime ? ' is-time' : '');
  return '<div class="stance-row"><span class="key">' + escXml(key) + '</span><span class="' + valClass + '">' + escXml(String(display)) + '</span></div>';
}

function renderTimeline() {
  var el = document.getElementById('tab-timeline');
  if (timelineEntries.length === 0) { el.innerHTML = '<div class="empty">\\u7b49\\u5f85\\u4e8b\\u4ef6...</div>'; return; }
  var html = '';
  var recent = timelineEntries.slice(-150);
  recent.forEach(function(e) {
    html += '<div class="tl-entry">';
    html += '<span class="icon" style="color:' + e.color + '">' + e.icon + '</span>';
    html += '<div class="body">';
    html += e.tag + '<span class="title">' + escXml(e.title) + '</span>';
    if (e.ts) html += '<span class="ts">' + e.ts + '</span>';
    if (e.desc) html += '<div class="desc">' + escXml(e.desc) + '</div>';
    if (e.toolArgs) html += '<div class="tool-args">' + escXml(e.toolArgs) + '</div>';
    if (e.toolResult) html += '<div class="tool-result-text" style="color:' + (e.success ? '#065F46' : '#991B1B') + '">' + escXml(e.toolResult) + '</div>';
    if (e.context) { e.context.forEach(function(c) { html += '<div class="ctx-line">\\u2022 ' + escXml(c) + '</div>'; }); }
    html += '</div></div>';
  });
  el.innerHTML = html;
  el.scrollTop = el.scrollHeight;
}

// ===== 规划树（水平分层状态机可视化）=====
var ptDecisionColors_UNUSED = null; // 旧决策颜色已废弃，由节点 status 直接驱动

function handlePlanningStep(step) {
  // depth=0 表示新一轮规划开始，重置状态
  if (step.depth === 0) {
    planningSteps = [];
    planningTree = null;
    planningStack = [];  // 保留所有 recurse 节点，不弹出
    ptUserInteracted = false;  // 新规划开始时允许自动 fit
  }
  planningSteps.push(step);
  var node = { step: step, children: [] };

  if (step.depth === 0) {
    planningTree = node;
  } else {
    // 按类型匹配查找父节点（支持 BFS 顺序的事件流）
    // 父节点的两个子段：(start→middle) 和 (middle→goal)
    var parentDepth = step.depth - 1;
    var bestParent = null;
    var stepStart = step.start.type;
    var stepGoal = step.goal.type;

    // 优先级 1：精确子段匹配（start 和 goal 都匹配）
    for (var i = planningStack.length - 1; i >= 0; i--) {
      var cand = planningStack[i];
      if (cand.step.depth !== parentDepth) continue;
      if (cand.step.decision !== 'recurse' || !cand.step.middleSuggestion) continue;
      var pStart = cand.step.start.type;
      var pMid = cand.step.middleSuggestion.type;
      var pGoal = cand.step.goal.type;
      if ((stepStart === pStart && stepGoal === pMid) ||
          (stepStart === pMid && stepGoal === pGoal)) {
        bestParent = cand;
        break;
      }
    }

    // 优先级 2：goal 匹配 middle（允许 start 不一致）
    if (!bestParent) {
      for (var i = planningStack.length - 1; i >= 0; i--) {
        var cand = planningStack[i];
        if (cand.step.depth !== parentDepth) continue;
        if (cand.step.decision !== 'recurse' || !cand.step.middleSuggestion) continue;
        var pMid = cand.step.middleSuggestion.type;
        if (stepGoal === pMid || stepStart === pMid) {
          bestParent = cand;
          break;
        }
      }
    }

    // 优先级 3：最后一个同深度 recurse 节点
    if (!bestParent) {
      for (var i = planningStack.length - 1; i >= 0; i--) {
        if (planningStack[i].step.depth === parentDepth) {
          bestParent = planningStack[i];
          break;
        }
      }
    }

    if (bestParent) {
      bestParent.children.push(node);
    }
  }

  if (step.decision === 'recurse') {
    planningStack.push(node);
  }

  renderPlanningTree();
  addPlanningToTimeline(step);
}

function addPlanningToTimeline(step) {
  var decisionLabels = {
    recurse: '\\u9012\\u5f52\\u4e8c\\u5206',
    direct: '\\u76f4\\u8fbe',
    fallback: '\\u56de\\u9000\\u5185\\u79c9\\u80fd',
    max_depth: '\\u8d85\\u51fa\\u6df1\\u5ea6\\u4e0a\\u9650',
    invalid_middle: '\\u65e0\\u6548\\u4e2d\\u95f4\\u951a\\u70b9',
  };
  var decisionColors = {
    recurse: '#D97757', direct: '#5B9F8E', fallback: '#F59E0B',
    max_depth: '#C75050', invalid_middle: '#8B5CF6',
  };
  var title = 'D' + step.depth + ': ' + step.start.type + ' \\u2192 ' + step.goal.type;
  var desc = '\\u51b3\\u7b56: ' + (decisionLabels[step.decision] || step.decision);
  var context = [];

  if (step.route.direct) {
    context.push('RoutePlanner: \\u76f4\\u8fbe, \\u5de5\\u5177: ' + (step.route.matchedTools.join(', ') || '(\\u65e0)'));
  } else {
    context.push('RoutePlanner: \\u9700\\u8981\\u4e2d\\u95f4\\u951a\\u70b9');
  }

  if (step.middleSuggestion) {
    context.push('LLM \\u5efa\\u8bae: ' + step.middleSuggestion.type + ' (' + step.middleSuggestion.summary + ')');
  } else {
    context.push('LLM \\u5224\\u65ad: \\u4e0d\\u9700\\u8981\\u4e2d\\u95f4\\u951a\\u70b9');
  }

  var ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  timelineEntries.push({
    type: 'planning',
    icon: '\\u25c6',
    color: decisionColors[step.decision] || '#999',
    tag: '<span class="tag planning">\\u89c4\\u5212 D' + step.depth + '</span>',
    title: title, desc: desc, context: context, ts: ts,
  });
  renderTimeline();
}

// 从规划树构建可视化模型：扁平化为按"链顺序"排列的实体列表
// 输出：{ startAnchor, endAnchor, anchors, transitions }
// - anchors: Da → 中间锚点（按中序遍历） → Db，含 level/status/efsmAnchorId
// - transitions: 链式 transition（实线/状态色）+ 递归分割边（虚线/浅灰）
function buildAnchorPlanningModel() {
  if (!planningTree) return null;

  var chain = []; // 中间锚点（按中序遍历内部节点）
  var levelCounters = {}; // level → 下一个 position

  // 关键：后序遍历（先子后父）保证 middles 顺序与 EFSM 链 output 顺序一致，
  // 并支持 N 叉树（任意子节点数，任意深度）
  function postOrder(node) {
    if (!node) return;
    for (var i = 0; i < node.children.length; i++) postOrder(node.children[i]);
    var step = node.step;
    if (step.decision === 'recurse' && step.middleSuggestion) {
      var level = step.depth + 1;
      var pos = levelCounters[level] || 0;
      levelCounters[level] = pos + 1;
      chain.push({
        id: level + letterForPosition(pos),
        name: level + letterForPosition(pos),
        level: level,
        position: pos,
        type: step.middleSuggestion.type || 'intermediate_data',
        summary: step.middleSuggestion.summary || '',
        isStart: false,
        isEnd: false,
        matchedTools: step.route ? (step.route.matchedTools || []) : [],
        stepDepth: step.depth,
      });
    }
  }
  postOrder(planningTree);

  // 根节点的 start/goal
  var rootStep = planningTree.step;
  var startType = rootStep.start.type;
  var startSummary = rootStep.start.summary || '';
  var goalType = rootStep.goal.type;
  var goalSummary = rootStep.goal.summary || '';

  // 实体列表：1a + chain + 1b（文档规范：起始锚点1a到最终锚点1b）
  var entities = [];
  entities.push({
    id: '1a', name: '1a', level: 0, position: 0,
    type: startType, summary: startSummary,
    isStart: true, isEnd: false,
    matchedTools: [], stepDepth: 0, efsmAnchorId: null, status: 'done',
  });
  chain.forEach(function(e) { entities.push(e); });
  entities.push({
    id: '1b', name: '1b', level: 0, position: 0,
    type: goalType, summary: goalSummary,
    isStart: false, isEnd: true,
    matchedTools: [], stepDepth: 0, efsmAnchorId: null, status: 'pending',
  });
  // 1b 设为该层最大 position
  var level0Max = 0;
  entities.forEach(function(e) { if (e.level === 0 && e.position > level0Max) level0Max = e.position; });
  entities[entities.length - 1].position = level0Max + 1;

  // 把 EFSM 锚点状态映射到 chain 中间实体（按链索引）
  if (anchorOrder.length > 0) {
    var efsmAnchorList = anchorOrder.map(function(aid) { return anchors[aid] && anchors[aid].anchor; }).filter(Boolean);
    entities.forEach(function(e, i) {
      if (e.isStart) { e.status = 'done'; return; }
      if (e.isEnd) {
        var lastA = efsmAnchorList[efsmAnchorList.length - 1];
        if (lastA) {
          e.efsmAnchorId = lastA.id;
          e.status = (anchors[lastA.id] && anchors[lastA.id].status) || 'planned';
        }
        return;
      }
      var efsmIdx = i - 1; // 跳过 Da
      var efsmA = efsmAnchorList[efsmIdx];
      if (efsmA) {
        e.efsmAnchorId = efsmA.id;
        e.status = (anchors[efsmA.id] && anchors[efsmA.id].status) || 'planned';
        e.inputType = (efsmA.inputTypes && efsmA.inputTypes[0]) || '';
      } else {
        e.status = 'planned';
      }
    });
  } else {
    entities.forEach(function(e) {
      if (!e.isStart) e.status = 'planned';
    });
  }

  // 构造 transitions：链式 + 递归分割边
  var transitions = [];
  for (var i = 0; i < entities.length - 1; i++) {
    var fe = entities[i], te = entities[i + 1];
    var tStatus = 'pending';
    if (te.efsmAnchorId && anchors[te.efsmAnchorId]) {
      tStatus = anchors[te.efsmAnchorId].status || 'pending';
    }
    transitions.push({
      from: fe.id, to: te.id, kind: 'chain',
      status: tStatus, fromLevel: fe.level, toLevel: te.level,
    });
  }
  // 递归分割边：每个 recurse 节点都有 start→goal 的"直达"路径（被中间锚点替换）
  // 例外：根节点的 start→goal 由 baseline 表达，不再重复画
  function addSkipEdges(node) {
    if (!node) return;
    var step = node.step;
    if (step.decision === 'recurse') {
      var sEnt = findEntityByType(entities, step.start.type, step.start.summary, 'start');
      var gEnt = findEntityByType(entities, step.goal.type, step.goal.summary, 'end');
      if (sEnt && gEnt && sEnt.id !== gEnt.id) {
        // 跳过根节点直达边（由基线表示）
        var isRootBaseline = (sEnt.id === '1a' && gEnt.id === '1b');
        if (!isRootBaseline) {
          transitions.push({
            from: sEnt.id, to: gEnt.id, kind: 'skip',
            status: 'skip', fromLevel: sEnt.level, toLevel: gEnt.level,
            depth: step.depth,
          });
        }
      }
    }
    for (var i = 0; i < node.children.length; i++) addSkipEdges(node.children[i]);
  }
  addSkipEdges(planningTree);

  return { startAnchor: '1a', endAnchor: '1b', anchors: entities, transitions: transitions };
}

// 按 type/summary 在 entity 列表中查找实体（找不到则回退到 start/end）
function findEntityByType(entities, type, summary, hint) {
  for (var i = 0; i < entities.length; i++) {
    var e = entities[i];
    if (e.type === type && (e.summary || '') === (summary || '')) return e;
  }
  for (var j = 0; j < entities.length; j++) {
    if (entities[j].type === type) return entities[j];
  }
  if (hint === 'start') return entities[0];
  if (hint === 'end') return entities[entities.length - 1];
  return null;
}

// 位置索引 → 字母：0→a, 1→b, ..., 25→z, 26→aa, 27→ab, ...
function letterForPosition(pos) {
  if (pos < 0) return '?';
  if (pos < 26) return String.fromCharCode(97 + pos);
  var first = Math.floor(pos / 26) - 1;
  var second = pos % 26;
  return String.fromCharCode(97 + first) + String.fromCharCode(97 + second);
}

// 节点尺寸（按视觉深度反向缩放，且与路径段长度成固定比例）
// segmentLength 为父路径段的长度（像素），visualDepth 为视觉深度（0=基线端点，1=首个中间锚点，...）
function getNodeSize(visualDepth, segmentLength) {
  if (segmentLength === undefined) segmentLength = 1000;
  // 基础参考尺寸：段长 1000px 时，visualDepth 0 节点（1a/1b）为 180x64
  // 中间锚点随视觉深度增大而缩小（每深一层 0.72 倍），保证深度越深、互相遮掩越少
  var baseW = 180, baseH = 64;
  // 视觉深度衰减：depth 0=1.0, depth 1=0.72, depth 2=0.52, depth 3=0.37 ...
  var depthFactor = Math.pow(0.72, Math.max(0, visualDepth));
  // 按段长比例缩放（参考段长 1000px），最小不低于 0.55，最大不超过 1.3
  var lenRatio = Math.max(0.55, Math.min(1.3, segmentLength / 1000));
  var w = Math.max(72, Math.round(baseW * depthFactor * lenRatio));
  var h = Math.max(32, Math.round(baseH * depthFactor * lenRatio));
  return { w: w, h: h };
}

// 路径式规划树布局（严格遵循文档规范 L55-63）
// - 1a、1b 在底部水平基线上，路径 r1
// - 每个 recurse 节点的中点锚点位于父路径段中点的"垂直于路径"上方
// - 深度越深，节点越小、垂直偏移越小（与父段长度成固定比例）
// - 子节点根据其 start/goal 类型分配到对应的子段
function buildTreeLayout() {
  if (!planningTree) return null;

  // 节点 ID 计数器（按 level 独立计数）
  var idCounters = {};
  function nextId(level) {
    var n = idCounters[level] || 0;
    idCounters[level] = n + 1;
    // 文档规范：depth 0 → 2a/2b, depth 1 → 3a/3b, depth 2 → 4a/4b
    // 1a/1b 为基线端点（固定命名）
    var prefix = level + 2;
    return prefix + letterForPosition(n);
  }

  // 收集 EFSM 锚点列表（用于状态映射）
  var efsmAnchors = anchorOrder.map(function(aid) { return anchors[aid] && anchors[aid].anchor; }).filter(Boolean);

  // 画布尺寸：宽度自适应规划步骤数量
  var totalW = Math.max(1200, Math.min(2800, planningSteps.length * 140 + 400));
  var leftPad = 80, rightPad = 80;
  var baseY = 640;

  var nodes = {};
  var edges = [];
  // direct 边去重 Set：避免对同一 (from, to) 重复画 direct 边
  var directEdgeSet = {};

  // 计算 1a→1b 基线长度（用于节点尺寸比例）
  var baselineLen = totalW - leftPad - rightPad;

  // 1a 在最左侧、1b 在最右侧（文档规范：起始锚点1a到最终锚点1b）
  // 1a/1b 为 visualDepth 0（最大）；中间锚点 visualDepth ≥ 1（更小）
  var a1Size = getNodeSize(0, baselineLen);
  var b1Size = getNodeSize(0, baselineLen);
  nodes['1a'] = {
    id: '1a', x: leftPad, y: baseY, w: a1Size.w, h: a1Size.h,
    type: planningTree.step.start.type || 'user_input',
    summary: planningTree.step.start.summary || '',
    status: 'done', depth: 0, visualDepth: 0, isStart: true, isEnd: false,
    efsmAnchorId: efsmAnchors[0] ? efsmAnchors[0].id : null,
    midX: leftPad + a1Size.w / 2, midY: baseY + a1Size.h / 2,
    // 右侧出口点（边连接的位置）
    rightX: leftPad + a1Size.w, rightY: baseY + a1Size.h / 2,
    leftX: leftPad, leftY: baseY + a1Size.h / 2,
  };
  nodes['1b'] = {
    id: '1b', x: totalW - rightPad - b1Size.w, y: baseY, w: b1Size.w, h: b1Size.h,
    type: planningTree.step.goal.type || 'draft_output',
    summary: planningTree.step.goal.summary || '',
    status: 'pending', depth: 0, visualDepth: 0, isStart: false, isEnd: true,
    efsmAnchorId: efsmAnchors.length > 0 ? efsmAnchors[efsmAnchors.length - 1].id : null,
    midX: totalW - rightPad - b1Size.w / 2, midY: baseY + b1Size.h / 2,
    rightX: totalW - rightPad, rightY: baseY + b1Size.h / 2,
    leftX: totalW - rightPad - b1Size.w, leftY: baseY + b1Size.h / 2,
  };

  // 跟踪最高点
  var topY = baseY;

  // 计算垂直于路径的方向向量 (pnx, pny)，保证向上偏移
  function perpUp(ax, ay, bx, by) {
    var pdx = bx - ax, pdy = by - ay;
    var pLen = Math.sqrt(pdx * pdx + pdy * pdy);
    var pnx, pny;
    if (pLen > 0.5) {
      pnx = -pdy / pLen;
      pny = pdx / pLen;
    } else {
      pnx = 0; pny = -1;
    }
    if (pny > 0) { pnx = -pnx; pny = -pny; }
    return { x: pnx, y: pny, len: pLen };
  }

  // 创建锚点节点并返回其 ID 和中心坐标
  // visualDepth = depth + 1：确保 2a (visualDepth=1) 比 1a/1b (visualDepth=0) 小
  function createAnchorNode(step, ax, ay, bx, by, depth) {
    var perp = perpUp(ax, ay, bx, by);
    var pLen = perp.len;
    var visualDepth = depth + 1;
    // 节点大小与段长、视觉深度成比例
    var size = getNodeSize(visualDepth, pLen);
    var midX = (ax + bx) / 2, midY = (ay + by) / 2;
    // 垂直偏移量：基础为节点高度的 1.4 倍 + 20，最小为段长的 15%
    var perpOffset = Math.max(size.h * 1.4 + 20, pLen * 0.15);
    var anchorX = midX + perp.x * perpOffset;
    var anchorY = midY + perp.y * perpOffset;

    var anchorId = nextId(depth);
    // efsmAnchorId 和 status 稍后由 in-order 遍历映射（前序遍历顺序与 EFSM in-order 顺序不一致）
    nodes[anchorId] = {
      id: anchorId,
      x: anchorX - size.w / 2, y: anchorY - size.h / 2,
      w: size.w, h: size.h,
      type: step.middleSuggestion ? (step.middleSuggestion.type || 'intermediate_data') : 'intermediate_data',
      summary: step.middleSuggestion ? (step.middleSuggestion.summary || '') : '',
      status: 'planned', depth: depth, visualDepth: visualDepth,
      isStart: false, isEnd: false,
      efsmAnchorId: null,
      midX: anchorX, midY: anchorY,
      leftX: anchorX - size.w / 2, leftY: anchorY,
      rightX: anchorX + size.w / 2, rightY: anchorY,
    };
    if (anchorY - size.h / 2 < topY) topY = anchorY - size.h / 2;
    return { id: anchorId, cx: anchorX, cy: anchorY, size: size };
  }

  // 获取节点的右侧出口点（连接子节点的起点）
  function nodeRightPt(nodeId) {
    var n = nodes[nodeId];
    if (!n) return null;
    return { x: n.midX + n.w / 2, y: n.midY };
  }
  // 获取节点的左侧入口点
  function nodeLeftPt(nodeId) {
    var n = nodes[nodeId];
    if (!n) return null;
    return { x: n.midX - n.w / 2, y: n.midY };
  }

  // 添加 direct 边（带去重，基于节点 ID）
  function addDirectEdge(fromId, toId) {
    var key = fromId + '||' + toId;
    if (directEdgeSet[key]) return;
    directEdgeSet[key] = true;
    edges.push({
      fromId: fromId, toId: toId,
      status: 'pending', direct: true,
    });
  }

  // 递归处理节点：对每个 recurse 节点创建锚点，然后递归处理子节点
  // node: 当前规划树节点
  // fromNodeId: 段起点节点 ID
  // toNodeId: 段终点节点 ID
  // ax, ay: 段起点坐标（起点节点中心）
  // bx, by: 段终点坐标（终点节点中心）
  // 返回: { id, cx, cy } 或 null
  // 子节点通过 start/goal 类型匹配到段：每段最多一个中间锚点（遵循文档规范）
  // 支持串行流水线：子节点可匹配到前一个子节点创建的子段
  function processNode(node, fromNodeId, toNodeId, ax, ay, bx, by, segDepth) {
    var step = node.step;
    if (!step) return null;
    if (segDepth === undefined) segDepth = 0;

    if (step.decision === 'recurse' && step.middleSuggestion) {
      // 创建当前节点的锚点（位于父段中点上方）
      // 使用 segDepth（段树深度）而非 step.depth（规划步骤深度）
      var anchor = createAnchorNode(step, ax, ay, bx, by, segDepth);
      node._uiNodeId = anchor.id; // 存储 UI 节点 ID，供 in-order 遍历映射

      // 创建父段链式边：fromNode → anchor、anchor → toNode
      edges.push({
        fromId: fromNodeId, toId: anchor.id,
        status: nodes[anchor.id] ? nodes[anchor.id].status : 'planned',
      });
      edges.push({
        fromId: anchor.id, toId: toNodeId,
        status: nodes[anchor.id] ? nodes[anchor.id].status : 'planned',
      });

      // 处理子节点：分离 recurse 与 direct/fallback
      var children = node.children || [];
      var recurseChildren = [];
      var hasDirectChild = false;
      for (var ci = 0; ci < children.length; ci++) {
        var child = children[ci];
        if (child && child.step && child.step.decision === 'recurse' && child.step.middleSuggestion) {
          recurseChildren.push(child);
        } else if (child && child.step) {
          var chStep = child.step;
          if (chStep.decision === 'direct' || chStep.decision === 'fallback') {
            hasDirectChild = true;
          }
        }
      }
      // direct/fallback 子节点：用 1 条 direct 虚线边表示"该段无需新增中间锚点"（去重）
      if (hasDirectChild) {
        addDirectEdge(fromNodeId, toNodeId);
      }

      // 递归处理 recurse 子节点：按 start/goal 类型匹配到段
      // 可用段：左段 (fromNode → anchor) 和右段 (anchor → toNode)
      var availableSegments = [
        { fromId: fromNodeId, toId: anchor.id,
          fromType: nodes[fromNodeId] ? nodes[fromNodeId].type : null,
          toType: nodes[anchor.id] ? nodes[anchor.id].type : null,
          ax: ax, ay: ay, bx: anchor.cx, by: anchor.cy, used: false },
        { fromId: anchor.id, toId: toNodeId,
          fromType: nodes[anchor.id] ? nodes[anchor.id].type : null,
          toType: nodes[toNodeId] ? nodes[toNodeId].type : null,
          ax: anchor.cx, ay: anchor.cy, bx: bx, by: by, used: false },
      ];

      var remaining = recurseChildren.slice();
      var maxPasses = 10;

      while (remaining.length > 0 && maxPasses-- > 0) {
        var newRemaining = [];
        var matched = false;

        for (var ci = 0; ci < remaining.length; ci++) {
          var child = remaining[ci];
          var startType = child.step.start.type;
          var goalType = child.step.goal.type;

          // 第一优先：start 和 goal 类型完全匹配
          var matchedSeg = null;
          for (var si = 0; si < availableSegments.length; si++) {
            var seg = availableSegments[si];
            if (seg.used) continue;
            if (startType === seg.fromType && goalType === seg.toType) {
              matchedSeg = seg;
              break;
            }
          }

          // 第二优先：仅 goal 类型匹配（允许 start 类型不一致）
          if (!matchedSeg) {
            for (var si = 0; si < availableSegments.length; si++) {
              var seg = availableSegments[si];
              if (seg.used) continue;
              if (goalType === seg.toType) {
                matchedSeg = seg;
                break;
              }
            }
          }

          if (matchedSeg) {
            matchedSeg.used = true;
            matched = true;
            // 子锚点深度 = max(段两端节点深度) + 1（段树深度，非规划步骤深度）
            var fromDepth = nodes[matchedSeg.fromId] ? nodes[matchedSeg.fromId].depth : 0;
            var toDepth = nodes[matchedSeg.toId] ? nodes[matchedSeg.toId].depth : 0;
            var childDepth = Math.max(fromDepth, toDepth) + 1;
            // 递归处理，获取子锚点
            var childAnchor = processNode(child, matchedSeg.fromId, matchedSeg.toId,
              matchedSeg.ax, matchedSeg.ay, matchedSeg.bx, matchedSeg.by, childDepth);
            // 将子锚点创建的两个子段加入可用段池
            if (childAnchor) {
              availableSegments.push(
                { fromId: matchedSeg.fromId, toId: childAnchor.id,
                  fromType: nodes[matchedSeg.fromId] ? nodes[matchedSeg.fromId].type : null,
                  toType: nodes[childAnchor.id] ? nodes[childAnchor.id].type : null,
                  ax: matchedSeg.ax, ay: matchedSeg.ay, bx: childAnchor.cx, by: childAnchor.cy, used: false },
                { fromId: childAnchor.id, toId: matchedSeg.toId,
                  fromType: nodes[childAnchor.id] ? nodes[childAnchor.id].type : null,
                  toType: nodes[matchedSeg.toId] ? nodes[matchedSeg.toId].type : null,
                  ax: childAnchor.cx, ay: childAnchor.cy, bx: matchedSeg.bx, by: matchedSeg.by, used: false }
              );
            }
          } else {
            newRemaining.push(child);
          }
        }

        remaining = newRemaining;
        if (!matched) break; // 无进展，停止
      }

      // 兜底：仍未匹配的子节点，按位置分配到未使用的段
      for (var ci = 0; ci < remaining.length; ci++) {
        var unusedSeg = null;
        for (var si = 0; si < availableSegments.length; si++) {
          if (!availableSegments[si].used) {
            unusedSeg = availableSegments[si];
            break;
          }
        }
        if (unusedSeg) {
          unusedSeg.used = true;
          var fbFromDepth = nodes[unusedSeg.fromId] ? nodes[unusedSeg.fromId].depth : 0;
          var fbToDepth = nodes[unusedSeg.toId] ? nodes[unusedSeg.toId].depth : 0;
          var fbChildDepth = Math.max(fbFromDepth, fbToDepth) + 1;
          processNode(remaining[ci], unusedSeg.fromId, unusedSeg.toId,
            unusedSeg.ax, unusedSeg.ay, unusedSeg.bx, unusedSeg.by, fbChildDepth);
        }
        // 无可用段时跳过（避免违反"每段最多一个锚点"规则）
      }

      return { id: anchor.id, cx: anchor.cx, cy: anchor.cy };
    } else {
      // direct/fallback 叶节点：用 direct 虚线边表示（去重）
      addDirectEdge(fromNodeId, toNodeId);
      return null;
    }
  }

  // 添加基线路径 r1（1a → 1b 水平直达线，作为初始路径参考）
  edges.push({
    fromId: '1a', toId: '1b',
    status: 'baseline', baseline: true,
  });

  // 从根节点开始递归处理
  var startX = nodes['1a'].midX;
  var startY = nodes['1a'].midY;
  var endX = nodes['1b'].midX;
  var endY = nodes['1b'].midY;

  try {
    processNode(planningTree, '1a', '1b', startX, startY, endX, endY, 0);
  } catch(e) {
    window.__layoutErr2 = e.message + ' @ ' + (window.__layoutErr || '?');
    throw e;
  }

  // 按 in-order 顺序建立 UI 节点与 EFSM 锚点的映射
  // 前序遍历（processNode）创建 UI 节点的顺序是 2a→3a→3b，但 EFSM 锚点是 in-order 顺序 3a→2a→3b。
  // 直接用递增索引会导致映射错位，因此遍历完成后按 in-order 重新映射。
  var inOrderNodeIds = [];
  function inOrderCollect(node) {
    if (!node || !node.step) return;
    var step = node.step;
    if (step.decision !== 'recurse' || !step.middleSuggestion) return;

    // 区分左子树（start→middle）和右子树（middle→goal）
    var children = node.children || [];
    var leftChild = null, rightChild = null;
    var midType = step.middleSuggestion.type;
    for (var ci = 0; ci < children.length; ci++) {
      var child = children[ci];
      if (child.step && child.step.decision === 'recurse' && child.step.middleSuggestion) {
        if (child.step.goal.type === midType) {
          leftChild = child;
        } else if (child.step.start.type === midType) {
          rightChild = child;
        }
      }
    }
    inOrderCollect(leftChild);
    if (node._uiNodeId) {
      inOrderNodeIds.push(node._uiNodeId);
    }
    inOrderCollect(rightChild);
  }
  inOrderCollect(planningTree);

  // 按 in-order 顺序映射 EFSM 锚点（跳过 1a 和 1b）
  var efsmMapIdx = 1; // 跳过 1a（起始锚点）
  var efsmEndIdx = efsmAnchors.length - 1; // 跳过 1b（终止锚点）
  inOrderNodeIds.forEach(function(nodeId) {
    if (efsmMapIdx < efsmEndIdx) {
      var efsmAnchor = efsmAnchors[efsmMapIdx++];
      if (efsmAnchor && nodes[nodeId]) {
        nodes[nodeId].efsmAnchorId = efsmAnchor.id;
        nodes[nodeId].status = (anchors[efsmAnchor.id] && anchors[efsmAnchor.id].status) || 'planned';
      }
    }
  });

  // 更新链式边状态（反映目标节点的 EFSM 锚点状态）
  // processNode 创建边时节点状态还是默认 'planned'，需要在此同步
  edges.forEach(function(e) {
    if (e.direct || e.baseline) return;
    var toNode = nodes[e.toId];
    if (toNode && toNode.efsmAnchorId) {
      e.status = (anchors[toNode.efsmAnchorId] && anchors[toNode.efsmAnchorId].status) || 'pending';
    }
  });

  var minX = leftPad - 30;
  var maxX = totalW - rightPad + 30;
  var minY = topY - 30;
  var maxY = baseY + a1Size.h + 30;

  return {
    nodes: nodes, edges: edges,
    bounds: { minX: minX, minY: minY, maxX: maxX, maxY: maxY },
    width: totalW, height: maxY - minY,
  };
}

// 兼容旧 API（被 handleEFSMGraph 调用）；现在改为"重建"调用 renderPlanningTree
function assignAnchorsToTreeLeaves(efsmAnchors) {
  // 新模型不再需要把 EFSM 锚点分配到叶节点；
  // 渲染时由 buildAnchorPlanningModel() 按链索引自动匹配。
  // 此函数保留为 no-op 以兼容调用方。
}

function renderPlanningTree() {
  var el = document.getElementById('planning-svg');
  var emptyEl = document.getElementById('planning-empty');
  var summaryEl = document.getElementById('planning-summary');

  // 统计
  var maxDepth = 0, recurseCount = 0, leafCount = 0;
  planningSteps.forEach(function(s) {
    if (s.depth > maxDepth) maxDepth = s.depth;
    if (s.decision === 'recurse') recurseCount++;
    else leafCount++;
  });
  document.getElementById('ps-step-count').textContent = planningSteps.length;
  document.getElementById('ps-max-depth').textContent = maxDepth;
  document.getElementById('ps-recurse-count').textContent = recurseCount;
  document.getElementById('ps-leaf-count').textContent = leafCount;

  if (!planningTree) {
    el.style.display = 'none';
    emptyEl.style.display = '';
    summaryEl.style.display = planningSteps.length > 0 ? 'flex' : 'none';
    return;
  }

  // 适配层：把新的 buildTreeLayout 输出包装成旧 buildAnchorPlanningModel 的形状
  // 这样下方渲染代码（model.anchors, model.transitions）可以保持不变
  var treeModel = buildTreeLayout();
  ptTreeModel = treeModel;
  if (!treeModel) {
    el.style.display = 'none';
    emptyEl.style.display = '';
    summaryEl.style.display = 'flex';
    return;
  }
  var nodeArr = Object.keys(treeModel.nodes).map(function(k) { return treeModel.nodes[k]; });
  if (nodeArr.length === 0) {
    el.style.display = 'none';
    emptyEl.style.display = '';
    summaryEl.style.display = 'flex';
    return;
  }
  var model = {
    anchors: nodeArr,
    transitions: treeModel.edges.map(function(e) {
      return {
        from: e.fromId,
        to: e.toId,
        kind: e.direct ? 'direct' : 'chain',
        status: e.status,
        fromLevel: 0, toLevel: 0,
      };
    }),
    layout: treeModel,  // 携带完整布局信息供后续使用
  };

  el.style.display = '';
  emptyEl.style.display = 'none';
  summaryEl.style.display = 'flex';

  // 节点状态颜色（与 EFSM 主图保持一致）
  var nodeStatusStyle = {
    planned:    { fill: '#FFFFFF', stroke: '#D4D4D4', text: '#6B6B6B', secondary: '#999999' },
    active:     { fill: '#FDF4F0', stroke: '#D97757', text: '#B85A3E', secondary: '#D97757' },
    done:       { fill: '#5B9F8E', stroke: '#4A8074', text: '#FFFFFF', secondary: 'rgba(255,255,255,0.85)' },
    failed:     { fill: '#C75050', stroke: '#A04040', text: '#FFFFFF', secondary: 'rgba(255,255,255,0.85)' },
    alternate:  { fill: '#8B5CF6', stroke: '#6D28D9', text: '#FFFFFF', secondary: 'rgba(255,255,255,0.85)' },
  };

  // 边样式：状态驱动
  var edgeChainClass = {
    pending:    'pt-edge-pending',
    active:     'pt-edge recurse',
    done:       'pt-edge executed',
    failed:     'pt-edge failed',
    alternate:  'pt-edge alternate',
  };
  var edgeChainMarker = {
    pending:    'url(#pt-arrow)',
    active:     'url(#pt-arrow-recurse)',
    done:       'url(#pt-arrow-executed)',
    failed:     'url(#pt-arrow-failed)',
    alternate:  'url(#pt-arrow-alternate)',
  };

  var html = '';
  var entities = model.anchors;

  // === 1. 画边（路径段）===
  // 所有边均连接 fromId 节点的右侧出口到 toId 节点的左侧入口
  // 由 buildTreeLayout 计算布局，节点坐标从 treeModel.nodes 获取
  function nodeEdgePoint(id, side) {
    var n = treeModel.nodes[id];
    if (!n) return null;
    if (side === 'right') return { x: n.x + n.w, y: n.midY };
    if (side === 'left') return { x: n.x, y: n.midY };
    return { x: n.midX, y: n.midY };
  }

  treeModel.edges.forEach(function(e) {
    if (e.baseline) {
      // 基线路径 r1：1a → 1b 水平虚线，无箭头
      var fromPt = nodeEdgePoint(e.fromId, 'right');
      var toPt = nodeEdgePoint(e.toId, 'left');
      if (!fromPt || !toPt) return;
      html += '<line class="pt-edge-baseline" x1="' + fromPt.x + '" y1="' + fromPt.y +
        '" x2="' + toPt.x + '" y2="' + toPt.y + '" />';
      // 基线标签
      var midX = (fromPt.x + toPt.x) / 2;
      var midY = (fromPt.y + toPt.y) / 2;
      html += '<text class="pt-baseline-label" x="' + midX + '" y="' + (midY - 8) +
        '" text-anchor="middle">r1: 初始路径 (1a → 1b)</text>';
      return;
    }

    // 统一解析边端点：优先使用 fromPoint/toPoint（坐标），否则查节点
    var fromPt = e.fromPoint || nodeEdgePoint(e.fromId, 'right');
    var toPt = e.toPoint || nodeEdgePoint(e.toId, 'left');
    if (!fromPt || !toPt) return;

    if (e.direct) {
      // direct/fallback 边：虚线，表示无需中间锚点
      html += '<line class="pt-edge-skip" x1="' + fromPt.x + '" y1="' + fromPt.y +
        '" x2="' + toPt.x + '" y2="' + toPt.y + '" />';
      return;
    }

    // 标准链式边
    var status = e.status || 'pending';
    var cls = edgeChainClass[status] || 'pt-edge-pending';
    var mrk = edgeChainMarker[status] || 'url(#pt-arrow)';
    html += '<line class="' + cls + '" x1="' + fromPt.x + '" y1="' + fromPt.y +
      '" x2="' + toPt.x + '" y2="' + toPt.y +
      '" marker-end="' + mrk + '" />';

    // 路径段标签
    var labelMidX = (fromPt.x + toPt.x) / 2;
    var labelMidY = (fromPt.y + toPt.y) / 2;
    var lblFrom = e.fromId || '·';
    var lblTo = e.toId || '·';
    html += '<text class="pt-baseline-label" x="' + labelMidX + '" y="' + (labelMidY - 6) +
      '" text-anchor="middle" font-size="9">' + escXml(lblFrom) + ' → ' + escXml(lblTo) + '</text>';
  });

  // === 2. 画节点 ===
  entities.forEach(function(e) {
    var status = e.status || 'planned';
    var sc = nodeStatusStyle[status] || nodeStatusStyle.planned;
    var isActive = status === 'active';
    var isSelected = e.id === selectedPtNodeId;
    var rectW = e.w, rectH = e.h;
    var px = e.x, py = e.y;

    // 按节点尺寸缩放字号/徽章大小（深度越深、字号越小）
    var big = rectH >= 60;
    var med = rectH >= 44;
    var labelFS = big ? 15 : (med ? 13 : 11);
    var typeFS  = big ? 11 : (med ? 10 : 9);
    var labelY  = big ? 24 : (med ? 19 : 16);
    var typeY   = big ? 44 : (med ? 34 : 28);
    var showType = rectH >= 36;
    var statusBadgeW = big ? 34 : (med ? 28 : 24);
    var statusBadgeH = big ? 14 : (med ? 12 : 11);
    var depthBadgeW = big ? 26 : (med ? 22 : 20);
    var depthBadgeH = big ? 14 : (med ? 12 : 11);
    var badgeFS = big ? 9 : 8;

    html += '<g class="pt-node" data-anchor-id="' + escXml(e.efsmAnchorId || '') +
      '" data-entity-id="' + escXml(e.id) + '" transform="translate(' + px + ',' + py + ')">';

    var rectClass = 'pt-node-rect' + (isActive ? ' active-glow' : '') + (isSelected ? ' selected' : '');
    var strokeW = isSelected ? 3 : (isActive ? 2.5 : 1.5);
    html += '<rect class="' + rectClass + '" width="' + rectW + '" height="' + rectH +
      '" rx="10" ry="10" fill="' + sc.fill + '" stroke="' + sc.stroke +
      '" stroke-width="' + strokeW + '" />';

    // 节点 ID（Da, 1a, 2b, ...）
    var nameText = e.id || '';
    if (!big && nameText.length > 4) nameText = nameText.substring(0, 3) + '…';
    html += '<text class="pt-label" x="' + (rectW / 2) + '" y="' + labelY + '" text-anchor="middle" ' +
      'fill="' + sc.text + '" font-weight="700" font-size="' + labelFS + '">' + escXml(nameText) + '</text>';

    // 实体类型
    if (showType) {
      var typeText = e.type || '';
      var maxTypeLen = big ? 18 : (med ? 12 : 8);
      if (typeText.length > maxTypeLen) typeText = typeText.substring(0, maxTypeLen - 1) + '…';
      html += '<text class="pt-entity-type" x="' + (rectW / 2) + '" y="' + typeY + '" text-anchor="middle" ' +
        'fill="' + sc.secondary + '" font-size="' + typeFS + '">' + escXml(typeText) + '</text>';
    }

    // 状态徽章（左上）
    if (status !== 'planned' && big) {
      var statusBadge = { active: '\u8fd0\u884c\u4e2d', done: '\u5b8c\u6210', failed: '\u5931\u8d25', alternate: '\u5907\u7528' };
      var statusBg = { active: '#FDF4F0', done: '#5B9F8E', failed: '#C75050', alternate: '#8B5CF6' };
      var statusFg = { active: '#D97757', done: '#FFFFFF', failed: '#FFFFFF', alternate: '#FFFFFF' };
      html += '<g transform="translate(6, 4)">';
      html += '<rect width="' + statusBadgeW + '" height="' + statusBadgeH + '" rx="' + (statusBadgeH/2) + '" ry="' + (statusBadgeH/2) + '" fill="' + statusBg[status] + '" />';
      html += '<text x="' + (statusBadgeW/2) + '" y="' + (statusBadgeH - 4) + '" text-anchor="middle" fill="' + statusFg[status] +
        '" font-size="' + badgeFS + '" font-weight="600">' + statusBadge[status] + '</text>';
      html += '</g>';
    }

    // 层级深度徽章（右上）
    html += '<g transform="translate(' + (rectW - depthBadgeW - 5) + ', 4)">';
    html += '<rect width="' + depthBadgeW + '" height="' + depthBadgeH + '" rx="' + (depthBadgeH/2) + '" ry="' + (depthBadgeH/2) + '" fill="#F0EEEC" stroke="#E5E5E5" stroke-width="0.5" />';
    html += '<text x="' + (depthBadgeW/2) + '" y="' + (depthBadgeH - 3) + '" text-anchor="middle" fill="#6B6B6B" font-size="' + badgeFS + '" font-weight="600">L' + e.visualDepth + '</text>';
    html += '</g>';

    html += '</g>';
  });

  // viewBox 基于模型边界
  var b = treeModel.bounds;
  var vbW = b.maxX - b.minX;
  var vbH = b.maxY - b.minY;
  el.setAttribute('viewBox', b.minX + ' ' + b.minY + ' ' + vbW + ' ' + vbH);
  el.setAttribute('width', vbW);
  el.setAttribute('height', vbH);
  el.innerHTML = html;

  // 首次出现节点时自动适应窗口；之后保留用户 pan/zoom 状态
  if (entities.length > 0 && !ptUserInteracted) {
    if (typeof ptFitToView === 'function') ptFitToView();
  } else if (typeof applyPtTransform === 'function') {
    applyPtTransform();
  }

  // === 4. 节点点击 → 选中锚点（显示信息面板 + 联动 EFSM 主图）===
  el.querySelectorAll('.pt-node').forEach(function(g) {
    g.addEventListener('click', function(e) {
      e.stopPropagation();
      var entityId = g.getAttribute('data-entity-id');
      var aid = g.getAttribute('data-anchor-id');
      selectedPtNodeId = entityId;
      // 如果有关联的 EFSM 锚点，联动主图和锚点详情 tab
      if (aid) {
        selectedAnchorId = aid;
        renderGraph();
        renderAnchorDetail();
      }
      renderPtAnchorInfo();
      renderPlanningTree();
    });
  });
}

// ===== 规划树锚点信息面板 =====
function renderPtAnchorInfo() {
  var el = document.getElementById('pt-info-panel');
  if (!el) return;

  if (!selectedPtNodeId || !ptTreeModel || !ptTreeModel.nodes[selectedPtNodeId]) {
    el.className = '';
    el.innerHTML = '<div class="pt-info-empty">点击规划树中的锚点查看详情</div>';
    return;
  }

  var node = ptTreeModel.nodes[selectedPtNodeId];
  var statusLabels = {
    planned: '待执行', active: '运行中', done: '已完成',
    failed: '失败', alternate: '备用路径', pending: '待执行',
  };
  var status = node.status || 'planned';
  var statusLabel = statusLabels[status] || status;

  var html = '<div class="pt-info-title">';
  html += '<span class="pt-info-id">' + escXml(node.id) + '</span>';
  if (node.isStart) html += '<span class="badge done">起始锚点</span>';
  if (node.isEnd) html += '<span class="badge planned">目标锚点</span>';
  html += '</div>';

  html += '<div class="pt-info-row"><span class="label">状态</span><span class="value">' + escXml(statusLabel) + '</span></div>';
  html += '<div class="pt-info-row"><span class="label">实体类型</span><span class="value">' + escXml(node.type || '(未知)') + '</span></div>';
  if (node.summary) {
    html += '<div class="pt-info-row"><span class="label">摘要</span><span class="value">' + escXml(node.summary) + '</span></div>';
  }
  html += '<div class="pt-info-row"><span class="label">规划深度</span><span class="value">L' + (node.visualDepth || 0) + ' (depth=' + (node.depth || 0) + ')</span></div>';

  // 关联的 EFSM 锚点信息
  if (node.efsmAnchorId && anchors[node.efsmAnchorId]) {
    var ea = anchors[node.efsmAnchorId];
    var a = ea.anchor;
    html += '<div class="pt-info-section"><h4>EFSM 锚点详情</h4>';
    html += '<div class="pt-info-row"><span class="label">锚点 ID</span><span class="value" style="font-family:monospace;font-size:11px">' + escXml(a.id) + '</span></div>';
    if (a.name) {
      html += '<div class="pt-info-row"><span class="label">名称</span><span class="value">' + escXml(a.name) + '</span></div>';
    }

    // 输入实体
    if (a.inputTypes && a.inputTypes.length > 0) {
      html += '<div class="pt-info-row"><span class="label">输入实体</span><span class="value">';
      a.inputTypes.forEach(function(t, i) {
        var desc = a.inputDescriptions ? (a.inputDescriptions[i] || '') : '';
        html += escXml(t) + (desc ? ' (' + escXml(desc) + ')' : '') + '<br/>';
      });
      html += '</span></div>';
    }

    // 理念 14：Anchor 无 outputEntity，输出实体属于 Transition（路径）
    // 验证结果
    if (ea.verification) {
      var valid = ea.verification.valid;
      html += '<div class="pt-info-row"><span class="label">验证</span><span class="value" style="color:' + (valid ? '#5B9F8E' : '#C75050') + ';font-weight:500">' + (valid ? '通过' : '失败') + (ea.verification.reason ? ' — ' + escXml(ea.verification.reason) : '') + '</span></div>';
    }
    html += '</div>';

    // 相关 transition 信息
    var relatedEdges = edges.filter(function(e) { return e.from === node.efsmAnchorId || e.to === node.efsmAnchorId; });
    if (relatedEdges.length > 0) {
      html += '<div class="pt-info-section"><h4>转换信息</h4>';
      relatedEdges.forEach(function(e) {
        var isIncoming = e.to === node.efsmAnchorId;
        var dir = isIncoming ? '入边 ← ' + e.from : '出边 → ' + e.to;
        html += '<div class="pt-info-row"><span class="label">' + (isIncoming ? '入边' : '出边') + '</span><span class="value" style="font-family:monospace;font-size:11px">' + escXml(dir) + '</span></div>';
        // 理念 14：Transition 拥有 inputEntity 和 outputEntity
        if (e.inputType) {
          html += '<div class="pt-info-row"><span class="label">输入实体</span><span class="value">' + escXml(e.inputType) + (e.inputDescription ? ' (' + escXml(e.inputDescription) + ')' : '') + '</span></div>';
        }
        if (e.outputType) {
          html += '<div class="pt-info-row"><span class="label">输出实体</span><span class="value">' + escXml(e.outputType) + (e.outputDescription ? ' (' + escXml(e.outputDescription) + ')' : '') + '</span></div>';
        }
        if (e.tools && e.tools.length > 0) {
          html += '<div class="pt-info-row"><span class="label">可用工具</span><span class="value">' + escXml(e.tools.join(', ')) + '</span></div>';
        }
        if (e.maxRounds) {
          html += '<div class="pt-info-row"><span class="label">最大轮数</span><span class="value">' + e.maxRounds + '</span></div>';
        }
        if (e.verifiers && e.verifiers.length > 0) {
          html += '<div class="pt-info-row"><span class="label">验证器</span><span class="value">' + escXml(e.verifiers.join(', ')) + '</span></div>';
        }
      });
      html += '</div>';
    }
  } else if (node.efsmAnchorId) {
    html += '<div class="pt-info-section"><h4>EFSM 锚点</h4>';
    html += '<div class="pt-info-row"><span class="label">锚点 ID</span><span class="value" style="font-family:monospace;font-size:11px">' + escXml(node.efsmAnchorId) + '</span></div>';
    html += '</div>';
  } else {
    html += '<div class="pt-info-section"><h4>提示</h4>';
    html += '<div class="pt-info-row"><span class="value" style="color:var(--text-tertiary)">该锚点尚未映射到 EFSM 执行锚点（可能是规划阶段的端点或未执行到的中间锚点）</span></div>';
    html += '</div>';
  }

  el.className = 'show';
  el.innerHTML = html;
}

function escXml(str) {
  if (!str) return '';
  return String(str).replace(/[&<>"']/g, function(m) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
  });
}
</script>
</body>
</html>`;
