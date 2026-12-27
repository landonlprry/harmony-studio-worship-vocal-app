const paths = {
  play: <path d="M8 5.5v13l10.500-6.500z" fill="currentColor" stroke="none" />,
  pause: <path d="M8 5.500v13M16 5.500v13" strokeWidth="3.200" />,
  start: <path d="M6.500 6v12M18 6.500v11L9.500 12z" />,
  back: <path d="M14.500 5.500 8 12l6.500 6.500" />,
  mic: <><rect x="9" y="3.500" width="6" height="11" rx="3" /><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3" /></>,
  upload: <path d="M12 15.500v-11M7.500 8.500 12 4l4.500 4.500M5 15v4.500h14V15" />,
  download: <path d="M12 4v11M7.500 11 12 15.500l4.500-4.500M5 19.500h14" />,
  undo: <path d="M8 5 4.500 8.500 8 12M5 8.500h8.500a5 5 0 0 1 0 10H9" />,
  redo: <path d="m16 5 3.500 3.500L16 12M19 8.500h-8.500a5 5 0 0 0 0 10H15" />,
  trash: <path d="M5 7h14M9.500 7V4.500h5V7M7 7l.8 12.500h8.400L17 7" />,
  plus: <path d="M12 5.500v13M5.500 12h13" />,
  minus: <path d="M5.500 12h13" />,
  close: <path d="m6.500 6.500 11 11M17.500 6.500l-11 11" />,
  fit: <path d="M4.500 6v12M19.500 6v12M8 12h8M10 9.500 7.500 12l2.500 2.500M14 9.500l2.500 2.500-2.500 2.500" />,
  up: <path d="M12 19V5.500M6.500 11 12 5.500l5.500 5.500" />,
  down: <path d="M12 5v13.500M6.500 13l5.500 5.500 5.500-5.500" />,
  song: <path d="M9 17.500V6l10-2v11.500M9 17.500a2.500 2.500 0 1 1-5 0 2.500 2.500 0 0 1 5 0ZM19 15.500a2.500 2.500 0 1 1-5 0 2.500 2.500 0 0 1 5 0Z" />,
  parts: <path d="M4 7h9M8 12h12M5 17h8" strokeWidth="3" />,
  mix: <path d="M6 4v5M6 13v7M12 4v9M12 17v3M18 4v2M18 10v10M3.500 11h5M9.500 15h5M15.500 8h5" />,
  edit: <path d="M4 5.500h6v4H4zM10 10.500h7v4h-7zM15 15.500h5v4h-5z" />,
  voice: <path d="M5 10v4M9 6.500v11M13 9v6M17 5v14M21 10.500v3" strokeWidth="2.200" />,
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.800"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
  );
}
