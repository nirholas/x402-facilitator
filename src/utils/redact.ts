/**
 * Remove URLs from an error message before it is logged or returned. viem
 * errors include the RPC URL, and hosted RPC URLs carry API keys in the path.
 */
export function redact(message: string | undefined, maxLength = 300): string | undefined {
  if (message === undefined) return undefined;
  const cleaned = message.replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, '[rpc-url]');
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}
