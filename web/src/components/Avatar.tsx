import { ARCHITECT_ID } from "../lib/types.ts";

/** Saturated hues, one per bot, picked by a hash of the id. Eyes take a dark tint of the same hue. */
const HUES = [55, 155, 295, 245, 0, 95, 200, 330];
const SHAPES = [
  // squircle
  "M8 4h24c2.2 0 4 1.8 4 4v24c0 2.2-1.8 4-4 4H8c-2.2 0-4-1.8-4-4V8c0-2.2 1.8-4 4-4Z",
  // soft diamond
  "M20 3.5c1.1 0 2.1.5 2.9 1.2l12.4 12.4c1.6 1.6 1.6 4.2 0 5.8L22.9 35.3a4.1 4.1 0 0 1-5.8 0L4.7 22.9a4.1 4.1 0 0 1 0-5.8L17.1 4.7A4.1 4.1 0 0 1 20 3.5Z",
  // cloud
  "M13 9.5a7 7 0 0 1 13.4-1.2A7 7 0 0 1 34 18.6a7 7 0 0 1-4.5 13.9H11a7.5 7.5 0 0 1-2.3-14.6A7 7 0 0 1 13 9.5Z",
  // blob
  "M20 4c8.2 0 15.5 5.6 15.5 14.6 0 9.6-6.8 17.4-15.8 17.4C10.8 36 4.5 29 4.5 19.6 4.5 10.6 11.4 4 20 4Z",
];

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A small creature per bot: shape, color and gaze come from its id, so it never changes. */
export function Avatar({ id, size = 40, badge }: { id: string; size?: number; badge?: number }) {
  if (id === ARCHITECT_ID) return <ArchitectAvatar size={size} badge={badge} />;
  const h = hash(id);
  const hue = HUES[h % HUES.length]!;
  const shape = SHAPES[(h >>> 4) % SHAPES.length]!;
  const look = ((h >>> 8) % 3) - 1; // eyes look left, ahead or right
  const gid = `av-${id.replace(/[^a-z0-9]/gi, "")}`;
  return (
    <span className="avatar" style={{ width: size, height: size }}>
      <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true">
        <defs>
          <radialGradient id={gid} cx="35%" cy="28%" r="80%">
            <stop offset="0" stopColor={`oklch(0.86 0.13 ${hue})`} />
            <stop offset="1" stopColor={`oklch(0.66 0.19 ${hue})`} />
          </radialGradient>
        </defs>
        <path d={shape} fill={`url(#${gid})`} />
        <ellipse cx={15.5 + look} cy={19} rx={2.2} ry={1.6} fill={`oklch(0.3 0.08 ${hue})`} />
        <ellipse cx={24.5 + look} cy={19} rx={2.2} ry={1.6} fill={`oklch(0.3 0.08 ${hue})`} />
      </svg>
      {badge ? <span className="avatar-badge">{badge > 9 ? "9+" : badge}</span> : null}
    </span>
  );
}

/** The architect builds bots: a cluster of four small ones. */
function ArchitectAvatar({ size, badge }: { size: number; badge?: number }) {
  const parts: Array<[number, number, string]> = [[55, 0, SHAPES[1]!], [245, 1, SHAPES[2]!], [155, 2, SHAPES[0]!], [295, 3, SHAPES[3]!]];
  return (
    <span className="avatar" style={{ width: size, height: size }}>
      <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true">
        {parts.map(([hue, i, d]) => (
          <g key={i} transform={`translate(${(i % 2) * 19 + 1} ${Math.floor(i / 2) * 19 + 1}) scale(0.47)`}>
            <path d={d} fill={`oklch(0.74 0.17 ${hue})`} />
            <ellipse cx={15.5} cy={19} rx={2.4} ry={1.8} fill={`oklch(0.3 0.08 ${hue})`} />
            <ellipse cx={24.5} cy={19} rx={2.4} ry={1.8} fill={`oklch(0.3 0.08 ${hue})`} />
          </g>
        ))}
      </svg>
      {badge ? <span className="avatar-badge">{badge > 9 ? "9+" : badge}</span> : null}
    </span>
  );
}
