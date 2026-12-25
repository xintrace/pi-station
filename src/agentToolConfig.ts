export const BUILTIN_AGENT_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls", "contact_supervisor"] as const;

export interface AgentToolExtensionInfo {
  name?: string | null;
  path?: string | null;
  tools?: readonly string[] | null;
}

export interface AgentToolCatalog {
  /** 内置工具候选 */
  builtin: string[];
  /** 已启用扩展声明的工具 */
  extension: { name: string; tool: string }[];
  /** 当前环境下可安全写入 tools 白名单的工具名 */
  available: string[];
}

/**
 * 汇总子代理可用的工具候选。
 * 扩展工具只有在对应扩展已启用（effectiveExts）时才计入可用集合；
 * 未启用扩展提供的工具不能写入 tools，否则前台子代理会因工具缺失直接启动失败。
 */
export function buildAgentToolCatalog(
  extensions: readonly AgentToolExtensionInfo[],
  enabledExtPaths: readonly string[],
  extraTools: readonly string[] = [],
): AgentToolCatalog {
  const enabled = new Set(enabledExtPaths.filter((p): p is string => typeof p === "string" && p.length > 0));
  const extension: { name: string; tool: string }[] = [];
  const seen = new Set<string>();
  for (const item of extensions) {
    if (!item.path || !enabled.has(item.path)) continue;
    for (const tool of item.tools ?? []) {
      if (!tool || seen.has(tool)) continue;
      seen.add(tool);
      extension.push({ name: item.name || item.path, tool });
    }
  }
  const available = [...BUILTIN_AGENT_TOOLS, ...extension.map((x) => x.tool)];
  for (const tool of extraTools) {
    if (tool && !available.includes(tool)) available.push(tool);
  }
  return { builtin: [...BUILTIN_AGENT_TOOLS], extension, available };
}

/** tools 白名单中既不是内置工具、也不由当前已启用扩展提供的工具名 */
export function unavailableAgentTools(
  draftTools: readonly string[],
  catalog: Pick<AgentToolCatalog, "available">,
): string[] {
  const available = new Set(catalog.available);
  return [...new Set(draftTools)].filter((tool) => !available.has(tool));
}

export function toggleToolInList(current: readonly string[], tool: string): string[] {
  return current.includes(tool) ? current.filter((t) => t !== tool) : [...current, tool];
}
