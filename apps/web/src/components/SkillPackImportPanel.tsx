import { Check, FolderOpen, LoaderCircle, PackagePlus, Upload, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { SkillItem } from "../../../../packages/protocol/src/index.ts";
import {
  MAX_BOT_SKILLS,
  mergeImportedSkills,
  parseSkillPackFiles,
  type ParsedSkillCandidate,
  type SkillPackFileInput,
} from "../shared/skillPack";

async function readFileList(files: File[]): Promise<SkillPackFileInput[]> {
  const results: SkillPackFileInput[] = [];
  for (const file of files) {
    const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    if (file.name.toLowerCase().endsWith(".zip")) {
      const buf = await file.arrayBuffer();
      results.push({ path: relPath, bytes: new Uint8Array(buf) });
    } else {
      const text = await file.text();
      results.push({ path: relPath, text });
    }
  }
  return results;
}

export function SkillPackImportPanel({
  existingItems,
  busy,
  onImport,
  onClose,
}: {
  existingItems: readonly SkillItem[];
  busy: boolean;
  onImport: (nextItems: SkillItem[], summary: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const filesInputRef = useRef<HTMLInputElement>(null);
  const [parsing, setParsing] = useState(false);
  const [candidates, setCandidates] = useState<ParsedSkillCandidate[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [defaultEnabled, setDefaultEnabled] = useState(true);
  const [overwriteExisting, setOverwriteExisting] = useState(true);
  const [dragging, setDragging] = useState(false);

  const existingByLowerName = useMemo(() => {
    const map = new Map<string, SkillItem>();
    for (const item of existingItems) map.set(item.name.trim().toLowerCase(), item);
    return map;
  }, [existingItems]);

  const handleFiles = async (rawFiles: FileList | File[] | null) => {
    const list = rawFiles ? Array.from(rawFiles) : [];
    if (list.length === 0) return;
    setParsing(true);
    setError("");
    setWarnings([]);
    try {
      const inputs = await readFileList(list);
      const parsed = await parseSkillPackFiles(inputs);
      setWarnings(parsed.warnings);
      if (parsed.items.length === 0) {
        setCandidates([]);
        setSelectedKeys(new Set());
        setError("未在所选文件中识别到有效的 SKILL.md、.md 或 JSON 技能包。");
        return;
      }
      setCandidates(parsed.items);
      setSelectedKeys(new Set(parsed.items.map((item) => item.key)));
      // 一次导入超过 5 个技能时默认先关闭，避免把上下文瞬间撑满；用户可随时勾回默认开启。
      setDefaultEnabled(parsed.items.length <= 5);
    } catch (err) {
      setError(err instanceof Error ? err.message : "解析技能包失败");
    } finally {
      setParsing(false);
    }
  };

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectedCandidates = candidates.filter((item) => selectedKeys.has(item.key));

  const confirmImport = async () => {
    if (selectedCandidates.length === 0 || busy) return;
    const merged = mergeImportedSkills(existingItems, selectedCandidates, {
      defaultEnabled,
      overwriteExisting,
      maxTotal: MAX_BOT_SKILLS,
    });
    const parts: string[] = [];
    if (merged.addedCount > 0) parts.push(`新增 ${merged.addedCount} 项`);
    if (merged.updatedCount > 0) parts.push(`更新 ${merged.updatedCount} 项`);
    if (merged.skippedCount > 0) parts.push(`跳过 ${merged.skippedCount} 项`);
    if (merged.truncatedByLimit > 0) parts.push(`超出上限(${MAX_BOT_SKILLS})未导入 ${merged.truncatedByLimit} 项`);
    await onImport(merged.nextItems, parts.length > 0 ? `技能包导入完成：${parts.join("，")}` : "没有可变更的技能");
    onClose();
  };

  return (
    <div
      className={`skill-pack-panel ${dragging ? "is-dragging" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void handleFiles(event.dataTransfer.files);
      }}
    >
      <div className="skill-pack-head">
        <strong><PackagePlus size={14} /> 批量导入整套技能包</strong>
        <button type="button" className="icon-button" aria-label="关闭技能包导入" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      <p className="skill-pack-desc">
        支持直接选择包含多个 <code>SKILL.md</code> / <code>.md</code> 的本地文件夹、上传 <code>.zip</code> 技能压缩包，或一次多选 <code>.md</code> / <code>.json</code> 文件（也可直接拖入）。
      </p>

      <input
        ref={folderInputRef}
        type="file"
        multiple
        hidden
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(event) => {
          void handleFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        accept=".zip,.md,.markdown,.mdc,.json"
        hidden
        onChange={(event) => {
          void handleFiles(event.target.files);
          event.target.value = "";
        }}
      />

      <div className="skill-pack-pickers">
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy || parsing}
          onClick={() => folderInputRef.current?.click()}
        >
          {parsing ? <LoaderCircle className="spin" size={13} /> : <FolderOpen size={13} />}
          选择技能文件夹
        </button>
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy || parsing}
          onClick={() => filesInputRef.current?.click()}
        >
          <Upload size={13} /> 上传 ZIP / 多选 .md / .json
        </button>
      </div>

      {error && <p className="room-members-note">{error}</p>}

      {candidates.length > 0 && (
        <div className="skill-pack-preview">
          <div className="skill-pack-preview-bar">
            <span>已识别 {candidates.length} 项技能，已选 {selectedCandidates.length} 项</span>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                if (selectedKeys.size === candidates.length) setSelectedKeys(new Set());
                else setSelectedKeys(new Set(candidates.map((c) => c.key)));
              }}
            >
              {selectedKeys.size === candidates.length ? "取消全选" : "全选"}
            </button>
          </div>

          <div className="skill-pack-options">
            <label className="skill-pack-check">
              <input
                type="checkbox"
                checked={defaultEnabled}
                onChange={(event) => setDefaultEnabled(event.target.checked)}
              />
              <span>导入后默认开启开关{candidates.length > 5 ? "（技能较多，建议先关闭按需开启）" : ""}</span>
            </label>
            <label className="skill-pack-check">
              <input
                type="checkbox"
                checked={overwriteExisting}
                onChange={(event) => setOverwriteExisting(event.target.checked)}
              />
              <span>同名自定义技能覆盖更新</span>
            </label>
          </div>

          <div className="skill-pack-list">
            {candidates.map((item) => {
              const checked = selectedKeys.has(item.key);
              const clash = existingByLowerName.get(item.name.trim().toLowerCase());
              const statusTag = clash?.source === "builtin"
                ? "内置同名将跳过"
                : clash
                  ? (overwriteExisting ? "将更新同名" : "同名将跳过")
                  : "新增";
              return (
                <label key={item.key} className={`skill-pack-row ${checked ? "is-checked" : ""}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleKey(item.key)}
                  />
                  <span className="skill-pack-row-copy">
                    <span className="skill-pack-row-head">
                      <strong>{item.name}</strong>
                      <span className="skill-source-tag">{statusTag}</span>
                      <span className="skill-source-tag">{item.instructions.length} 字</span>
                    </span>
                    <small>{item.description || item.sourcePath}</small>
                  </span>
                </label>
              );
            })}
          </div>

          {warnings.length > 0 && (
            <p className="skill-pack-warnings">
              注意：{warnings.slice(0, 3).join("；")}{warnings.length > 3 ? ` 等共 ${warnings.length} 条提示` : ""}
            </p>
          )}

          <div className="room-settings-actions">
            <button type="button" className="bot-secondary-button" onClick={onClose}>取消</button>
            <button
              type="button"
              className="bot-primary-button"
              disabled={busy || selectedCandidates.length === 0}
              onClick={() => void confirmImport()}
            >
              <Check size={13} /> 确认导入 {selectedCandidates.length} 项技能
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
