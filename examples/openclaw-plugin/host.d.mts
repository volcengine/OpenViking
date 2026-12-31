import type { Host } from "./shared/flow/host.d.mts";
export function sessionId(session?: string, key?: string): string;
export function peerId(value?: string, prefix?: string): string;
export function actorPeer(payload: Record<string, any>, cfg: Record<string, any>): string;
declare const host: Host;
export default host;
