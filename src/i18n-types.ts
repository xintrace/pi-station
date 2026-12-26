/** 翻译函数：把中文原文翻译为当前语言，支持 {name} 插值参数。 */
export type Translate = (message: string, params?: Record<string, string | number>) => string;

/** 消息键（本项目以中文原文作为键）。 */
export type MessageKey = string;
