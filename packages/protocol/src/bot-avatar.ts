export const BOT_AVATAR_PRESETS = [
  { tone: "indigo", token: "role:indigo", label: "星宇靛", from: "#6b70ff", to: "#4346c9" },
  { tone: "violet", token: "role:violet", label: "暮光紫", from: "#9b7bf7", to: "#6d48df" },
  { tone: "blue", token: "role:blue", label: "钴海蓝", from: "#4f9cf9", to: "#2b6ee6" },
  { tone: "sky", token: "role:sky", label: "晴空蓝", from: "#38bdf8", to: "#0284c7" },
  { tone: "teal", token: "role:teal", label: "青碧色", from: "#2dd4bf", to: "#0d9488" },
  { tone: "mint", token: "role:mint", label: "松石青", from: "#34d399", to: "#059669" },
  { tone: "green", token: "role:green", label: "森语绿", from: "#4db88a", to: "#268059" },
  { tone: "amber", token: "role:amber", label: "琥珀橙", from: "#f5a623", to: "#d46b08" },
  { tone: "coral", token: "role:coral", label: "珊瑚橘", from: "#fb7b54", to: "#dc4822" },
  { tone: "rose", token: "role:rose", label: "绯樱粉", from: "#f472b6", to: "#cf2677" },
  { tone: "crimson", token: "role:crimson", label: "赤霞红", from: "#ef4444", to: "#c81e1e" },
  { tone: "slate", token: "role:slate", label: "曜石黑", from: "#363f4d", to: "#171b23" },
] as const;

export const BOT_ANIMAL_PRESETS = [
  { id: "lion", token: "zoo:lion", label: "狮王", species: "非洲狮", roleHint: "主控 / 统筹", src: "/avatars/lion.png", tone: "amber" },
  { id: "owl", token: "zoo:owl", label: "猫头鹰", species: "雪鸮", roleHint: "架构 / 文档", src: "/avatars/owl.png", tone: "violet" },
  { id: "beaver", token: "zoo:beaver", label: "海狸", species: "河狸", roleHint: "全栈 / 后端", src: "/avatars/beaver.png", tone: "blue" },
  { id: "fox", token: "zoo:fox", label: "赤狐", species: "赤狐", roleHint: "评审 / 审校", src: "/avatars/fox.png", tone: "crimson" },
  { id: "woodpecker", token: "zoo:woodpecker", label: "啄木鸟", species: "大斑啄木鸟", roleHint: "测试 / 除虫", src: "/avatars/woodpecker.png", tone: "mint" },
  { id: "leopard", token: "zoo:leopard", label: "雪豹", species: "雪豹", roleHint: "安全 / 守门", src: "/avatars/leopard.png", tone: "slate" },
  { id: "redpanda", token: "zoo:redpanda", label: "小熊猫", species: "小熊猫", roleHint: "设计 / 润色", src: "/avatars/redpanda.png", tone: "rose" },
  { id: "otter", token: "zoo:otter", label: "海獭", species: "海獭", roleHint: "前端 / 编辑", src: "/avatars/otter.png", tone: "sky" },
  { id: "meerkat", token: "zoo:meerkat", label: "狐獴", species: "狐獴", roleHint: "研究 / 检索", src: "/avatars/meerkat.png", tone: "teal" },
  { id: "elephant", token: "zoo:elephant", label: "大象", species: "非洲象", roleHint: "数据 / 记忆", src: "/avatars/elephant.png", tone: "indigo" },
  { id: "bordercollie", token: "zoo:bordercollie", label: "边牧", species: "边境牧羊犬", roleHint: "助手 / 协调", src: "/avatars/bordercollie.png", tone: "green" },
  { id: "bear", token: "zoo:bear", label: "棕熊", species: "棕熊", roleHint: "运维 / 部署", src: "/avatars/bear.png", tone: "coral" },
] as const;

export type BotAvatarPreset = (typeof BOT_AVATAR_PRESETS)[number];
export type BotAvatarTone = BotAvatarPreset["tone"];
export type BotAnimalPreset = (typeof BOT_ANIMAL_PRESETS)[number];
export type BotAnimalId = BotAnimalPreset["id"];

export type BotAvatarMedia =
  | {
      kind: "animal";
      token: string;
      src: string;
      label: string;
      tone: BotAvatarTone;
      preset: BotAvatarPreset;
      animal: BotAnimalPreset;
    }
  | {
      kind: "custom";
      token: string;
      attachmentId: string;
      src: string;
      label: string;
      tone: BotAvatarTone;
      preset: BotAvatarPreset;
    }
  | {
      kind: "tone";
      token: string;
      label: string;
      tone: BotAvatarTone;
      preset: BotAvatarPreset;
    };

