const paths = {
  panel: 'M3 4h18v16H3z M9 4v16',
  coin: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M15 8h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9 M12 6v2m0 8v2',
  layers: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  providers: 'M3 4h18v6H3z M3 14h18v6H3z M6 7h1 M6 17h1',
  routes: 'M3 4h6v5H3z M15 3h6v5h-6z M15 16h6v5h-6z M6 9v7q0 2.5 3 2.5h6 M9 6h6',
  observe: 'M2 12h5l3-9 4 18 3-9h5',
  settings: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10 M7 4h4v4H7z M13 10h4v4h-4z M7 16h4v4H7z',
  test: 'M2 4h20v16H2z M6 9l3 3-3 3m6 0h5',
  success: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M8 12l3 3 5-6',
  fingerprint: 'M3 10a9 9 0 0 1 18 1v3 M4 15v-3m3 8c2-4 0-7 1-10a4.5 4.5 0 0 1 8.5 2l.5 6 M12 12q0 6-1 10m4-1v-1',
  assistant: 'M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9z M19 2v6m-3-3h6',
  agent2api: 'M8 7l-6 5 6 5m8-10 6 5-6 5M14 3l-4 18',
  refresh: 'M20 10a8 8 0 1 0-1 7 M20 4v6h-6',
  menu: 'M3 5h18M3 12h18M3 19h18',
};

export default function Icon({ name, size = 18 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}
