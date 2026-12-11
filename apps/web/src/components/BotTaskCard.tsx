import { CircleAlert, LoaderCircle, MessageCircleQuestion, X } from "lucide-react";
import type { BotTaskInfo, BotTaskStatus } from "../shared/types";

const statusLabel: Record<BotTaskStatus, string> = {
  queued: "排队中",
  running: "正在回答",
  cancelling: "正在取消",
  completed: "已回答",
  failed: "失败",
  cancelled: "已取消",
  blocked: "已阻塞",
  result_unknown: "结果未知",
};

interface BotTaskCardProps {
  tasks: BotTaskInfo[];
  onCancel: (taskId: string) => Promise<void>;
  cancellingId?: string | null;
}

/** C3：异步机器人任务卡。任务不是消息，不冒充目标机器人发言。 */
export function BotTaskList({ tasks, onCancel, cancellingId }: BotTaskCardProps) {
  if (tasks.length === 0) return null;
  return (
    <section className="bot-task-list" aria-label="异步机器人任务">
      {tasks.map((task) => {
        const active = task.status === "queued" || task.status === "running" || task.status === "cancelling";
        const canCancel = active && task.status !== "cancelling";
        return (
          <article className={`bot-task-card bot-task-${task.status}`} key={task.id}>
            <header className="bot-task-head">
              <span className="bot-task-icon" aria-hidden="true">
                {task.status === "running" ? <LoaderCircle className="spin" size={16} /> : <MessageCircleQuestion size={16} />}
              </span>
              <div className="bot-task-title">
                <strong>向 @{task.targetName} 提问</strong>
                <span className={`bot-task-status bot-task-status-${task.status}`}>{statusLabel[task.status]}</span>
              </div>
              {canCancel && (
                <button
                  type="button"
                  className="bot-task-cancel"
                  disabled={cancellingId === task.id}
                  onClick={() => void onCancel(task.id)}
                  title="取消这个异步任务；父轮结束不会自动取消它"
                >
                  <X size={14} /> 取消
                </button>
              )}
            </header>
            <p className="bot-task-question">{task.questionPreview}{task.questionPreview.length >= 240 ? "…" : ""}</p>
            {task.resultText && (
              <div className="bot-task-result">
                <span>回答（来自另一机器人，未经验证）</span>
                <p>{task.resultText}</p>
              </div>
            )}
            {task.errorText && (
              <p className="bot-task-error">
                <CircleAlert size={14} /> {task.errorText}
                {task.errorCode ? `（${task.errorCode}）` : ""}
              </p>
            )}
            <footer className="bot-task-foot">
              <span>{new Date(task.createdAt).toLocaleString()}</span>
              <span>{task.status === "completed" ? "结果只回本会话任务卡，不会触发房间转发" : "父轮结束后任务仍会继续；可在这里取消"}</span>
            </footer>
          </article>
        );
      })}
    </section>
  );
}
