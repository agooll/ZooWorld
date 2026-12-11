import { Check, Circle, HelpCircle, LoaderCircle, Send, Sparkles, Square, X } from "lucide-react";
import { useState } from "react";
import type { BotInfo, UserQuestionInfo } from "../shared/types";

export interface AskCardProps {
  question: UserQuestionInfo;
  bot?: BotInfo;
  onAnswer: (
    questionId: string,
    payload: { selectedOptions?: string[]; customText?: string; dismiss?: boolean },
  ) => Promise<void>;
}

export function AskCard({ question, bot, onAnswer }: AskCardProps) {
  const [selected, setSelected] = useState<string[]>(() => {
    const rec = question.options.find((opt) => opt.recommended);
    return rec && !question.multiSelect ? [rec.label] : [];
  });
  const [customText, setCustomText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const isPending = question.status === "pending";
  const allowCustom = question.allowCustom !== false;

  const toggleOption = (label: string) => {
    if (!isPending || submitting) return;
    setErr(null);
    if (question.multiSelect) {
      setSelected((cur) => (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]));
    } else {
      setSelected((cur) => (cur[0] === label ? [] : [label]));
    }
  };

  const handleSubmit = async (dismiss = false) => {
    if (submitting || !isPending) return;
    const trimmed = customText.trim();
    if (!dismiss && selected.length === 0 && !trimmed) {
      setErr("请至少选择一个选项，或填写补充说明");
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      await onAnswer(question.id, dismiss
        ? { dismiss: true }
        : {
            selectedOptions: selected,
            ...(trimmed ? { customText: trimmed } : {}),
          });
    } catch (error) {
      setErr(error instanceof Error ? error.message : "提交失败，请重试");
    } finally {
      setSubmitting(false);
    }
  };

  const statusText = question.status === "pending"
    ? (question.multiSelect ? "待确认 · 可多选" : "待确认 · 单选")
    : question.status === "answered"
      ? "已回答"
      : question.status === "dismissed"
        ? "已跳过"
        : "已超时";

  if (!isPending) {
    return (
      <section className={`ask-card is-resolved is-${question.status}`} aria-label="已处理提问卡">
        <div className="ask-card-head">
          <span className="ask-card-badge">
            <HelpCircle size={13} />
            <span>{bot?.name ? `${bot.name} 提问` : "提问卡"}</span>
          </span>
          <span className={`ask-card-status is-${question.status}`}>{statusText}</span>
        </div>
        <p className="ask-card-question is-compact">{question.question}</p>
        {question.answerText && (
          <div className="ask-card-answer-summary">
            <Check size={13} />
            <span>{question.answerText}</span>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="ask-card is-pending" role="region" aria-label="等待你确认的问题">
      <div className="ask-card-head">
        <span className="ask-card-badge">
          <HelpCircle size={14} />
          <span>{bot?.name ? `${bot.name} 想向你确认` : "需要你确认"}</span>
        </span>
        <span className="ask-card-status is-pending">{statusText}</span>
      </div>
      <p className="ask-card-question">{question.question}</p>
      {question.options.length > 0 && (
        <div className="ask-card-options" role={question.multiSelect ? "group" : "radiogroup"}>
          {question.options.map((opt) => {
            const active = selected.includes(opt.label);
            return (
              <button
                key={opt.label}
                type="button"
                className={`ask-card-option ${active ? "is-selected" : ""}`}
                role={question.multiSelect ? "checkbox" : "radio"}
                aria-checked={active}
                disabled={submitting}
                onClick={() => toggleOption(opt.label)}
              >
                <span className="ask-card-option-icon" aria-hidden="true">
                  {active ? <Check size={13} /> : question.multiSelect ? <Square size={13} /> : <Circle size={13} />}
                </span>
                <span className="ask-card-option-body">
                  <span className="ask-card-option-title">
                    <strong>{opt.label}</strong>
                    {opt.recommended && (
                      <span className="ask-card-rec-tag">
                        <Sparkles size={10} /> 推荐
                      </span>
                    )}
                  </span>
                  {opt.description && <small className="ask-card-option-desc">{opt.description}</small>}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {allowCustom && (
        <div className="ask-card-custom">
          <input
            type="text"
            value={customText}
            disabled={submitting}
            placeholder={question.options.length > 0 ? "补充说明或自定义方案（可选）…" : "输入你的回答…"}
            onChange={(e) => {
              setCustomText(e.target.value);
              if (err) setErr(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit(false);
              }
            }}
          />
        </div>
      )}
      {err && <div className="ask-card-error" role="alert">{err}</div>}
      <div className="ask-card-actions">
        <button
          type="button"
          className="ghost-button ask-card-skip"
          disabled={submitting}
          onClick={() => void handleSubmit(true)}
          title="跳过并让伙伴按推荐方案继续"
        >
          <X size={13} /> 跳过
        </button>
        <button
          type="button"
          className="primary-button ask-card-submit"
          disabled={submitting || (selected.length === 0 && !customText.trim())}
          onClick={() => void handleSubmit(false)}
        >
          {submitting ? <LoaderCircle size={13} className="spin" /> : <Send size={13} />}
          <span>提交选择</span>
        </button>
      </div>
    </section>
  );
}
