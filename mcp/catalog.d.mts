export interface ToolSpec {
  name: string;
  access: 'read' | 'edit';
  description: string;
  inputSchema: Record<string, unknown>;
}
export const TOOLS: ToolSpec[];
export const TOOL_NAMES: string[];
export const EDIT_TOOLS: Set<string>;
