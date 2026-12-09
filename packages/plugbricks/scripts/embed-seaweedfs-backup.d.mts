export const MANIFESTS: string[];
export function script(mode: "backup" | "restore"): string;
export function command(mode: "backup" | "restore"): string[];
export function embedded(manifestText: string): string;
