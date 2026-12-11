import { LoaderCircle, Palette, Shuffle, Upload } from "lucide-react";
import { useRef, useState } from "react";
import {
  BOT_ANIMAL_PRESETS,
  BOT_AVATAR_PRESETS,
  botAvatarLabel,
  parseAnimalAvatarId,
  parseCustomAvatarAttachmentId,
  parseRoleTone,
  pickUniqueBotAnimalAvatar,
  resolveBotAvatarTone,
  type BotAnimalId,
  type BotAvatarTone,
} from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import { prepareAvatarUpload } from "../shared/storeHelpers";
import type { BotInfo } from "../shared/types";
import { BotFace } from "./BotFace";

/** Zoo World avatar picker: real animal portraits, local animated image import, and classic geometric tones. */
export function BotAvatarPicker({
  value,
  existingBots,
  editingBotId,
  busy = false,
  onChange,
}: {
  value: string;
  existingBots: readonly Pick<BotInfo, "id" | "name" | "avatar">[];
  editingBotId?: string | null;
  busy?: boolean;
  onChange: (nextToken: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [showTones, setShowTones] = useState(() => Boolean(parseRoleTone(value)));

  const peerBots = existingBots.filter((bot) => bot.id !== editingBotId);
  const selectedAnimal = parseAnimalAvatarId(value);
  const selectedTone = parseRoleTone(value);
  const isCustomUpload = Boolean(parseCustomAvatarAttachmentId(value));

  const takenByAnimal = new Map<BotAnimalId, string[]>();
  const takenByTone = new Map<BotAvatarTone, string[]>();
  for (const bot of peerBots) {
    const animal = parseAnimalAvatarId(bot.avatar);
    if (animal) {
      const list = takenByAnimal.get(animal);
      if (list) list.push(bot.name);
      else takenByAnimal.set(animal, [bot.name]);
    }
    const tone = resolveBotAvatarTone(bot.avatar, bot.id);
    const toneList = takenByTone.get(tone);
    if (toneList) toneList.push(bot.name);
    else takenByTone.set(tone, [bot.name]);
  }

  const pickNextUnused = () => {
    setUploadError("");
    const usedAvatars = [...peerBots.map((bot) => bot.avatar), value];
    onChange(pickUniqueBotAnimalAvatar(usedAvatars));
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file || busy || uploading) return;
    setUploading(true);
    setUploadError("");
    try {
      const prepared = await prepareAvatarUpload(file);
      const { attachment } = await api.uploadAttachment({
        name: prepared.name,
        mimeType: prepared.mimeType,
        dataUrl: prepared.dataUrl,
        ...(prepared.width ? { width: prepared.width } : {}),
        ...(prepared.height ? { height: prepared.height } : {}),
      });
      onChange(`attachment://${attachment.id}`);
    } catch (error) {
      setUploadError(readableError(error, "头像上传失败，请重试。"));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  return (
    <div className="bot-avatar-picker" role="group" aria-label="机器人头像设置">
      <div className="bot-avatar-picker-head">
        <span className="bot-avatar-preview" aria-hidden="true">
          <BotFace avatar={value} seed={editingBotId ?? undefined} mood="rest" />
        </span>
        <div className="bot-avatar-picker-meta">
          <strong>{botAvatarLabel(value, editingBotId ?? undefined)}</strong>
          <small>
            {isCustomUpload
              ? "已使用本地导入头像（支持动态 GIF / WebP / APNG）"
              : "可选 Q 版萌系动物头像，或导入本地动态图片（GIF / WebP / APNG）"}
          </small>
        </div>
        <div className="bot-avatar-actions">
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept="image/gif,image/webp,image/png,image/jpeg,image/apng,.gif,.webp,.apng,.png,.jpg,.jpeg"
            onChange={(event) => void handleFileSelected(event.target.files?.[0])}
          />
          <button
            type="button"
            className="bot-avatar-shuffle-btn"
            disabled={busy || uploading}
            onClick={() => fileInputRef.current?.click()}
            title="从本地导入动态图片（GIF / WebP / APNG）或静态图片作为头像"
          >
            {uploading ? <LoaderCircle size={13} className="spin" /> : <Upload size={13} />}
            <span>{uploading ? "导入中…" : "导入动图"}</span>
          </button>
          <button
            type="button"
            className="bot-avatar-shuffle-btn"
            disabled={busy || uploading}
            onClick={pickNextUnused}
            title="换一只尚未使用的动物头像"
          >
            <Shuffle size={13} /> 换一只
          </button>
        </div>
      </div>

      {uploadError && <div className="bot-avatar-upload-error" role="alert">{uploadError}</div>}

      <div className="bot-avatar-swatch-grid">
        {BOT_ANIMAL_PRESETS.map((preset) => {
          const active = selectedAnimal === preset.id;
          const owners = takenByAnimal.get(preset.id);
          const ownerNote = owners && owners.length > 0 ? `（当前由「${owners.join("、")}」使用）` : "";
          return (
            <button
              type="button"
              key={preset.token}
              className={`bot-avatar-preset-btn ${active ? "is-active" : ""} ${owners ? "is-taken" : ""}`}
              disabled={busy || uploading}
              aria-pressed={active}
              aria-label={`${preset.label} · ${preset.roleHint}${ownerNote}`}
              title={`${preset.label} · ${preset.roleHint}${ownerNote}`}
              onClick={() => {
                setUploadError("");
                onChange(preset.token);
              }}
            >
              <BotFace avatar={preset.token} mood="rest" />
              {owners && !active && <span className="bot-avatar-used-dot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      <div className="bot-avatar-tone-footer">
        <button
          type="button"
          className="bot-avatar-tone-toggle"
          aria-expanded={showTones}
          onClick={() => setShowTones((cur) => !cur)}
        >
          <Palette size={12} />
          <span>{showTones ? "收起经典极简色块" : "使用经典极简色块"}</span>
        </button>
        {showTones && (
          <div className="bot-avatar-tone-grid">
            {BOT_AVATAR_PRESETS.map((preset) => {
              const active = selectedTone === preset.tone;
              const owners = takenByTone.get(preset.tone);
              const ownerNote = owners && owners.length > 0 ? `（色系由「${owners.join("、")}」使用）` : "";
              return (
                <button
                  type="button"
                  key={preset.token}
                  className={`bot-avatar-tone-btn ${active ? "is-active" : ""}`}
                  disabled={busy || uploading}
                  aria-pressed={active}
                  aria-label={`${preset.label}${ownerNote}`}
                  title={`${preset.label}${ownerNote}`}
                  onClick={() => {
                    setUploadError("");
                    onChange(preset.token);
                  }}
                >
                  <BotFace avatar={preset.token} mood="rest" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
