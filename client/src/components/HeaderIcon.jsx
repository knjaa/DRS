const paths = {
  globe:
    'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M4 6.5q8 3 16 0M4 17.5q8-3 16 0M12 2c-6 5-6 15 0 20 6-5 6-15 0-20',
  moon: 'M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z',
  sun: 'M18 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.6 1.6m12.8 12.8L20 20M20 4l-1.6 1.6M5.6 18.4L4 20',
  down: 'M5 9l7 7 7-7',
  bell: 'M5 11a7 7 0 1 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7M10 21q2 2 4 0M12 2v2',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M5 5l14 14M19 5 5 19',
}
export function HeaderIcon({ name }) {
  return (
    <svg
      aria-hidden="true"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}
