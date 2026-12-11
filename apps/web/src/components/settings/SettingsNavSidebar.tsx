import { ArrowDownUp, Laptop, Palette, Search, Sparkles, Wallet, X, type LucideIcon } from "lucide-react";
import type { RefObject } from "react";
import { SETTINGS_PAGES, type SettingsLocation, type SettingsPageId, type SettingsSearchHit } from "../settingsModel";

const PAGE_ICONS: Record<SettingsPageId, LucideIcon> = {
  device: Laptop,
  ai: Sparkles,
  usage: Wallet,
  transfer: ArrowDownUp,
  appearance: Palette,
};

const NAV_GROUPS = ["本机", "AI", "数据", "应用"];

export function SettingsNavSidebar({
  displayName,
  query,
  searchRef,
  busy,
  location,
  searchHits,
  onQueryChange,
  onSelectSearchHit,
  onNavigatePage,
}: {
  displayName: string;
  query: string;
  searchRef: RefObject<HTMLInputElement | null>;
  busy: boolean;
  location: SettingsLocation;
  searchHits: SettingsSearchHit[];
  onQueryChange: (next: string) => void;
  onSelectSearchHit: (hit: SettingsSearchHit) => void;
  onNavigatePage: (page: SettingsLocation) => void;
}) {
  return (
    <aside className="settings-nav">
      <div className="settings-nav-header">
        <h2 id="settings-title">设置</h2>
        <span>{displayName}</span>
      </div>
      <label className="settings-search">
        <Search size={15} />
        <input
          ref={searchRef}
          type="search"
          value={query}
          disabled={busy}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="搜索设置"
          aria-label="搜索设置"
        />
        {query && (
          <button type="button" disabled={busy} onClick={() => onQueryChange("")} aria-label="清除搜索" title="清除搜索">
            <X size={13} />
          </button>
        )}
      </label>
      <nav className="settings-nav-groups" aria-label={query.trim() ? "搜索结果" : "设置分组"}>
        {query.trim() ? (
          searchHits.length === 0 ? (
            <div className="settings-nav-empty"><Search size={18} /><span>没有匹配的设置</span></div>
          ) : (
            <div className="settings-nav-group" role="list">
              <div className="settings-nav-label">搜索结果 · {searchHits.length}</div>
              {searchHits.map((hit) => (
                <button
                  type="button"
                  role="listitem"
                  key={`${hit.page}:${hit.tab}:${hit.anchor ?? ""}:${hit.label}`}
                  disabled={busy}
                  aria-label={`${hit.label}（${hit.pageLabel} · ${hit.tabLabel}）`}
                  onClick={() => onSelectSearchHit(hit)}
                >
                  <Search size={15} />
                  <span>{hit.label}</span>
                  <small className="settings-nav-hit-path">{hit.pageLabel} · {hit.tabLabel}</small>
                </button>
              ))}
            </div>
          )
        ) : (
          NAV_GROUPS.map((group) => {
            const items = SETTINGS_PAGES.filter((page) => page.group === group);
            if (items.length === 0) return null;
            return (
              <div className="settings-nav-group" key={group}>
                <div className="settings-nav-label">{group}</div>
                {items.map((page) => {
                  const Icon = PAGE_ICONS[page.id];
                  const current = page.id === location.page;
                  return (
                    <button
                      type="button"
                      key={page.id}
                      disabled={busy}
                      className={current ? "is-active" : ""}
                      aria-current={current ? "page" : undefined}
                      onClick={() => onNavigatePage({ page: page.id, tab: page.tabs[0]!.id })}
                    >
                      <Icon size={16} />
                      <span>{page.label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })
        )}
      </nav>
    </aside>
  );
}
