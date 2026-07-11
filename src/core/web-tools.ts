import type { ToolResult } from '../types/agent.js';

function extractRealUrl(duckUrl: string): string {
  try {
    const match = duckUrl.match(/uddg=([^&]+)/);
    if (match) {
      return decodeURIComponent(match[1]);
    }
  } catch {}
  if (duckUrl.startsWith('//')) return 'https:' + duckUrl;
  if (duckUrl.startsWith('/')) return 'https://duckduckgo.com' + duckUrl;
  return duckUrl;
}

async function webSearchDuckDuckGo(query: string, maxResults: number): Promise<ToolResult> {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      return { success: false, data: null, error: `Search request failed: ${response.status}` };
    }

    const html = await response.text();

    const results: Array<{ title: string; url: string; snippet: string }> = [];
    const resultRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;

    while ((match = resultRegex.exec(html)) !== null && results.length < maxResults) {
      const url = extractRealUrl(match[1]);
      const title = match[2].replace(/<[^>]+>/g, '').trim();
      const snippet = match[3].replace(/<[^>]+>/g, '').trim();
      results.push({ title, url, snippet });
    }

    if (results.length === 0) {
      const linkRegex = /<a[^>]+rel="nofollow"[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      while ((match = linkRegex.exec(html)) !== null && results.length < maxResults) {
        const url = extractRealUrl(match[1]);
        const title = match[2].replace(/<[^>]+>/g, '').trim();
        results.push({ title, url, snippet: '' });
      }
    }

    if (results.length === 0) {
      return { success: false, data: null, error: 'No results found' };
    }

    const formatted = results.map((r, i) =>
      `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`
    ).join('\n\n');

    return { success: true, data: formatted };
  } catch (error) {
    return {
      success: false,
      data: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function webSearchBing(query: string, maxResults: number): Promise<ToolResult> {
  try {
    const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      return { success: false, data: null, error: `Search request failed: ${response.status}` };
    }

    const html = await response.text();

    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const liRegex = /<li[^>]*class="b_algo"[^>]*>([\s\S]*?)<\/li>/gi;
    let liMatch;

    while ((liMatch = liRegex.exec(html)) !== null && results.length < maxResults) {
      const liContent = liMatch[1];

      const h2Match = liContent.match(/<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/i);
      if (!h2Match) continue;

      const url = h2Match[1];
      const title = h2Match[2].replace(/<[^>]+>/g, '').trim();

      let snippet = '';
      const pMatch = liContent.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      if (pMatch) {
        snippet = pMatch[1].replace(/<[^>]+>/g, '').trim();
      }

      results.push({ title, url, snippet });
    }

    if (results.length === 0) {
      return { success: false, data: null, error: 'No results found' };
    }

    const formatted = results.map((r, i) =>
      `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`
    ).join('\n\n');

    return { success: true, data: formatted };
  } catch (error) {
    return {
      success: false,
      data: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function webSearchBaidu(query: string, maxResults: number): Promise<ToolResult> {
  try {
    const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${maxResults}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      return { success: false, data: null, error: `Search request failed: ${response.status}` };
    }

    const html = await response.text();

    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const divRegex = /<div[^>]*class="result[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="result|$)/gi;
    let divMatch;

    while ((divMatch = divRegex.exec(html)) !== null && results.length < maxResults) {
      const divContent = divMatch[1];

      const aMatch = divContent.match(/<h3[^>]*class="t"[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h3>/i);
      if (!aMatch) continue;

      const rawUrl = aMatch[1];

      const urlMatch = rawUrl.match(/http[s]?:\/\/[^"'\s]+/);
      const url = urlMatch ? urlMatch[0] : rawUrl;

      const title = aMatch[2].replace(/<[^>]+>/g, '').trim();

      let snippet = '';
      const spanMatch = divContent.match(/<span[^>]*class="content-right_[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      if (spanMatch) {
        snippet = spanMatch[1].replace(/<[^>]+>/g, '').trim();
      }

      results.push({ title, url, snippet });
    }

    if (results.length === 0) {
      return { success: false, data: null, error: 'No results found' };
    }

    const formatted = results.map((r, i) =>
      `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`
    ).join('\n\n');

    return { success: true, data: formatted };
  } catch (error) {
    return {
      success: false,
      data: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function webFetchPage(url: string, maxLength: number): Promise<ToolResult> {
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      return { success: false, data: null, error: `Fetch failed: ${response.status}` };
    }

    const html = await response.text();

    let text = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[\s\S]*?<\/footer>/gi, '')
      .replace(/<header[\s\S]*?<\/header>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

    if (text.length > maxLength) {
      text = text.substring(0, maxLength) + '... [truncated]';
    }

    return { success: true, data: text };
  } catch (error) {
    return {
      success: false,
      data: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

type SearchEngineFn = (query: string, maxResults: number) => Promise<ToolResult>;

const searchEngines: Array<{ name: string; fn: SearchEngineFn }> = [
  { name: 'DuckDuckGo', fn: webSearchDuckDuckGo },
  { name: 'Bing', fn: webSearchBing },
  { name: 'Baidu', fn: webSearchBaidu }
];

async function webSearchWithFallback(query: string, maxResults: number): Promise<ToolResult> {
  const errors: string[] = [];

  for (const engine of searchEngines) {
    const result = await engine.fn(query, maxResults);

    if (result.success) {
      if (errors.length > 0) {
        result.data = `[Searched via ${engine.name}]\n${result.data}`;
      }
      return result;
    }

    errors.push(`${engine.name}: ${result.error || 'Unknown error'}`);
  }

  return {
    success: false,
    data: null,
    error: `All search engines failed:\n${errors.map(e => `  - ${e}`).join('\n')}`
  };
}

export const webTools = {
  webSearch: {
    name: 'web_search',
    description:
      'Search the web using multiple search engines (DuckDuckGo, Bing, Baidu). ' +
      'Automatically falls back to alternative engines if one fails. ' +
      'Returns a list of search results with titles, URLs, and snippets (a tool_result entity). ' +
      'Use this to find INFORMATION on the internet when you need current data, facts, or references. ' +
      'Do NOT use this to download files — use execute_shell_command with curl/wget for downloads (produces a file entity).',
    produces: ['tool_result'],
    consumes: ['user_input'],
    parameters: {
      query: {
        type: 'string',
        description: 'Search query - keywords or phrases to search for'
      },
      max_results: {
        type: 'number',
        description: 'Maximum number of results to return (default: 5)',
        default: 5
      }
    },
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const query = String(args.query ?? '');
      const maxResults = args.max_results ? Number(args.max_results) : 5;

      if (!query) {
        return { success: false, data: null, error: 'Search query is required' };
      }

      return webSearchWithFallback(query, maxResults);
    }
  },

  webFetch: {
    name: 'web_fetch',
    description:
      'Fetch and extract text content from a web page URL. ' +
      'Use this to read the content of a web page found via web_search, or any URL the user provides. ' +
      'Returns the page text with HTML tags removed.',
    produces: ['tool_result'],
    consumes: ['user_input'],
    parameters: {
      url: {
        type: 'string',
        description: 'The URL of the web page to fetch'
      },
      max_length: {
        type: 'number',
        description: 'Maximum length of extracted text in characters (default: 5000)',
        default: 5000
      }
    },
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const url = String(args.url ?? '');
      const maxLength = args.max_length ? Number(args.max_length) : 5000;

      if (!url) {
        return { success: false, data: null, error: 'URL is required' };
      }

      return webFetchPage(url, maxLength);
    }
  }
};

export default webTools;
