import { Route, Square } from "lucide-react";
import type { GoalInfo, GoalStatus } from "../../shared/types";

export interface RunControlStripProps {
  running: boolean;
  goal: GoalInfo;
  goalLabels: Record<GoalStatus, string>;
  interrupting: boolean;
  onInterrupt: () => void;
  onOpenGoal: () => void;
}

export function RunControlStrip(props: RunControlStripProps) {
  const {
    running,
    goal,
    goalLabels,
    interrupting,
    onInterrupt,
    onOpenGoal,
  } = props;

  return (
    <div className="run-control-strip" role="region" aria-label="目标运行状态">
      <div className="run-control-main">
        <span className="mini-pulse" />
        <span className="run-control-text">
          目标：{goal.title} · {goalLabels[goal.status]}
        </span>
        <div className="run-control-actions">
          {running && (
            <button type="button" disabled={interrupting} onClick={onInterrupt}>
              <Square size={12} /> 停止任务
            </button>
          )}
          <button type="button" onClick={onOpenGoal}><Route size={12} /> 管理目标</button>
        </div>
      </div>
    </div>
  );
}
