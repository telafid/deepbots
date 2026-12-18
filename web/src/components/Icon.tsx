/** One stroke icon set: 16px grid, 1.5 stroke, round caps and joins. */
const paths = {
  send: "M2.5 8h9M8 3.5 12.5 8 8 12.5",
  arrowUp: "M8 13V3.5M3.5 8 8 3.5 12.5 8",
  chevron: "M6 4l4 4-4 4",
  chevronDown: "M4 6l4 4 4-4",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
  x: "M4 4l8 8M12 4l-8 8",
  external: "M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5",
  alert: "M8 2.5 14 13H2L8 2.5ZM8 6.5v3M8 11.2v.1",
  shield: "M8 2 13 4v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4l5-2ZM6 8l1.5 1.5L10.5 6.5",
  menu: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11",
  panel: "M2.5 3h11v10h-11zM10 3v10",
  sidebar: "M2.5 3h11v10h-11zM6 3v10",
  refresh: "M13 3v3.5H9.5M12.6 6.4A5 5 0 1 0 13 9",
  logout: "M6 13.5H3V2.5h3M10 11l3-3-3-3M13 8H6",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 5v3l2 1.5",
  chat: "M3 3.5h10v7.5H7.5L4.5 13.5V11H3z",
  sparkle: "M8 2.5 9.3 6.7 13.5 8 9.3 9.3 8 13.5 6.7 9.3 2.5 8 6.7 6.7Z",
  bolt: "M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z",
  pulse: "M1.5 8h3l2-4.5 3 9 2-4.5h3",
  scale: "M8 2.5v11M5 13.5h6M3 5h10M3 5 1.5 9h3zM13 5l-1.5 4h3z",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM10.3 10.3 13.5 13.5",
  plus: "M8 3v10M3 8h10",
  folder: "M2 4V12.5h12V5.5H8L6.5 4z",
  copy: "M5.5 5.5h7v7h-7zM3.5 10.5v-7h7",
  globe: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.5 8h11M8 2.5c1.5 1.6 2.2 3.4 2.2 5.5S9.5 11.9 8 13.5M8 2.5C6.5 4.1 5.8 5.9 5.8 8s.7 3.9 2.2 5.5",
  book: "M3 3h4a1 1 0 0 1 1 1 1 1 0 0 1 1-1h4v9H9a1 1 0 0 0-1 1 1 1 0 0 0-1-1H3zM8 4v9",
  key: "M10.5 2.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM8.4 7.6 2.5 13.5M4 12l1.5 1.5M5.5 10.5 7 12",
  webhook: "M6 4.5a2 2 0 1 1 3 1.7L7 10M4.5 11a2 2 0 1 1 1-3.7M10 11h-4.5M11.5 13a2 2 0 1 0-1.5-3.3",
  sliders: "M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6M10.5 3v3M5.5 10v3",
  filter: "M2.5 3.5h11L9.5 8.5v4l-3 1.5v-5.5z",
  plug: "M6 2.5v3M10 2.5v3M4.5 5.5h7V8a3.5 3.5 0 0 1-7 0zM8 11.5v2",
  dot: "M8 7.9v.2",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
