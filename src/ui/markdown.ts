import { stripAnsi, visibleWidth } from "./ansi.js";

export type MarkdownStyle = "bold" | "italic" | "code" | "link" | "strikethrough";

export interface MarkdownStyleSpan {
  style: MarkdownStyle;
  start: number;
  end: number;
}

export interface MarkdownLinkSpan {
  url: string;
  start: number;
  end: number;
}

export interface MarkdownIR {
  text: string;
  styles: MarkdownStyleSpan[];
  links: MarkdownLinkSpan[];
}

export type RenderStyleMarker = {
  open: string;
  close: string;
};

export type RenderStyleMap = Partial<Record<MarkdownStyle, RenderStyleMarker>>;

const STYLE_ORDER: MarkdownStyle[] = [
  "code",
  "bold",
  "italic",
  "strikethrough",
  "link",
];

const STYLE_RANK = new Map<MarkdownStyle, number>(
  STYLE_ORDER.map((style, index) => [style, index]),
);

function parseMarkdown(text: string): MarkdownIR {
  const styles: MarkdownStyleSpan[] = [];
  const links: MarkdownLinkSpan[] = [];
  
  let processedText = text;
  
  const codeBlockRegex = /```[\s\S]*?```/g;
  let match;
  while ((match = codeBlockRegex.exec(text)) !== null) {
    styles.push({
      style: "code",
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  
  const inlineCodeRegex = /`[^`]+`/g;
  while ((match = inlineCodeRegex.exec(text)) !== null) {
    const isInsideCodeBlock = styles.some(
      s => s.style === "code" && match!.index >= s.start && match!.index < s.end
    );
    if (!isInsideCodeBlock) {
      styles.push({
        style: "code",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  
  const boldRegex = /\*\*(.+?)\*\*/g;
  while ((match = boldRegex.exec(text)) !== null) {
    const isInsideCode = styles.some(
      s => (s.style === "code") && match!.index >= s.start && match!.index < s.end
    );
    if (!isInsideCode) {
      styles.push({
        style: "bold",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  
  const italicRegex = /\*(.+?)\*/g;
  while ((match = italicRegex.exec(text)) !== null) {
    const isInsideOther = styles.some(
      s => (s.style === "code" || s.style === "bold") && 
           match!.index >= s.start && match!.index < s.end
    );
    if (!isInsideOther) {
      styles.push({
        style: "italic",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  
  const linkRegex = /\[(.+?)\]\((https?:\/\/[^)]+)\)/g;
  while ((match = linkRegex.exec(text)) !== null) {
    links.push({
      url: match[2],
      start: match.index,
      end: match.index + match[0].length,
    });
    styles.push({
      style: "link",
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  
  const strikethroughRegex = /~~(.+?)~~/g;
  while ((match = strikethroughRegex.exec(text)) !== null) {
    const isInsideOther = styles.some(
      s => (s.style === "code" || s.style === "bold" || s.style === "italic" || s.style === "link") && 
           match!.index >= s.start && match!.index < s.end
    );
    if (!isInsideOther) {
      styles.push({
        style: "strikethrough",
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }

  return { text, styles, links };
}

function sortStyleSpans(spans: MarkdownStyleSpan[]): MarkdownStyleSpan[] {
  return [...spans].sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    if (a.end !== b.end) {
      return b.end - a.end;
    }
    return (STYLE_RANK.get(a.style) ?? 0) - (STYLE_RANK.get(b.style) ?? 0);
  });
}

export function renderMarkdownWithMarkers(
  ir: MarkdownIR,
  options: {
    styleMarkers: RenderStyleMap;
    escapeText: (text: string) => string;
  }
): string {
  const text = ir.text ?? "";
  if (!text) {
    return "";
  }

  const styleMarkers = options.styleMarkers;
  const styled = sortStyleSpans(ir.styles.filter((span) => Boolean(styleMarkers[span.style])));

  const boundaries = new Set<number>();
  boundaries.add(0);
  boundaries.add(text.length);

  const startsAt = new Map<number, MarkdownStyleSpan[]>();
  for (const span of styled) {
    if (span.start === span.end) {
      continue;
    }
    boundaries.add(span.start);
    boundaries.add(span.end);
    const bucket = startsAt.get(span.start);
    if (bucket) {
      bucket.push(span);
    } else {
      startsAt.set(span.start, [span]);
    }
  }

  const points = [...boundaries].sort((a, b) => a - b);
  const stack: { close: string; end: number }[] = [];
  let out = "";

  for (let i = 0; i < points.length; i += 1) {
    const pos = points[i];

    while (stack.length && stack[stack.length - 1]?.end === pos) {
      const item = stack.pop();
      if (item) {
        out += item.close;
      }
    }

    const openingStyles = startsAt.get(pos);
    if (openingStyles) {
      openingStyles.sort((a, b) => {
        if (a.end !== b.end) {
          return b.end - a.end;
        }
        return (STYLE_RANK.get(a.style) ?? 0) - (STYLE_RANK.get(b.style) ?? 0);
      });

      for (const span of openingStyles) {
        const marker = styleMarkers[span.style];
        if (!marker) {
          continue;
        }
        out += marker.open;
        stack.push({ close: marker.close, end: span.end });
      }
    }

    const next = points[i + 1];
    if (next === undefined) {
      break;
    }
    if (next > pos) {
      out += options.escapeText(text.slice(pos, next));
    }
  }

  return out;
}

export function renderSimpleMarkdown(text: string): string {
  const ir = parseMarkdown(text);
  
  return renderMarkdownWithMarkers(ir, {
    styleMarkers: {
      bold: { open: "\x1b[1m", close: "\x1b[22m" },
      italic: { open: "\x1b[3m", close: "\x1b[23m" },
      code: { open: "\x1b[36m", close: "\x1b[39m" },
      link: { open: "\x1b[4;34m", close: "\x1b[24;39m" },
      strikethrough: { open: "\x1b[9m", close: "\x1b[29m" },
    },
    escapeText: (t) => t,
  });
}