const PRESET_BY_TONE = Object.fromEntries(
  BOT_AVATAR_PRESETS.map((preset) => [preset.tone, preset]),
) as Record<BotAvatarTone, BotAvatarPreset>;

const ANIMAL_BY_ID = Object.fromEntries(
  BOT_ANIMAL_PRESETS.map((preset) => [preset.id, preset]),
) as Record<BotAnimalId, BotAnimalPreset>;

const ANIMAL_BY_TONE = Object.fromEntries(
  BOT_ANIMAL_PRESETS.map((preset) => [preset.tone, preset]),
) as Record<BotAvatarTone, BotAnimalPreset>;

const CUSTOM_AVATAR_RE = /^attachment:\/\/([A-Za-z0-9_-]{8,80})$/;

const LEGACY_EMOJI_TONE: Record<string, BotAvatarTone> = {
  "🤖": "indigo",
  "🏛️": "violet",
  "🏛": "violet",
  "💻": "blue",
  "🔍": "crimson",
  "🧪": "mint",
  "🧭": "teal",
  "📊": "sky",
  "🖼️": "rose",
  "🖼": "rose",
  "✍️": "violet",
  "✍": "violet",
  "🗂️": "amber",
  "🗂": "amber",
  "✨": "indigo",
};

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** Parses an explicit `role:<tone>` avatar token into a supported palette tone. */
export function parseRoleTone(avatar?: string): BotAvatarTone | undefined {
  const raw = avatar?.trim().toLowerCase();
  if (!raw || !raw.startsWith("role:")) return undefined;
  const candidate = raw.slice(5).trim() as BotAvatarTone;
  return candidate in PRESET_BY_TONE ? candidate : undefined;
}

/** Parses an explicit `zoo:<animal>` avatar token into a built-in animal portrait ID. */
export function parseAnimalAvatarId(avatar?: string): BotAnimalId | undefined {
  const raw = avatar?.trim().toLowerCase();
  if (!raw || !raw.startsWith("zoo:")) return undefined;
  const candidate = raw.slice(4).trim() as BotAnimalId;
  return candidate in ANIMAL_BY_ID ? candidate : undefined;
}

/** Parses an uploaded custom avatar token (`attachment://<id>`) and returns its safe attachment ID. */
export function parseCustomAvatarAttachmentId(avatar?: string): string | undefined {
  const raw = avatar?.trim();
  if (!raw) return undefined;
  const match = CUSTOM_AVATAR_RE.exec(raw);
  return match?.[1];
}

export function botAvatarAttachmentUrl(attachmentId: string): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}`;
}

export function botAnimalPresetFor(id: BotAnimalId): BotAnimalPreset {
  return ANIMAL_BY_ID[id] ?? BOT_ANIMAL_PRESETS[0];
}

/** Resolves any persisted avatar token or legacy emoji/seed into a unified palette tone. */
export function resolveBotAvatarTone(avatar?: string, seed?: string): BotAvatarTone {
  const explicit = parseRoleTone(avatar);
  if (explicit) return explicit;
  const animalId = parseAnimalAvatarId(avatar);
  if (animalId) return ANIMAL_BY_ID[animalId].tone;
  const customId = parseCustomAvatarAttachmentId(avatar);
  if (customId) return BOT_AVATAR_PRESETS[hashSeed(customId) % BOT_AVATAR_PRESETS.length]!.tone;
  const raw = avatar?.trim();
  if (raw && raw in LEGACY_EMOJI_TONE) {
    if (raw === "🤖" && seed?.trim()) {
      return BOT_AVATAR_PRESETS[hashSeed(seed.trim()) % BOT_AVATAR_PRESETS.length]!.tone;
    }
    return LEGACY_EMOJI_TONE[raw]!;
  }
  const source = raw || seed?.trim();
  if (source) {
    return BOT_AVATAR_PRESETS[hashSeed(source) % BOT_AVATAR_PRESETS.length]!.tone;
  }
  return "indigo";
}

/** Returns color stops and display metadata for a resolved palette tone. */
export function botAvatarPresetFor(tone: BotAvatarTone): BotAvatarPreset {
  return PRESET_BY_TONE[tone] ?? PRESET_BY_TONE.indigo;
}

/** Resolves a bot avatar token into concrete rendering metadata (real animal photo, uploaded dynamic image, or tone face). */
export function resolveBotAvatarMedia(avatar?: string, seed?: string): BotAvatarMedia {
  const animalId = parseAnimalAvatarId(avatar);
  if (animalId) {
    const animal = botAnimalPresetFor(animalId);
    const preset = botAvatarPresetFor(animal.tone);
    return {
      kind: "animal",
      token: animal.token,
      src: animal.src,
      label: animal.label,
      tone: animal.tone,
      preset,
      animal,
    };
  }
  const attachmentId = parseCustomAvatarAttachmentId(avatar);
  if (attachmentId) {
    const tone = resolveBotAvatarTone(avatar, seed);
    const preset = botAvatarPresetFor(tone);
    return {
      kind: "custom",
      token: `attachment://${attachmentId}`,
      attachmentId,
      src: botAvatarAttachmentUrl(attachmentId),
      label: "自定义动图/头像",
      tone,
      preset,
    };
  }
  const tone = resolveBotAvatarTone(avatar, seed);
  const preset = botAvatarPresetFor(tone);
  return {
    kind: "tone",
    token: preset.token,
    label: preset.label,
    tone,
    preset,
  };
}

