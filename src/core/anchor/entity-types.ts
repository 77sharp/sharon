/**
 * 实体类型枚举
 *
 * spec eliminate-string-hardcoding Task 2：
 * 替换散落在 10+ 个文件中的实体类型字符串字面量。
 * 引用方式：`e.type === EntityTypes.USER_INPUT`
 */

export enum EntityTypes {
  USER_INPUT = 'user_input',
  USER_ENTITY = 'user_entity',
  USER_PROFILE = 'user_profile',
  SYSTEM_STANCE = 'system_stance',
  DRAFT_OUTPUT = 'draft_output',
  FINAL_OUTPUT = 'final_output',
  TOOL_RESULT = 'tool_result',
  FILE = 'file',
  DOCUMENT = 'document',
  IMAGE = 'image',
  INTERMEDIATE_DATA = 'intermediate_data',
  MEMORY = 'memory',
  PLAN = 'plan',
}

/** 用户相关（user_input 消息 + user_entity 持久主体 + user_profile 画像子内容） */
export const UserInputTypes = [
  EntityTypes.USER_INPUT,
  EntityTypes.USER_ENTITY,
  EntityTypes.USER_PROFILE,
] as const;

/** 输出相关 */
export const OutputTypes = [EntityTypes.DRAFT_OUTPUT, EntityTypes.FINAL_OUTPUT] as const;

/** 文件类 */
export const FileTypes = [EntityTypes.FILE, EntityTypes.DOCUMENT, EntityTypes.IMAGE] as const;
