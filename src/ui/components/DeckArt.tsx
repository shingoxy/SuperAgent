import React from 'react';

const glyphs = {
  system: 'M3 4h18v13H3zM12 17v3m-5 0h10',
  ice: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  space: 'M20 15A9 9 0 0 1 9 3a9.3 9.3 0 1 0 11 12Z',
  aurora: 'M2 16Q8 0 12 12T22 7M2 21Q8 5 12 17T22 12',
  layers: 'M12 2l10 6-10 6L2 8zM2 12l10 6 10-6M2 16l10 6 10-6',
  audit: 'M12 3l9 4v5q0 6-9 10-9-4-9-10V7zM8 12l3 3 5-6',
  chat: 'M4 4h16v13H9l-5 4z',
  folder: 'M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z M2 10h20',
  send: 'M12 20V4m-7 7 7-7 7 7',
  clip: 'M20 11 11 20a6 6 0 0 1-8-8l10-10a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8',
};

export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return <svg className="deck-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={glyphs[name]} /></svg>;
}

export function Spark() {
  const id = React.useId();
  return (
    <svg className="deck-spark" aria-hidden="true" viewBox="0 0 48 48">
      <defs><linearGradient id={id} x2=".8" y2="1">
        <stop stopColor="#b7faff" /><stop offset=".46" stopColor="var(--halo,var(--c-blue))" /><stop offset="1" stopColor="var(--c-purple)" />
      </linearGradient></defs>
      <path fill={`url(#${id})`} d="M23 1Q26 19 45 24Q26 27 23 47Q19 28 1 24Q19 20 23 1" />
      <path fill="white" d="M23 13Q25 22 33 24Q25 26 23 35Q21 26 13 24Q21 22 23 13M39 1l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
    </svg>
  );
}

// 光带只绘制一次，轮询更新不驱动背景动画。
export const Atmosphere = React.memo(function Atmosphere() {
  return (
    <svg className="deck-sky" viewBox="0 0 1500 950" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="silk">
        <stop stopColor="var(--light)" /><stop offset=".42" stopColor="var(--glow)" />
        <stop offset=".76" stopColor="var(--light)" /><stop offset="1" stopColor="var(--glow)" />
      </linearGradient></defs>
      <g stroke="url(#silk)" fill="none">
        {Array.from({ length: 26 }, (_, i) => (
          <path key={i} opacity={i % 8 ? .08 : .32} d={`M-80 880 C500 ${880-i*8} 700 ${1070-i*9} 990 ${753+i*4} S1350 ${810-i*6} 1600 ${390+i*6} M-80 ${240+i*7} C510 ${1070-i*5} 780 ${60+i*9} 1120 ${260+i*4} S1390 ${60+i*2} 1600 -80`} />
        ))}
      </g>
    </svg>
  );
});