/** Returns a human-readable avatar label without leaking internal `role:` or `zoo:` tokens. */
export function botAvatarLabel(avatar?: string, seed?: string): string {
  return resolveBotAvatarMedia(avatar, seed).label;
}

/** True when a bot row has no explicit avatar token yet or still carries a legacy starter emoji. */
export function isUnassignedOrLegacyAvatar(avatar?: string): boolean {
  const raw = avatar?.trim();
  if (!raw) return true;
  if (parseRoleTone(raw) || parseAnimalAvatarId(raw) || parseCustomAvatarAttachmentId(raw)) return false;
  return raw in LEGACY_EMOJI_TONE;
}

/**
 * Allocates an animal portrait token (`zoo:<id>`) that does not collide with existing bots when
 * unused animals remain, falling back to least-used animals once all animal slots are occupied.
 */
export function pickUniqueBotAnimalAvatar(
  existingAvatars: readonly (string | undefined)[],
  preferred?: string,
  randomFn: () => number = Math.random,
): string {
  const counts = new Map<BotAnimalId, number>();
  for (const preset of BOT_ANIMAL_PRESETS) counts.set(preset.id, 0);
  for (const avatar of existingAvatars) {
    const animalId = parseAnimalAvatarId(avatar);
    if (animalId) {
      counts.set(animalId, (counts.get(animalId) ?? 0) + 1);
      continue;
    }
    const tone = parseRoleTone(avatar);
    if (tone && tone in ANIMAL_BY_TONE) {
      const mapped = ANIMAL_BY_TONE[tone].id;
      counts.set(mapped, (counts.get(mapped) ?? 0) + 1);
    }
  }

  const preferredAnimal = parseAnimalAvatarId(preferred)
    ?? (preferred ? (parseRoleTone(preferred) ? ANIMAL_BY_TONE[parseRoleTone(preferred)!]?.id : undefined) : undefined);
  if (preferredAnimal && (counts.get(preferredAnimal) ?? 0) === 0) {
    return ANIMAL_BY_ID[preferredAnimal].token;
  }

  let minCount = Number.POSITIVE_INFINITY;
  for (const count of counts.values()) {
    if (count < minCount) minCount = count;
  }
  const candidates = BOT_ANIMAL_PRESETS.filter((preset) => (counts.get(preset.id) ?? 0) === minCount);
  const index = Math.min(candidates.length - 1, Math.max(0, Math.floor(randomFn() * candidates.length)));
  return (candidates[index] ?? BOT_ANIMAL_PRESETS[0]).token;
}

/**
 * Allocates a color token (`role:<tone>`) that does not collide with existing bots when unused
 * colors remain, falling back to least-used tones once all palette slots are occupied.
 */
export function pickUniqueBotAvatar(
  existingAvatars: readonly (string | undefined)[],
  preferred?: string,
  randomFn: () => number = Math.random,
): string {
  const counts = new Map<BotAvatarTone, number>();
  for (const preset of BOT_AVATAR_PRESETS) counts.set(preset.tone, 0);
  for (const avatar of existingAvatars) {
    const tone = resolveBotAvatarTone(avatar);
    counts.set(tone, (counts.get(tone) ?? 0) + 1);
  }

  const preferredTone = preferred
    ? (parseRoleTone(preferred) ?? LEGACY_EMOJI_TONE[preferred.trim()])
    : undefined;
  if (preferredTone && (counts.get(preferredTone) ?? 0) === 0) {
    return PRESET_BY_TONE[preferredTone].token;
  }

  let minCount = Number.POSITIVE_INFINITY;
  for (const count of counts.values()) {
    if (count < minCount) minCount = count;
  }
  const candidates = BOT_AVATAR_PRESETS.filter((preset) => (counts.get(preset.tone) ?? 0) === minCount);
  const index = Math.min(candidates.length - 1, Math.max(0, Math.floor(randomFn() * candidates.length)));
  return (candidates[index] ?? BOT_AVATAR_PRESETS[0]).token;
}
