/**
 * cmd-pallet — command slug naming helper (leaf module with zero heavy imports)
 */

export function grokCommandName(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
