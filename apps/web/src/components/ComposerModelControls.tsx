import { memo } from "react";
import { EffortPicker } from "./EffortPicker";
import { ModelPicker, type ModelScope } from "./ModelPicker";
import type { EffortOption, ModelOption, UnavailableModelGroup } from "../shared/types";

export interface ComposerModelSettings {
  models: ModelOption[];
  value: string;
  defaultModel?: string;
  unavailableGroups?: UnavailableModelGroup[];
  effortOptions: EffortOption[];
  effortValue?: string;
  effortCurrent?: string;
  effortLoading?: boolean;
  effortNote?: string;
  effortError?: string;
  onModelChange: (model: string, scope: ModelScope) => Promise<void>;
  onEffortChange: (effort: string | null) => Promise<void>;
  onEffortRetry?: () => void;
  onOpenProviders?: () => void;
}

export const ComposerModelControls = memo(function ComposerModelControls({ settings, disabled, onChangeModel, onChangeEffort }: {
  settings: ComposerModelSettings;
  disabled: boolean;
  onChangeModel: ComposerModelSettings["onModelChange"];
  onChangeEffort: ComposerModelSettings["onEffortChange"];
}) {
  return <div className="composer-model-controls" role="group" aria-label="模型与推理档位">
    <ModelPicker compact models={settings.models} value={settings.value} defaultModel={settings.defaultModel}
      unavailableGroups={settings.unavailableGroups} disabled={disabled} onChange={onChangeModel}
      onOpenProviders={settings.onOpenProviders} />
    <EffortPicker options={settings.effortOptions} value={settings.effortValue} current={settings.effortCurrent}
      loading={settings.effortLoading} note={settings.effortNote} error={settings.effortError}
      disabled={disabled} onChange={onChangeEffort} onRetry={settings.onEffortRetry} />
  </div>;
});
