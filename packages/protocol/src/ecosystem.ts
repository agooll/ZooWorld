export type EcosystemSource = "claude" | "codex" | "cursor" | "manual";

export interface DiscoveredMcpServer {
  id: string;
  source: EcosystemSource;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  /** Env variable NAMES only; values are never read or transmitted. */
  envKeys: string[];
  configPath: string;
}

export type SkillReadStatus = "ready" | "missing" | "unreadable";

export interface DiscoveredSkill {
  id: string;
  source: EcosystemSource;
  name: string;
  description?: string;
  path: string;
  version?: string;
  contentSha256?: string;
  body?: string;
  resourceDir?: string;
  relativeRefs?: string[];
  charCount?: number;
  readStatus?: SkillReadStatus;
  readError?: string;
}

export interface EcosystemDiscoveryResult {
  scannedAt: number;
  sourcesChecked: EcosystemSource[];
  mcpServers: DiscoveredMcpServer[];
  skills: DiscoveredSkill[];
  warnings?: string[];
}

export interface ImportedEcosystemConfig {
  mcpServers: DiscoveredMcpServer[];
  skills: DiscoveredSkill[];
  updatedAt: number;
}
