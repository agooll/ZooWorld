export declare const HEALTH_PROTOCOL_VERSION: string;
export declare const HEALTH_CAPABILITIES: readonly string[];
export declare function validateHealthPayload(payload: unknown): { ok: true } | { ok: false; reason: string };
