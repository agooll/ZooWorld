import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STORE_FILE = "api-keys.v1.json";

async function loadDefaultContract() {
  const distUrl = new URL("../../dist-desktop/protocol-api-profile.mjs", import.meta.url);
  if (existsSync(fileURLToPath(distUrl))) {
    return import(distUrl.href);
  }
  const sourceUrl = new URL("../../packages/protocol/api-profile-contract.mjs", import.meta.url);
  if (existsSync(fileURLToPath(sourceUrl))) {
    return import(sourceUrl.href);
  }
  throw new Error("缺少 API Profile 共享契约模块，请先运行 npm run build:desktop。");
}

function writeStoreAtomic(storePath, payload) {
  mkdirSync(dirname(storePath), { recursive: true });
  const tempPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, storePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 忽略清理失败
    }
    throw error;
  }
}

function readStoreFile(storePath) {
  if (!existsSync(storePath)) {
    return { version: 1, entries: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(storePath, "utf8"));
  } catch {
    return { version: 1, entries: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1) {
    return { version: 1, entries: {} };
  }
  const entries = parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)
    ? { ...parsed.entries }
    : {};
  return { version: 1, entries };
}

export function createDesktopApiKeyStore({
  dataDirectory,
  safeStorage,
  platform = process.platform,
  contract,
}) {
  const storePath = join(dataDirectory, STORE_FILE);
  let cachedContract = contract ?? null;

  async function getContract() {
    if (!cachedContract) {
      cachedContract = await loadDefaultContract();
    }
    return cachedContract;
  }

  async function checkAvailability() {
    if (
      !safeStorage ||
      typeof safeStorage.isAsyncEncryptionAvailable !== "function" ||
      typeof safeStorage.encryptStringAsync !== "function" ||
      typeof safeStorage.decryptStringAsync !== "function"
    ) {
      return {
        available: false,
        unavailableReason: "系统安全存储（safeStorage）接口不可用，拒绝以明文保存 API 密钥。",
      };
    }
    const available = await safeStorage.isAsyncEncryptionAvailable();
    if (!available) {
      return {
        available: false,
        unavailableReason: "系统安全存储（safeStorage）当前不可用，拒绝以明文保存 API 密钥。",
      };
    }
    if (platform === "linux" && typeof safeStorage.getSelectedStorageBackend === "function") {
      const backend = safeStorage.getSelectedStorageBackend();
      if (backend === "basic_text" || backend === "unknown") {
        return {
          available: false,
          unavailableReason: `Linux 安全存储后端为 ${backend}（非强加密），拒绝保存 API 密钥。`,
        };
      }
    }
    return { available: true };
  }

  async function setApiKey({ stateKey, workerInstanceId, profile, apiKey }) {
    const apiContract = await getContract();
    if (!stateKey || typeof stateKey !== "string") {
      throw new Error("缺少本地工作区绑定标识 stateKey");
    }
    if (!workerInstanceId || typeof workerInstanceId !== "string") {
      throw new Error("缺少本地服务实例标识 workerInstanceId");
    }
    if (!profile || typeof profile !== "object") {
      throw new Error("找不到目标 API 配置");
    }
    const profileId = typeof profile.id === "string" ? profile.id.trim() : "";
    if (!apiContract.API_PROFILE_ID_PATTERN.test(profileId)) {
      throw new Error("API Profile ID 无效");
    }
    if (profile.authMode !== "desktop_keychain") {
      throw new Error("仅 authMode = desktop_keychain 的配置可在桌面端保存本机密钥");
    }
    if (!apiContract.API_PROTOCOLS.includes(profile.protocol)) {
      throw new Error(`不支持的 API 协议：${String(profile.protocol ?? "")}`);
    }
    const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!trimmedKey || trimmedKey.length > 4096) {
      throw new Error("API 密钥不能为空且长度需在有效范围内");
    }
    const urlCheck = apiContract.normalizeApiBaseUrl(profile.baseUrl);
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error);
    }

    const avail = await checkAvailability();
    if (!avail.available) {
      throw new Error(avail.unavailableReason);
    }

    const configFingerprint = apiContract.computeConfigFingerprint({
      profileId,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol: profile.protocol,
      authMode: "desktop_keychain",
    });
    if (profile.configFingerprint && profile.configFingerprint !== configFingerprint) {
      throw new Error("服务端 API 配置指纹校验不一致，请刷新后重试");
    }
    const scope = apiContract.normalizeBindingScope({
      mode: "local",
      stateKey: stateKey.trim(),
      workerInstanceId: workerInstanceId.trim(),
    });
    const bindingFingerprint = apiContract.computeBindingFingerprint({
      profileId,
      scope,
      configFingerprint,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol: profile.protocol,
      authMode: "desktop_keychain",
    });

    const encryptedBuffer = await safeStorage.encryptStringAsync(trimmedKey);
    const store = readStoreFile(storePath);
    store.entries[profileId] = {
      profileId,
      scope,
      configFingerprint,
      bindingFingerprint,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol: profile.protocol,
      authMode: "desktop_keychain",
      encryptedKey: Buffer.from(encryptedBuffer).toString("base64"),
      updatedAt: Date.now(),
    };
    writeStoreAtomic(storePath, store);
  }

  function deleteApiKey(profileId) {
    const id = typeof profileId === "string" ? profileId.trim() : "";
    if (!id) return false;
    const store = readStoreFile(storePath);
    if (!(id in store.entries)) return false;
    delete store.entries[id];
    writeStoreAtomic(storePath, store);
    return true;
  }

  async function inspectAndDecrypt({ stateKey, workerInstanceId, profiles = [], includeSecrets = false }) {
    const apiContract = await getContract();
    const avail = await checkAvailability();
    const store = readStoreFile(storePath);
    const statusByProfile = {};
    const bindings = [];
    const profileMap = new Map();
    for (const profile of Array.isArray(profiles) ? profiles : []) {
      if (profile && typeof profile.id === "string") {
        profileMap.set(profile.id, profile);
        if (profile.authMode === "desktop_keychain") {
          statusByProfile[profile.id] = {
            configured: false,
            needsReauth: false,
          };
        }
      }
    }

    let dirty = false;
    for (const [profileId, entry] of Object.entries(store.entries)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const profile = profileMap.get(profileId);
      const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined;
      const bindingFingerprint = typeof entry.bindingFingerprint === "string" ? entry.bindingFingerprint : undefined;

      if (!avail.available) {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          ...(bindingFingerprint ? { bindingFingerprint } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: avail.unavailableReason,
        };
        continue;
      }

      if (!profile) {
        // 已删除的远端配置保留本地条目状态以便提示，但绝不解密/同步。
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          ...(bindingFingerprint ? { bindingFingerprint } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: "服务端已删除或不可见该 API 配置",
        };
        continue;
      }

      if (profile.authMode !== "desktop_keychain") {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          ...(bindingFingerprint ? { bindingFingerprint } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: "认证方式已切换为环境变量，本机密钥不再适用",
        };
        continue;
      }

      const urlCheck = apiContract.normalizeApiBaseUrl(profile.baseUrl);
      if (!urlCheck.ok) {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          ...(bindingFingerprint ? { bindingFingerprint } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: urlCheck.error,
        };
        continue;
      }

      const expectedConfigFingerprint = apiContract.computeConfigFingerprint({
        profileId,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol: profile.protocol,
        authMode: "desktop_keychain",
      });
      const expectedScope = stateKey && workerInstanceId
        ? { mode: "local", stateKey: stateKey.trim(), workerInstanceId: workerInstanceId.trim() }
        : null;
      const expectedBindingFingerprint = expectedScope
        ? apiContract.computeBindingFingerprint({
            profileId,
            scope: expectedScope,
            configFingerprint: expectedConfigFingerprint,
            normalizedBaseUrl: urlCheck.normalizedBaseUrl,
            protocol: profile.protocol,
            authMode: "desktop_keychain",
          })
        : null;

      if (
        !expectedScope ||
        entry.configFingerprint !== expectedConfigFingerprint ||
        entry.normalizedBaseUrl !== urlCheck.normalizedBaseUrl ||
        entry.protocol !== profile.protocol ||
        entry.authMode !== "desktop_keychain" ||
        entry.scope?.mode !== "local" ||
        entry.scope?.stateKey !== expectedScope.stateKey ||
        entry.scope?.workerInstanceId !== expectedScope.workerInstanceId ||
        entry.bindingFingerprint !== expectedBindingFingerprint ||
        typeof entry.encryptedKey !== "string" ||
        !entry.encryptedKey
      ) {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          ...(bindingFingerprint ? { bindingFingerprint } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: "接口地址或运行环境已变更，需要重新输入 API 密钥授权",
        };
        continue;
      }

      if (!profile.enabled) {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: false,
          bindingFingerprint: expectedBindingFingerprint,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
        continue;
      }

      try {
        const decrypted = await safeStorage.decryptStringAsync(Buffer.from(entry.encryptedKey, "base64"));
        const plain = typeof decrypted?.result === "string" ? decrypted.result.trim() : "";
        if (!plain) {
          statusByProfile[profileId] = {
            configured: true,
            needsReauth: true,
            bindingFingerprint: expectedBindingFingerprint,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            error: "已存储的密钥为空，需要重新配置",
          };
          continue;
        }
        if (decrypted.shouldReEncrypt) {
          const rotated = await safeStorage.encryptStringAsync(plain);
          store.entries[profileId] = {
            ...entry,
            encryptedKey: Buffer.from(rotated).toString("base64"),
            updatedAt: Date.now(),
          };
          dirty = true;
        }
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: false,
          bindingFingerprint: expectedBindingFingerprint,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
        if (includeSecrets) {
          bindings.push({
            profileId,
            scope: expectedScope,
            configFingerprint: expectedConfigFingerprint,
            bindingFingerprint: expectedBindingFingerprint,
            normalizedBaseUrl: urlCheck.normalizedBaseUrl,
            protocol: profile.protocol,
            authMode: "desktop_keychain",
            apiKey: plain,
          });
        }
      } catch {
        statusByProfile[profileId] = {
          configured: true,
          needsReauth: true,
          bindingFingerprint: expectedBindingFingerprint,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          error: "本机密钥解密失败，需要重新授权",
        };
      }
    }

    if (dirty) {
      writeStoreAtomic(storePath, store);
    }

    return {
      available: avail.available,
      ...(avail.unavailableReason ? { unavailableReason: avail.unavailableReason } : {}),
      statusByProfile,
      bindings,
    };
  }

  return {
    checkAvailability,
    setApiKey,
    deleteApiKey,
    async getStatus({ stateKey, workerInstanceId, profiles }) {
      const { available, unavailableReason, statusByProfile } = await inspectAndDecrypt({
        stateKey,
        workerInstanceId,
        profiles,
        includeSecrets: false,
      });
      return {
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
        statusByProfile,
      };
    },
    async buildSyncPayload({ stateKey, workerInstanceId, profiles }) {
      return inspectAndDecrypt({
        stateKey,
        workerInstanceId,
        profiles,
        includeSecrets: true,
      });
    },
  };
}
