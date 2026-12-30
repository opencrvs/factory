export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[truncated ${text.length - max} characters]`;
}
