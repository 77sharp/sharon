/**
 * 步骤名 / 验证器名 枚举
 *
 * spec eliminate-string-hardcoding Task 2：
 * 替换散落在多文件中的步骤名字符串字面量。
 *
 * 步骤名（4 步主流程）：
 * - CAPTURE_INPUT:  捕获输入
 * - BUILD_AND_CALL: 构建并调用 LLM
 * - EXECUTE_TOOLS:  执行工具调用
 * - EMIT_AND_STANCE: 发出响应 + 设置 stance
 */

export enum StepNames {
  CAPTURE_INPUT = 'capture-input',
  BUILD_AND_CALL = 'build-and-call',
  EXECUTE_TOOLS = 'execute-tools',
  EMIT_AND_STANCE = 'emit-and-stance',
}

/** 7 个内置验证器名（spec execution-record-review） */
export enum VerifierNames {
  OUTPUT_EXISTS = 'output_exists',
  OUTPUT_NON_EMPTY = 'output_non_empty',
  OUTPUT_TYPE_MATCH = 'output_type_match',
  FILE_EXISTS = 'file_exists',
  FILE_IS_VALID = 'file_is_valid',
  OUTPUT_QUALITY = 'output_quality',
  STATE_MATCH = 'state_match',
}
