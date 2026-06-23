export interface RunStreamState {
  contentText: string;
  displayText: string;
  hasToolCalls: boolean;
}

const CJK_REGEX = /[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/;

function hasCJK(text: string): boolean {
  return CJK_REGEX.test(text);
}

function extractFinalContent(text: string): string | null {
  const finalMatch = text.match(/<final>([\s\S]*?)<\/final>/);
  if (finalMatch) return finalMatch[1].trim();

  const openFinalMatch = text.match(/<final>([\s\S]*)/);
  if (openFinalMatch) return openFinalMatch[1].trim();

  return null;
}

function stripKnownThinkingTags(text: string): { stripped: string; hadTags: boolean } {
  let result = text;
  let hadTags = false;

  const thinkParenPattern = /<think\([^>]*\)>[\s\S]*?<\/think\(\)\b/g;
  if (thinkParenPattern.test(result)) {
    hadTags = true;
    result = result.replace(thinkParenPattern, '');
  }

  const openThinkParenPattern = /<think\([^>]*\)>[\s\S]*/;
  if (openThinkParenPattern.test(result)) {
    hadTags = true;
    result = result.replace(openThinkParenPattern, '');
  }

  const thinkTagPattern = /<think\b[\s\S]*?<\/think\b/g;
  if (thinkTagPattern.test(result)) {
    hadTags = true;
    result = result.replace(thinkTagPattern, '');
  }

  const openThinkTagPattern = /<think\b[\s\S]*/;
  if (openThinkTagPattern.test(result)) {
    hadTags = true;
    result = result.replace(openThinkTagPattern, '');
  }

  const thinkingTagPattern = /<thinking\b[\s\S]*?<\/thinking\b/g;
  if (thinkingTagPattern.test(result)) {
    hadTags = true;
    result = result.replace(thinkingTagPattern, '');
  }

  const openThinkingTagPattern = /<thinking\b[\s\S]*/;
  if (openThinkingTagPattern.test(result)) {
    hadTags = true;
    result = result.replace(openThinkingTagPattern, '');
  }

  return { stripped: result.trim(), hadTags };
}

function isPureThinking(text: string): boolean {
  if (!text || text.length < 10) return false;

  const lines = text.split('\n');
  let thinkingLineCount = 0;
  let totalNonEmptyLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    totalNonEmptyLines++;

    const isThinkingLine =
      /^(?:The user|Based on|My persona|I should|I need|I will|I don'"'"'t need|Since this|The best|Plan:|Step \d|First,|Next,|Then,|Finally,)/i.test(trimmed) ||
      /^\d+\.\s+(?:\*\*)?[A-Z]/.test(trimmed) ||
      /^\*{0,2}(?:Analyze|Check|Determine|Formulate|Plan|Execution|Response|Answer|Output|Result|Solution|Drafting the response|Context check|Analysis|Reasoning)\*{0,2}:/i.test(trimmed) ||
      /^Plan:\s*$/.test(trimmed) ||
      /^I should (?:address|respond|greet|acknowledge|use|make|proceed)/i.test(trimmed) ||
      /^(?:This fits|This perfectly matches|This is a good approach|I will proceed|I should proceed)/i.test(trimmed);

    if (isThinkingLine) thinkingLineCount++;
  }

  if (totalNonEmptyLines === 0) return false;

  const ratio = thinkingLineCount / totalNonEmptyLines;
  const hasCJKContent = hasCJK(text);

  return ratio > 0.8 && !hasCJKContent;
}

function stripThinkingContent(text: string, truncated: boolean): string {
  let result = text.trim();

  const finalContent = extractFinalContent(result);
  if (finalContent !== null && finalContent.length > 0) {
    return finalContent;
  }

  const { stripped, hadTags } = stripKnownThinkingTags(result);

  if (hadTags) {
    if (stripped.length > 0) return stripped;

    if (truncated) return '';

    return isPureThinking(result) ? '' : result;
  }

  if (isPureThinking(stripped)) {
    return '';
  }

  if (hasCJK(stripped)) {
    const cjkIdx = stripped.search(CJK_REGEX);
    if (cjkIdx > 20) {
      for (let j = cjkIdx - 1; j >= 0; j--) {
        const ch = stripped[j];
        if (ch === '\n' || ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') {
          return stripped.substring(j + 1).trim();
        }
      }
      return stripped.substring(cjkIdx).trim();
    }

    return stripped;
  }

  const sectionPattern = /^\*{0,2}(?:Plan|Execution|Response|Answer|Output|Result|Solution|Drafting the response|Context check|Analysis|Reasoning)\*{0,2}:?\s*$/gm;
  let lastSectionEnd = -1;
  let match;
  while ((match = sectionPattern.exec(stripped)) !== null) {
    lastSectionEnd = match.index + match[0].length;
  }

  if (lastSectionEnd >= 0) {
    const afterSection = stripped.substring(lastSectionEnd);
    const paraBreakMatch = afterSection.match(/\n\s*\n/);
    if (paraBreakMatch && paraBreakMatch.index !== undefined) {
      const afterParaBreak = afterSection.substring(paraBreakMatch.index + paraBreakMatch[0].length);
      if (afterParaBreak.trim()) return afterParaBreak.trim();
    } else if (!truncated) {
      const trimmed = afterSection.replace(/^\s+/, '');
      if (trimmed.trim()) return trimmed.trim();
    } else {
      return '';
    }
  }

  return stripped.trim();
}

export class StreamAssembler {
  private runs: Map<string, RunStreamState> = new Map();

  ingestDelta(runId: string, text: string): string | null {
    const run = this.getOrCreateRun(runId);
    const prevDisplayText = run.displayText;

    run.contentText += text;

    const inThinkTag = /<think\([^>]*\)>/.test(run.contentText) && !/<\/think\(\)/.test(run.contentText);
    const inThinkTag2 = /<think\b/.test(run.contentText) && !/<\/think\b/.test(run.contentText);
    const inThinkingTag = /<thinking\b/.test(run.contentText) && !/<\/thinking\b/.test(run.contentText);

    if (inThinkTag || inThinkTag2 || inThinkingTag) {
      // Don't display content inside thinking tags during streaming
    } else {
      run.displayText += text;
    }

    if (run.displayText === prevDisplayText) {
      return null;
    }

    return run.displayText;
  }

  finalize(runId: string, hasToolCalls: boolean, fullContent: string, finishReason?: string | null): string | null {
    const run = this.runs.get(runId);
    this.runs.delete(runId);

    // 当有工具调用时，返回流式过程中累积的显示文本（即模型在决定调用工具前的推理内容）
    if (hasToolCalls) {
      const thinkingText = run?.displayText?.trim() || '';
      if (thinkingText.length > 0) {
        return thinkingText;
      }
      // 如果流式文本为空，尝试从 fullContent 中提取
      const truncated = finishReason === 'length';
      const result = stripThinkingContent(fullContent, truncated);
      return result.length > 0 ? result : null;
    }

    // 无工具调用时的正常处理
    const truncated = finishReason === 'length';
    const result = stripThinkingContent(fullContent, truncated);
    return result.length > 0 ? result : null;
  }

  clear(runId: string): void {
    this.runs.delete(runId);
  }

  getDisplayText(runId: string): string | null {
    const run = this.runs.get(runId);
    return run ? run.displayText : null;
  }

  private getOrCreateRun(runId: string): RunStreamState {
    let run = this.runs.get(runId);
    if (!run) {
      run = { contentText: '', displayText: '', hasToolCalls: false };
      this.runs.set(runId, run);
    }
    return run;
  }
}
