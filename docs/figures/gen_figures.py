#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 Sharon 期刊刊文 4 张矢量图（SVG）
遵循附件4：中文宋体、西文 Times New Roman、无填充、线条黑色
"""
import os

OUT_DIR = os.path.dirname(os.path.abspath(__file__))

# 字体常量
FONT_CN = "SimSun, 宋体, serif"
FONT_EN = "'Times New Roman', serif"

def svg_header(w, h):
    return f'<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" font-family="{FONT_CN}">\n'

def svg_footer():
    return '</svg>\n'

def box(x, y, w, h, label, sub="", fontsize=14):
    """无填充矩形框 + 居中标签（sub 支持多行，用 \n 分隔）"""
    s = f'  <rect x="{x}" y="{y}" width="{w}" height="{h}" fill="white" stroke="black" stroke-width="1.2"/>\n'
    cx = x + w/2
    cy = y + h/2
    if sub:
        sub_lines = sub.split("\n")
        s += f'  <text x="{cx}" y="{cy-6}" text-anchor="middle" font-size="{fontsize}" fill="black">{label}</text>\n'
        for i, line in enumerate(sub_lines):
            s += f'  <text x="{cx}" y="{cy+12+i*14}" text-anchor="middle" font-size="{fontsize-3}" fill="black">{line}</text>\n'
    else:
        s += f'  <text x="{cx}" y="{cy+5}" text-anchor="middle" font-size="{fontsize}" fill="black">{label}</text>\n'
    return s

def arrow_down(x, y1, y2):
    """向下箭头"""
    return f'  <line x1="{x}" y1="{y1}" x2="{x}" y2="{y2-4}" stroke="black" stroke-width="1.2"/>\n  <polygon points="{x-4},{y2-4} {x+4},{y2-4} {x},{y2}" fill="black"/>\n'

def arrow_right(x1, x2, y):
    """向右箭头"""
    return f'  <line x1="{x1}" y1="{y}" x2="{x2-4}" y2="{y}" stroke="black" stroke-width="1.2"/>\n  <polygon points="{x2-4},{y-4} {x2-4},{y+4} {x2},{y}" fill="black"/>\n'

def line(x1, y1, x2, y2):
    return f'  <line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="black" stroke-width="1.2"/>\n'

def text(x, y, content, anchor="middle", size=14, font=FONT_CN):
    return f'  <text x="{x}" y="{y}" text-anchor="{anchor}" font-size="{size}" font-family="{font}" fill="black">{content}</text>\n'

def circle_node(cx, cy, r, label):
    s = f'  <circle cx="{cx}" cy="{cy}" r="{r}" fill="white" stroke="black" stroke-width="1.2"/>\n'
    s += text(cx, cy+5, label, size=13)
    return s

def diamond(cx, cy, w, h, label):
    pts = f"{cx},{cy-h/2} {cx+w/2},{cy} {cx},{cy+h/2} {cx-w/2},{cy}"
    s = f'  <polygon points="{pts}" fill="white" stroke="black" stroke-width="1.2"/>\n'
    s += text(cx, cy+5, label, size=12)
    return s


# ============ 图1 七层分层架构图 ============
def fig1():
    W, H = 880, 760
    s = svg_header(W, H)
    s += text(W/2, 28, "图1  Sharon 七层分层架构", size=15)
    # 主体 7 层（每层用主标题 + 多行 sub）
    layers = [
        ("① 启动层 Entry", ["启动入口 · 公共 API 导出"]),
        ("② 编排层 Orchestration", ["WorkflowEngine · stateStack 状态栈", "lastSystemState 跨任务状态 · 模块注册表"]),
        ("③ 执行层 Execution", ["EFSM 状态机驱动器 · 单锚点内部循环", "锚点间转移工厂"]),
        ("④ 能力层 Capability", ["10 个能力模块（按统一契约注册）：", "LLM / 上下文构造 / 实体 / 工作目录同步 /", "锚点分析 / 锚点规划 / 工具注册 / 验证 / 快照 / 立场"]),
        ("⑤ 核心算法层 Core Algorithm", ["7 个纯函数式算法：", "锚点规划器 / 路线锚点规划器 / 锚点分析器 /", "路线规划器 / 验证器 / 立场转换器 / 重要性打分器"]),
        ("⑥ 存储层 Storage", ["内存实体仓库 · 工作目录落盘", "长期记忆 · 状态快照"]),
        ("⑦ 表现层 Presentation", ["终端界面 TUI · Web 可视化"]),
    ]
    x0, y0, bw, gap = 60, 60, 640, 16
    cy = y0
    centers = []
    for label, sub_lines in layers:
        bh = 56 + len(sub_lines) * 16  # 动态高度
        s += f'  <rect x="{x0}" y="{cy}" width="{bw}" height="{bh}" fill="white" stroke="black" stroke-width="1.2"/>\n'
        cx = x0 + bw/2
        s += f'  <text x="{cx}" y="{cy+22}" text-anchor="middle" font-size="13" fill="black">{label}</text>\n'
        for i, line in enumerate(sub_lines):
            s += f'  <text x="{cx}" y="{cy+42+i*16}" text-anchor="middle" font-size="10" fill="black">{line}</text>\n'
        centers.append((cy, cy+bh))
        cy += bh + gap
    # 层间向下箭头
    for i in range(len(centers)-1):
        ax = x0 + bw/2
        s += arrow_down(ax, centers[i][1], centers[i+1][0])
    # 右侧事件总线
    bx, by = 740, 60
    bw2 = 60
    bh2 = centers[-1][1] - 60
    s += f'  <rect x="{bx}" y="{by}" width="{bw2}" height="{bh2}" fill="white" stroke="black" stroke-width="1.2" stroke-dasharray="4,3"/>\n'
    s += f'  <text x="{bx+bw2/2}" y="{by+bh2/2}" text-anchor="middle" font-size="13" fill="black" transform="rotate(-90 {bx+bw2/2} {by+bh2/2})">AgentEvent 事件总线</text>\n'
    for i in range(len(centers)):
        midy = (centers[i][0]+centers[i][1])/2
        s += f'  <line x1="{x0+bw}" y1="{midy}" x2="{bx}" y2="{midy}" stroke="black" stroke-width="0.8" stroke-dasharray="2,2"/>\n'
    s += text(W/2, H-18, "箭头自上而下无反向依赖；事件总线横切各层", size=12)
    s += svg_footer()
    return s


# ============ 图2 锚点规划树示意图 ============
def fig2():
    W, H = 700, 480
    s = svg_header(W, H)
    s += text(W/2, 28, "图2  锚点规划树（递归二分，maxDepth=2）", size=15)
    # 坐标布局
    # depth1: 3a (左上), 3b (右上)
    # depth0: 2a (中上)
    # baseline: 1a (左下), 1b (右下)
    y_base = 380
    y_d0 = 260
    y_d1 = 140
    x_1a, x_1b = 120, 580
    x_2a = (x_1a + x_1b) / 2
    x_3a = (x_1a + x_2a) / 2
    x_3b = (x_2a + x_1b) / 2
    r = 26
    # 连线（先画线再画节点，避免被节点遮盖）
    # 1a-2a, 2a-1b 基线
    s += line(x_1a, y_base, x_2a, y_d0)
    s += line(x_2a, y_d0, x_1b, y_base)
    # 3a-1a, 3a-2a 子路径
    s += line(x_3a, y_d1, x_1a, y_base)
    s += line(x_3a, y_d1, x_2a, y_d0)
    # 3b-2a, 3b-1b 子路径
    s += line(x_3b, y_d1, x_2a, y_d0)
    s += line(x_3b, y_d1, x_1b, y_base)
    # 节点
    s += circle_node(x_1a, y_base, r, "1a")
    s += circle_node(x_1b, y_base, r, "1b")
    s += circle_node(x_2a, y_d0, r, "2a")
    s += circle_node(x_3a, y_d1, r-3, "3a")
    s += circle_node(x_3b, y_d1, r-3, "3b")
    # 节点说明
    s += text(x_1a, y_base+r+18, "起始锚点", size=11)
    s += text(x_1b, y_base+r+18, "最终锚点", size=11)
    s += text(x_2a, y_d0+r+18, "中间锚点 (depth 0)", size=11)
    s += text(x_3a, y_d1+r+15, "depth 1", size=10)
    s += text(x_3b, y_d1+r+15, "depth 1", size=10)
    # 路径标签
    s += text((x_1a+x_2a)/2, (y_base+y_d0)/2 - 8, "r2", size=11, font=FONT_EN)
    s += text((x_2a+x_1b)/2, (y_d0+y_base)/2 - 8, "r3", size=11, font=FONT_EN)
    s += text((x_1a+x_1b)/2, y_base+50, "r1 (1a → 1b 基线)", size=11, font=FONT_EN)
    # 深度标注
    s += text(40, y_d1+5, "depth 1", size=11, anchor="start")
    s += text(40, y_d0+5, "depth 0", size=11, anchor="start")
    s += text(40, y_base+5, "depth 基线", size=11, anchor="start")
    # 说明
    s += text(W/2, H-15, "1a → 3a → 2a → 3b → 1b，共 1+2×2=5 段，与 maxSegments=5 对齐", size=11)
    s += svg_footer()
    return s


# ============ 图3 4 步 anchor inner loop 流程图 ============
def fig3():
    W, H = 860, 440
    s = svg_header(W, H)
    s += text(W/2, 28, "图3  锚点到锚点状态转移（4 步 anchor inner loop）", size=15)
    # 4 步水平排列
    y_box = 90
    bw, bh = 160, 70
    gap = 24
    x_start = 40
    steps = [
        ("步 1  capture-input", "捕获输入\npush 快照"),
        ("步 2  build-and-call", "拼 prompt\n调 LLM stream"),
        ("步 3  execute-tools", "执行 tool_calls"),
        ("步 4  emit-and-stance", "输出结果\n转系统立场"),
    ]
    centers_x_right = []
    cx = x_start
    step_mids = []
    for tag, desc in steps:
        s += box(cx, y_box, bw, bh, tag, desc, fontsize=11)
        step_mids.append(cx + bw/2)
        centers_x_right.append(cx + bw)
        cx += bw + gap
    # 步骤间向右箭头
    for i in range(len(centers_x_right)-1):
        s += arrow_right(centers_x_right[i], centers_x_right[i]+gap, y_box+bh/2)
    # 步4 底部中心 → 验证菱形（竖线 + 箭头）
    last_mid = step_mids[-1]
    dia_x = W/2
    dia_y = 290
    s += f'  <line x1="{last_mid}" y1="{y_box+bh}" x2="{last_mid}" y2="{dia_y-50}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <line x1="{last_mid}" y1="{dia_y-50}" x2="{dia_x}" y2="{dia_y-50}" stroke="black" stroke-width="1.2"/>\n'
    s += arrow_down(dia_x, dia_y-50, dia_y-35)
    # 验证菱形
    s += diamond(dia_x, dia_y, 180, 70, "验证目标锚点状态")
    # 通过分支（右）
    s += f'  <line x1="{dia_x+90}" y1="{dia_y}" x2="{W-60}" y2="{dia_y}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <polygon points="{W-60-4},{dia_y-4} {W-60-4},{dia_y+4} {W-60},{dia_y}" fill="black"/>\n'
    s += text(dia_x+95, dia_y-8, "通过", size=12, anchor="start")
    s += text(W-55, dia_y+20, "进入下一锚点", size=11, anchor="end")
    # 失败分支（左）
    s += f'  <line x1="{dia_x-90}" y1="{dia_y}" x2="{60}" y2="{dia_y}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <polygon points="{60+4},{dia_y-4} {60+4},{dia_y+4} {60},{dia_y}" fill="black"/>\n'
    s += text(dia_x-95, dia_y-8, "失败", size=12, anchor="end")
    s += text(65, dia_y+20, "pop 快照\n备用路径重规划", size=11, anchor="start")
    # 输入标签
    s += text(x_start, y_box-15, "输入: anchorA, anchorB", size=11, anchor="start", font=FONT_EN)
    # 底部说明
    s += text(W/2, H-15, "每对锚点 (A→B) 执行一次循环；失败则受控回退到上一稳定锚点", size=11)
    s += svg_footer()
    return s


# ============ 图4 子规划递归流程图 ============
def fig4():
    W, H = 760, 520
    s = svg_header(W, H)
    s += text(W/2, 28, "图4  子规划递归流程", size=15)
    # 流程节点
    y = 70
    bw, bh = 320, 50
    cx = W/2
    # 开始
    s += box(cx-bw/2, y, bw, bh, "开始：端点 (1a)(1b)", "", fontsize=13)
    y += bh + 30
    s += arrow_down(cx, y-30, y)
    # 锚点分析
    s += box(cx-bw/2, y, bw, bh, "情景状态锚点分析器", "分析 (1a)(1b) 两端数据实体", fontsize=12)
    y += bh + 30
    s += arrow_down(cx, y-30, y)
    # 路径规划
    s += box(cx-bw/2, y, bw, bh, "任务路线规划器", "规划 1a→1b 可实现路径", fontsize=12)
    y += bh + 30
    s += arrow_down(cx, y-30, y)
    # 中间锚点判定
    s += box(cx-bw/2, y, bw, bh, "路线锚点规划器", "判定是否新增中间锚点 2a", fontsize=12)
    y += bh + 40
    s += arrow_down(cx, y-40, y)
    # 判定菱形
    dia_w, dia_h = 180, 70
    s += diamond(cx, y+dia_h/2, dia_w, dia_h, "需要新增锚点?")
    dia_cy = y + dia_h/2
    y += dia_h + 30
    # 是分支（左：递归子规划）
    bx_left = 120
    s += f'  <line x1="{cx-dia_w/2}" y1="{dia_cy}" x2="{bx_left+bw/2}" y2="{dia_cy}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <line x1="{bx_left+bw/2}" y1="{dia_cy}" x2="{bx_left+bw/2}" y2="{dia_cy+60}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <polygon points="{bx_left+bw/2-4},{dia_cy+60-4} {bx_left+bw/2+4},{dia_cy+60-4} {bx_left+bw/2},{dia_cy+60}" fill="black"/>\n'
    s += text(cx-dia_w/2-10, dia_cy-8, "是", size=12, anchor="end")
    s += box(bx_left, dia_cy+60, bw, bh, "递归子规划", "(1a)(2a) 与 (2a)(1b)", fontsize=12)
    # 否分支（右：确认可行）
    bx_right = W - 120 - bw
    s += f'  <line x1="{cx+dia_w/2}" y1="{dia_cy}" x2="{bx_right+bw/2}" y2="{dia_cy}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <line x1="{bx_right+bw/2}" y1="{dia_cy}" x2="{bx_right+bw/2}" y2="{dia_cy+60}" stroke="black" stroke-width="1.2"/>\n'
    s += f'  <polygon points="{bx_right+bw/2-4},{dia_cy+60-4} {bx_right+bw/2+4},{dia_cy+60-4} {bx_right+bw/2},{dia_cy+60}" fill="black"/>\n'
    s += text(cx+dia_w/2+10, dia_cy-8, "否", size=12, anchor="start")
    s += box(bx_right, dia_cy+60, bw, bh, "路径确认可行", "结束本层规划", fontsize=12)
    # 底部说明
    s += text(W/2, H-15, "递归直到所有路径确认可行；maxDepth=2 保证有限步终止", size=11)
    s += svg_footer()
    return s


def main():
    for idx, fn in enumerate([fig1, fig2, fig3, fig4], 1):
        svg = fn()
        path = os.path.join(OUT_DIR, f"fig{idx}.svg")
        with open(path, "w", encoding="utf-8") as f:
            f.write(svg)
        print(f"生成: {path} ({len(svg)} 字节)")

if __name__ == "__main__":
    main()
