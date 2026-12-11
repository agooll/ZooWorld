import { useState, type CSSProperties } from "react";
import { resolveBotAvatarMedia } from "../../../../packages/protocol/src/index.ts";
import type { BotInfo, RoomMemberInfo } from "../shared/types";

export function RoomAvatarCollage({
  members,
  bots,
  size = "md",
}: {
  members: RoomMemberInfo[];
  bots: BotInfo[];
  size?: "sm" | "md" | "lg";
}) {
  const [failedSrcs, setFailedSrcs] = useState<Set<string>>(() => new Set());
  const active = members
    .filter((m) => !m.removedAt)
    .sort((a, b) => Number(b.role === "coordinator") - Number(a.role === "coordinator"));
  const top3 = active.slice(0, 3);

  return (
    <span className={`room-collage room-collage-${size}`} aria-hidden="true">
      {top3.map((member, index) => {
        const bot = bots.find((b) => b.id === member.botId);
        const media = resolveBotAvatarMedia(bot?.avatar, member.botId);
        const style = {
          "--face-from": media.preset.from,
          "--face-to": media.preset.to,
        } as CSSProperties;
        const showPhoto = (media.kind === "animal" || media.kind === "custom") && !failedSrcs.has(media.src);
        return (
          <span
            key={member.botId}
            className={`room-collage-bubble bubble-${index} tone-${media.tone} ${showPhoto ? "is-photo" : ""}`}
            style={style}
            title={member.name}
          >
            {showPhoto ? (
              <img
                className="room-collage-img"
                src={media.src}
                alt=""
                draggable={false}
                loading="lazy"
                onError={() => setFailedSrcs((cur) => new Set(cur).add(media.src))}
              />
            ) : (
              <svg className="room-collage-paw" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <ellipse cx="7.4" cy="9.1" rx="2.1" ry="2.6" transform="rotate(-16 7.4 9.1)" />
                <ellipse cx="12" cy="7.2" rx="2.2" ry="2.8" />
                <ellipse cx="16.6" cy="9.1" rx="2.1" ry="2.6" transform="rotate(16 16.6 9.1)" />
                <path d="M12 10.9c-2.9 0-5.1 2.1-5.1 4.4 0 1.8 1.3 3 3.1 3 .8 0 1.4-.3 2-.3s1.2.3 2 .3c1.8 0 3.1-1.2 3.1-3 0-2.3-2.2-4.4-5.1-4.4Z" />
              </svg>
            )}
          </span>
        );
      })}
    </span>
  );
}
