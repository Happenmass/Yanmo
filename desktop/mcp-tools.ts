import { HistoryQueryError, HistoryQueryService } from './history-query';
import { APP_CATEGORIES, TERM_GROUPS, type McpLastCall } from './shared';

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export interface McpCallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface McpToolRegistry {
  listTools(): McpToolDescriptor[];
  callTool(name: string, rawArgs: unknown): Promise<McpCallToolResult>;
}

type SchemaNode = Record<string, unknown>;

const CATEGORY_ENUM = [...APP_CATEGORIES];
const LEXICON_GROUPS = Object.keys(TERM_GROUPS);

const TOOL_DESCRIPTORS: McpToolDescriptor[] = [
  {
    name: 'yanmo_get_status',
    description: '检查言墨本地历史状态、本地时区与今日日期、数据时间跨度、是否保存文稿/截屏、跨端同步及截图访问权限。建议每次查询前首调。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'yanmo_get_activity_overview',
    description: '按日或时间区间（最多31天）获取用户语音输入宏观概览、分应用统计、自动聚类的工作/沟通片段（sessions）及命中热词。默认查询今天。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', minLength: 1, description: 'today | yesterday | last_24h | last_7d | YYYY-MM-DD' },
        start_date: { type: 'string', minLength: 1, description: '开始日期 YYYY-MM-DD' },
        end_date: { type: 'string', minLength: 1, description: '结束日期 YYYY-MM-DD' },
        include_sessions: { type: 'boolean', description: '是否聚合成应用会话片段，默认 true' },
        session_gap_minutes: { type: 'integer', minimum: 1, maximum: 120, description: '会话分段间隔分钟数，默认 10' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'yanmo_list_inputs',
    description: '按时间、应用、分类、设备或是否有截屏分页浏览输入文稿索引（不返回图片字节）。',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', minLength: 1, description: 'today | yesterday | last_24h | last_7d | YYYY-MM-DD | ISO8601' },
        to: { type: 'string', minLength: 1, description: 'YYYY-MM-DD | ISO8601' },
        app: { type: 'string' },
        category: { type: 'string', enum: CATEGORY_ENUM },
        source_device: { type: 'string' },
        has_screenshot: { type: 'boolean' },
        user_edited_only: { type: 'boolean' },
        order: { type: 'string', enum: ['desc', 'asc'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string', minLength: 1 },
        max_text_chars: { type: 'integer', minimum: 0, maximum: 4000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'yanmo_search_inputs',
    description: '全历史关键词搜索（多词 AND + FTS5 trigram + 短词兜底），默认自动利用个人词库别名互扩（如 Yanmo↔言墨）。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1 },
        scope: { type: 'array', minItems: 1, items: { type: 'string', enum: ['text', 'original'] }, description: '默认 ["text"]' },
        expand_lexicon_aliases: { type: 'boolean', description: '默认 true' },
        from: { type: 'string', minLength: 1 },
        to: { type: 'string', minLength: 1 },
        app: { type: 'string' },
        category: { type: 'string', enum: CATEGORY_ENUM },
        has_screenshot: { type: 'boolean' },
        sort: { type: 'string', enum: ['relevance', 'newest', 'oldest'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        cursor: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'yanmo_get_input_detail',
    description: '读取 1–10 条文稿完整正文、媒体状态及可选原始 ASR 对照；单条查询时可附带前后相邻 N 条输入以还原口述碎片上下文。',
    inputSchema: {
      type: 'object',
      required: ['ids'],
      properties: {
        ids: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1 } },
        context_before: { type: 'integer', minimum: 0, maximum: 10 },
        context_after: { type: 'integer', minimum: 0, maximum: 10 },
        same_app_only: { type: 'boolean' },
        include_raw_asr: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'yanmo_get_screenshot',
    description: '按需读取指定文稿结束录音时的屏幕截图（自动从 AVIF 转 JPEG/PNG，必要时自动从同步节点拉取解密 Android 端截图）。支持三档缩放与归一化区域裁剪。',
    inputSchema: {
      type: 'object',
      required: ['manuscript_id'],
      properties: {
        manuscript_id: { type: 'string', minLength: 1 },
        detail: { type: 'string', enum: ['thumbnail', 'standard', 'full'] },
        crop: {
          type: 'object',
          required: ['x', 'y', 'width', 'height'],
          properties: {
            x: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
            y: { type: 'number', minimum: 0, exclusiveMaximum: 1 },
            width: { type: 'number', minimum: 0.01, maximum: 1 },
            height: { type: 'number', minimum: 0.01, maximum: 1 },
          },
          additionalProperties: false,
        },
        fetch_remote: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'yanmo_get_lexicon',
    description: '读取用户的个人词库（专有名词、项目代号、别名与最近命中时间），用于快速理解专名语境与扩展搜索词。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', enum: LEXICON_GROUPS },
        query: { type: 'string' },
        sort: { type: 'string', enum: ['recent_matched', 'most_matched', 'newest'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
];

function validateBySchema(schema: SchemaNode, value: unknown, path = 'args'): void {
  const type = schema.type as string | undefined;
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须是 JSON 对象。`);
    }
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, SchemaNode>;
    const required = (schema.required ?? []) as string[];
    for (const key of required) {
      if (obj[key] === undefined) throw new HistoryQueryError('INVALID_PARAMS', `缺少必填参数 ${key}。`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!Object.hasOwn(props, key)) throw new HistoryQueryError('INVALID_PARAMS', `不支持的参数: ${key}`);
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (obj[key] !== undefined) validateBySchema(propSchema, obj[key], key);
    }
    return;
  }

  if (type === 'string') {
    if (typeof value !== 'string') throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须是字符串。`);
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 不能为空。`);
    }
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须是布尔值。`);
  } else if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value))) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须是有效${type === 'integer' ? '整数' : '数字'}。`);
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 不能小于 ${schema.minimum}。`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 不能大于 ${schema.maximum}。`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须小于 ${schema.exclusiveMaximum}。`);
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) throw new HistoryQueryError('INVALID_PARAMS', `${path} 必须是数组。`);
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 至少包含 ${schema.minItems} 项。`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      throw new HistoryQueryError('INVALID_PARAMS', `${path} 最多包含 ${schema.maxItems} 项。`);
    }
    if (schema.items) {
      value.forEach((item, idx) => validateBySchema(schema.items as SchemaNode, item, `${path}[${idx}]`));
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new HistoryQueryError('INVALID_PARAMS', `${path} 取值无效，仅支持: ${schema.enum.join(', ')}`);
  }
}

const jsonResult = (payload: unknown): McpCallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
});

/** Creates the 7-tool read-only MCP registry backed by HistoryQueryService. */
export function createMcpToolRegistry(
  query: HistoryQueryService,
  onToolCall?: (call: McpLastCall) => void,
): McpToolRegistry {
  const byName = new Map(TOOL_DESCRIPTORS.map(d => [d.name, d]));
  const handlers: Record<string, (args: Record<string, unknown>) => Promise<McpCallToolResult>> = {
    yanmo_get_status: async () => jsonResult(query.getStatus()),
    yanmo_get_activity_overview: async args => jsonResult(query.getActivityOverview(args as Parameters<HistoryQueryService['getActivityOverview']>[0])),
    yanmo_list_inputs: async args => jsonResult(query.listInputs(args as Parameters<HistoryQueryService['listInputs']>[0])),
    yanmo_search_inputs: async args => jsonResult(query.searchInputs(args as Parameters<HistoryQueryService['searchInputs']>[0])),
    yanmo_get_input_detail: async args => jsonResult(query.getInputDetail(args as Parameters<HistoryQueryService['getInputDetail']>[0])),
    yanmo_get_screenshot: async args => {
      const shot = await query.getScreenshot(args as Parameters<HistoryQueryService['getScreenshot']>[0]);
      return {
        content: [
          { type: 'text', text: JSON.stringify(shot.metadata) },
          { type: 'image', mimeType: shot.mimeType, data: shot.dataBase64 },
        ],
      };
    },
    yanmo_get_lexicon: async args => jsonResult(query.getLexicon(args as Parameters<HistoryQueryService['getLexicon']>[0])),
  };

  return {
    listTools: () => TOOL_DESCRIPTORS,

    async callTool(name: string, rawArgs: unknown): Promise<McpCallToolResult> {
      let ok = false;
      try {
        const descriptor = byName.get(name);
        const handler = handlers[name];
        if (!descriptor || !handler) {
          throw new HistoryQueryError('INVALID_PARAMS', `未知的 MCP 工具: ${name}`);
        }
        const normalizedArgs = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
        validateBySchema(descriptor.inputSchema, normalizedArgs);
        const result = await handler(normalizedArgs as Record<string, unknown>);
        ok = true;
        return result;
      } catch (error) {
        const code = error instanceof HistoryQueryError ? error.code : 'INTERNAL_ERROR';
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error_code: code, message: (error as Error).message || '查询失败。' }) }],
        };
      } finally {
        onToolCall?.({ atMs: Date.now(), tool: name, ok });
      }
    },
  };
}
