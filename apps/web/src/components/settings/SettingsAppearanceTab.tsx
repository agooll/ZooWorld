import { Palette, Rows3, Sparkles } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { AppearancePrefs } from "../settingsPrefs";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows, SettingsSwitch } from "./SettingsPrimitives";

export function SettingsAppearanceTab({
  appearance,
  setAppearance,
}: {
  appearance: AppearancePrefs;
  setAppearance: Dispatch<SetStateAction<AppearancePrefs>>;
}) {
  return (
    <>
      <SettingsLead>调整界面外观与排版密度，仅在当前设备生效。</SettingsLead>
      <SettingsGroup label="显示" anchor="appearance-controls">
        <SettingsRows>
          <SettingRow
            icon={Palette}
            tone="violet"
            title="颜色主题"
            subtitle="深色、浅色，或跟随系统自动切换"
          >
            <div className="settings-segmented" role="group" aria-label="颜色主题">
              <button
                type="button"
                aria-pressed={appearance.theme === "dark"}
                className={appearance.theme === "dark" ? "is-active" : ""}
                onClick={() => setAppearance((current) => ({ ...current, theme: "dark" }))}
              >
                深色
              </button>
              <button
                type="button"
                aria-pressed={appearance.theme === "light"}
                className={appearance.theme === "light" ? "is-active" : ""}
                onClick={() => setAppearance((current) => ({ ...current, theme: "light" }))}
              >
                浅色
              </button>
              <button
                type="button"
                aria-pressed={appearance.theme === "system"}
                className={appearance.theme === "system" ? "is-active" : ""}
                onClick={() => setAppearance((current) => ({ ...current, theme: "system" }))}
              >
                跟随系统
              </button>
            </div>
          </SettingRow>
          <SettingRow
            icon={Rows3}
            tone="blue"
            title="界面密度"
            subtitle="紧凑模式会收紧列表和卡片间距"
          >
            <div className="settings-segmented" role="group" aria-label="界面密度">
              <button
                type="button"
                aria-pressed={appearance.density === "comfortable"}
                className={appearance.density === "comfortable" ? "is-active" : ""}
                onClick={() => setAppearance((current) => ({ ...current, density: "comfortable" }))}
              >
                标准
              </button>
              <button
                type="button"
                aria-pressed={appearance.density === "compact"}
                className={appearance.density === "compact" ? "is-active" : ""}
                onClick={() => setAppearance((current) => ({ ...current, density: "compact" }))}
              >
                紧凑
              </button>
            </div>
          </SettingRow>
          <SettingRow
            icon={Sparkles}
            tone="teal"
            title="减少动画"
            subtitle="关闭界面淡入与过渡动效"
          >
            <SettingsSwitch
              label="减少动画"
              checked={appearance.reduceMotion}
              onChange={(next) => setAppearance((current) => ({ ...current, reduceMotion: next }))}
            />
          </SettingRow>
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}
