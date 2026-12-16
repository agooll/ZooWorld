import { Gauge, LoaderCircle } from "lucide-react";
import type { EffortOption } from "../shared/types";
import { SelectMenu } from "./SelectMenu";

interface EffortPickerProps {
  options: EffortOption[];
  value?: string;
  current?: string;
  disabled?: boolean;
  loading?: boolean;
  note?: string;
  error?: string;
  onRetry?: () => void;
  onChange: (effort: string | null) => Promise<void>;
}

/**
 * 推理档位选择器。
 * 只展示引擎实际返回的 options；没有返回时不伪造档位。
 */
export function EffortPicker({ options, value, current, disabled, loading, note, error, onRetry, onChange }: EffortPickerProps) {
  if (loading) {
    return (
      <span className="effort-picker is-loading" role="status" title="正在向执行端读取该模型的档位">
        <LoaderCircle className="spin" size={14} />
        <span>档位…</span>
      </span>
    );
  }
  if (options.length === 0) {
    // I5：探测失败必须显示为“读取失败”和明确原因，不能伪装成“该模型无档位”。
    const failed = Boolean(error);
    return (
      <span className={`effort-picker ${failed ? "is-error" : "is-empty"}`} title={error ?? note ?? (value ? "已保存的档位尚未得到当前模型确认；下一轮会回读校验" : "当前模型未提供推理档位")}>
        <Gauge size={14} />
        <span>{failed ? "档位读取失败" : value ? `档位 ${value}` : "无档位"}</span>
        {failed && onRetry && (
          <button type="button" className="effort-retry" onClick={onRetry} title="重新向执行端读取档位">
            重试档位
          </button>
        )}
      </span>
    );
  }
  const selected = value && value !== "default" && options.some((option) => option.value === value) ? value : "";
  const effective = current && options.some((option) => option.value === current) ? current : undefined;
  // 自绘列表：原生 option 弹层配色不受控，用户看到白底浅字。
  // “提供方默认”始终映射为空字符串，由上层转换成 null，不能把 "default" 当成用户选择。
  return (
    <SelectMenu
      className="effort-picker"
      triggerClassName="effort-trigger"
      ariaLabel="选择推理档位"
      title={note ?? "推理档位；运行中不能修改，下一轮生效"}
      value={selected}
      disabled={disabled}
      icon={<Gauge size={14} />}
      options={[
        { value: "", label: effective && effective !== "default" ? `默认（${effective}）` : "默认" },
        ...options.filter(option => option.value !== "default").map((option) => ({
          value: option.value,
          label: option.label,
          hint: option.label.trim().toLowerCase() === option.value.trim().toLowerCase() ? undefined : option.value,
        })),
      ]}
      onChange={(next) => onChange(next || null)}
    />
  );
}
