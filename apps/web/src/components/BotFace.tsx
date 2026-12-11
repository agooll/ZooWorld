import { useState, type CSSProperties } from "react";
import { parseRoleTone, resolveBotAvatarMedia } from "../../../../packages/protocol/src/index.ts";

export type BotMood = "rest" | "idle" | "thinking" | "speaking" | "waiting";

export { parseRoleTone };

export function botMood(turnStatus?: string, hasVisibleText?: boolean): BotMood {
  if (turnStatus === "waiting_approval") return "waiting";
  if (turnStatus === "running") return hasVisibleText ? "speaking" : "thinking";
  return "idle";
}

export function BotFace({
  avatar,
  seed,
  mood = "idle",
}: {
  avatar?: string;
  seed?: string;
  mood?: BotMood;
}) {
  const media = resolveBotAvatarMedia(avatar, seed);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const style = {
    "--face-from": media.preset.from,
    "--face-to": media.preset.to,
  } as CSSProperties;

  const showPhoto = (media.kind === "animal" || media.kind === "custom") && failedSrc !== media.src;

  return (
    <span className="bot-face" data-mood={mood} data-tone={media.tone} data-kind={showPhoto ? media.kind : "tone"} style={style} aria-hidden="true">
      <span className={`bot-face-shell ${showPhoto ? "is-photo" : ""}`}>
        {showPhoto ? (
          <>
            <img
              className="bot-face-img"
              src={media.src}
              alt=""
              draggable={false}
              loading="lazy"
              onError={() => setFailedSrc(media.src)}
            />
            <span className="bot-face-ring" />
          </>
        ) : (
          <svg className="bot-face-svg" viewBox="0 0 40 40" fill="none">
            <ellipse className="bot-face-paw-halo" cx="20" cy="19.5" rx="14" ry="13.5" />
            <g className="bot-face-paw-toes">
              <ellipse className="bot-face-paw-toe" cx="12.2" cy="14.9" rx="2.9" ry="3.7" transform="rotate(-18 12.2 14.9)" />
              <ellipse className="bot-face-paw-toe" cx="20" cy="11.9" rx="3.1" ry="3.9" />
              <ellipse className="bot-face-paw-toe" cx="27.8" cy="14.9" rx="2.9" ry="3.7" transform="rotate(18 27.8 14.9)" />
            </g>
            <path
              className="bot-face-paw-pad"
              d="M20 17.8c-4.55 0-8.2 3.35-8.2 7.1 0 2.8 2.1 4.75 4.9 4.75 1.3 0 2.2-.48 3.3-.48s2 .48 3.3.48c2.8 0 4.9-1.95 4.9-4.75 0-3.75-3.65-7.1-8.2-7.1Z"
            />
          </svg>
        )}
      </span>
      {showPhoto && mood === "waiting" && <span className="bot-face-wait-dot" />}
    </span>
  );
}
