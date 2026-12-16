import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { redactSensitiveText } from "../../../packages/protocol/src/index.ts";

export interface SnapshotFileRecord {
  targetPath: string;
  existed: boolean;
  size: number;
  sha256?: string;
  backupRelPath?: string;
}

export interface SnapshotManifest {
  id: string;
  createdAt: number;
  reason: string;
  files: SnapshotFileRecord[];
  totalBytes: number;
}

export interface SnapshotStoreOptions {
  maxSnapshots?: number;
  maxFileBytes?: number;
}

export class FileSnapshotStore {
  readonly rootDir: string;
  readonly maxSnapshots: number;
  readonly maxFileBytes: number;

  constructor(rootDir: string, options: SnapshotStoreOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.maxSnapshots = Math.max(1, options.maxSnapshots ?? 30);
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? 16 * 1024 * 1024);
  }

  async captureSnapshot(targetPaths: readonly string[], reason = "file_operation"): Promise<SnapshotManifest> {
    const id = `snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const snapDir = join(this.rootDir, id);
    const filesDir = join(snapDir, "files");
    await mkdir(filesDir, { recursive: true });

    const uniquePaths = [...new Set(targetPaths.map((p) => resolve(p)))];
    const records: SnapshotFileRecord[] = [];
    let totalBytes = 0;

    for (let i = 0; i < uniquePaths.length; i += 1) {
      const targetPath = uniquePaths[i]!;
      let info;
      try {
        info = await stat(targetPath);
      } catch {
        info = null;
      }
      if (!info || !info.isFile()) {
        records.push({ targetPath, existed: false, size: 0 });
        continue;
      }
      if (info.size > this.maxFileBytes) {
        throw new Error(`文件超过快照上限 (${this.maxFileBytes} bytes): ${targetPath}`);
      }
      const bytes = await readFile(targetPath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const backupRelPath = `files/${i}.bin`;
      await copyFile(targetPath, join(snapDir, backupRelPath));
      totalBytes += info.size;
      records.push({ targetPath, existed: true, size: info.size, sha256, backupRelPath });
    }

    const manifest: SnapshotManifest = {
      id,
      createdAt: Date.now(),
      reason: String(reason || "file_operation").slice(0, 120),
      files: records,
      totalBytes,
    };
    await writeFile(join(snapDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    await this.pruneOldSnapshots();
    return manifest;
  }

  async listSnapshots(): Promise<SnapshotManifest[]> {
    let entries;
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const manifests: SnapshotManifest[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const raw = await readFile(join(this.rootDir, entry.name, "manifest.json"), "utf8");
        const parsed = JSON.parse(raw) as SnapshotManifest;
        if (parsed?.id && Array.isArray(parsed.files)) manifests.push(parsed);
      } catch {
        // ignore corrupt snapshot directory
      }
    }
    return manifests.sort((a, b) => b.createdAt - a.createdAt);
  }

  async restoreSnapshot(snapshotId: string): Promise<{ restored: string[]; deleted: string[]; snapshotId: string }> {
    const snapDir = join(this.rootDir, snapshotId);
    const manifestRaw = await readFile(join(snapDir, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as SnapshotManifest;
    const restored: string[] = [];
    const deleted: string[] = [];

    for (const item of manifest.files) {
      if (item.existed && item.backupRelPath) {
        await mkdir(dirname(item.targetPath), { recursive: true });
        await copyFile(join(snapDir, item.backupRelPath), item.targetPath);
        restored.push(item.targetPath);
      } else if (!item.existed) {
        await rm(item.targetPath, { force: true });
        deleted.push(item.targetPath);
      }
    }
    return { snapshotId: manifest.id, restored, deleted };
  }

  private async pruneOldSnapshots(): Promise<void> {
    const all = await this.listSnapshots();
    if (all.length <= this.maxSnapshots) return;
    for (const old of all.slice(this.maxSnapshots)) {
      await rm(join(this.rootDir, old.id), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export type DryRunAction =
  | {
      kind: "batch_file_op";
      operations: Array<{
        op: "overwrite" | "delete" | "move";
        path: string;
        destinationPath?: string;
      }>;
    }
  | {
      kind: "email_send";
      to: string[];
      cc?: string[];
      subject: string;
      body: string;
      attachments?: string[];
      draftFirst?: boolean;
    }
  | {
      kind: "channel_broadcast";
      channel: string;
      targets: string[];
      message: string;
    };

export interface DryRunPreview {
  kind: DryRunAction["kind"];
  dryRun: true;
  sideEffectsApplied: false;
  summary: string;
  warnings: string[];
  dlpFindingsCount: number;
  items: Array<Record<string, unknown>>;
}

export async function buildActionDryRunPreview(action: DryRunAction): Promise<DryRunPreview> {
  const warnings: string[] = [];

  if (action.kind === "batch_file_op") {
    const items: Array<Record<string, unknown>> = [];
    for (const entry of action.operations) {
      const absPath = resolve(entry.path);
      let exists = false;
      let size = 0;
      try {
        const info = await stat(absPath);
        exists = info.isFile() || info.isDirectory();
        size = info.size;
      } catch {
        exists = false;
      }
      let destExists = false;
      if (entry.destinationPath) {
        try {
          await stat(resolve(entry.destinationPath));
          destExists = true;
          warnings.push(`目标路径已存在将被覆盖：${resolve(entry.destinationPath)}`);
        } catch {
          destExists = false;
        }
      }
      if (entry.op === "delete" && !exists) {
        warnings.push(`待删除文件不存在：${absPath}`);
      }
      items.push({
        op: entry.op,
        path: absPath,
        exists,
        size,
        ...(entry.destinationPath ? { destinationPath: resolve(entry.destinationPath), destExists } : {}),
      });
    }
    if (action.operations.some((o) => o.op === "delete")) {
      warnings.push("包含删除操作：建议执行前先创建本地文件快照以便一键回滚。");
    }
    return {
      kind: "batch_file_op",
      dryRun: true,
      sideEffectsApplied: false,
      summary: `预演 ${items.length} 项文件操作（未产生实际改动）`,
      warnings,
      dlpFindingsCount: 0,
      items,
    };
  }

  if (action.kind === "email_send") {
    const dlp = redactSensitiveText(`${action.subject}\n${action.body}`);
    if (dlp.changed) {
      warnings.push(`邮件正文检测到 ${dlp.auditSummary.totalFindings} 处潜在敏感信息：${dlp.auditSummary.maskedPreviews.join(", ")}`);
    }
    const draftFirst = action.draftFirst !== false;
    if (draftFirst) {
      warnings.push("草稿箱先行模式：正式执行前建议先写入草稿箱由人工确认发送。");
    }
    return {
      kind: "email_send",
      dryRun: true,
      sideEffectsApplied: false,
      summary: `邮件预演：收件人 ${action.to.length} 位，主题「${action.subject.slice(0, 60)}」`,
      warnings,
      dlpFindingsCount: dlp.auditSummary.totalFindings,
      items: [
        {
          to: action.to,
          cc: action.cc ?? [],
          subject: action.subject,
          preview: dlp.redactedText.slice(0, 300),
          attachments: action.attachments ?? [],
          draftFirst,
        },
      ],
    };
  }

  const dlp = redactSensitiveText(action.message);
  if (dlp.changed) {
    warnings.push(`群发内容检测到 ${dlp.auditSummary.totalFindings} 处潜在敏感信息：${dlp.auditSummary.maskedPreviews.join(", ")}`);
  }
  if (action.targets.length > 1) {
    warnings.push(`本次将向 ${action.targets.length} 个外部目标发送消息，请核对接收范围。`);
  }
  return {
    kind: "channel_broadcast",
    dryRun: true,
    sideEffectsApplied: false,
    summary: `外部通道预演（${action.channel}）：${action.targets.length} 个目标`,
    warnings,
    dlpFindingsCount: dlp.auditSummary.totalFindings,
    items: action.targets.map((target) => ({
      channel: action.channel,
      target,
      preview: dlp.redactedText.slice(0, 300),
    })),
  };
}
