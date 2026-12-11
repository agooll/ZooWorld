export declare const API_PROTOCOLS: readonly ["openai-compatible"];
export declare const API_AUTH_MODES: readonly ["desktop_keychain", "env"];
export declare const API_PROFILE_ID_PATTERN: RegExp;
export declare const LLM_ENV_VAR_PATTERN: RegExp;

export declare function sha256HexSync(text: string): string;
export declare function sha256Hex(text: string): Promise<string>;
export declare function isLoopbackHostname(hostname: string): boolean;
export declare const PI_MODEL_PREFIX: "pi:";
export declare function formatPiModelId(profileId: string, modelId: string): string;
export declare function parsePiModelId(fullModelId: unknown): { profileId: string; modelId: string } | null;
export declare function isPiModelReference(value: unknown): boolean;
export declare function isDirectModelReference(value: unknown): boolean;
/** 把历史 `api:` 引用迁移归一化为对应的 `pi:` 标识（只换前缀）；非 `api:` 原样返回。 */
export declare function normalizeLegacyModelId(modelId: unknown): string;
export declare function normalizeApiBaseUrl(
  rawUrl: unknown,
): { ok: true; normalizedBaseUrl: string } | { ok: false; error: string };
export declare function normalizeScopeOrigin(
  rawOrigin: unknown,
): { ok: true; origin: string } | { ok: false; error: string };
export declare function normalizeBindingScope(
  scope: unknown,
):
  | { mode: "local"; stateKey: string; workerInstanceId: string }
  | { mode: "remote"; origin: string; workerInstanceId: string };
export declare function canonicalProfileConfigPayload(input: {
  profileId: string;
  normalizedBaseUrl: string;
  protocol: string;
  authMode: string;
  envVarName?: string | null;
}): string;
export declare function computeConfigFingerprint(input: {
  profileId: string;
  normalizedBaseUrl: string;
  protocol: string;
  authMode: string;
  envVarName?: string | null;
}): string;
export declare function canonicalBindingPayload(input: {
  profileId: string;
  scope: unknown;
  configFingerprint: string;
  normalizedBaseUrl: string;
  protocol: string;
  authMode: string;
  envVarName?: string | null;
}): string;
export declare function computeBindingFingerprint(input: {
  profileId: string;
  scope: unknown;
  configFingerprint: string;
  normalizedBaseUrl: string;
  protocol: string;
  authMode: string;
  envVarName?: string | null;
}): string;
export declare function isSecretFieldKey(key: string): boolean;
export declare function findSecretFieldPaths(value: unknown, prefix?: string, found?: string[]): string[];
export declare function sanitizeApiErrorMessage(message: unknown, secrets?: string[]): string;
