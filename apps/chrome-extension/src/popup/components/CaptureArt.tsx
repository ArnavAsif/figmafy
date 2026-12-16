import type { CaptureMode } from '@web2figma/shared-schema';

export function TabArt() {
  return (
    <svg className="tab-art" viewBox="0 0 148 104" fill="none" aria-hidden="true">
      <defs>
        <pattern id="dots" width="9" height="9" patternUnits="userSpaceOnUse">
          <circle cx="4" cy="4" r=".85" fill="#e2bfe0" opacity=".38" />
        </pattern>
      </defs>
      <path fill="url(#dots)" d="M0 0h148v104H0z" />
      <g stroke="#372039" strokeWidth="1.7" strokeLinejoin="round">
        <rect x="54" y="21" width="69" height="63" rx="6" fill="#f58569" transform="rotate(16 88 52)" />
        <rect x="44" y="21" width="71" height="63" rx="6" fill="#c3a3f1" transform="rotate(4 80 52)" />
        <g transform="rotate(-10 70 53)">
          <rect x="33" y="17" width="74" height="62" rx="6" fill="#fff6e9" />
          <path d="M33 29h74" />
          <path d="M40 23h.1m4 0h.1m4 0h.1" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M40 36h60v20H40z" fill="#ff967d" stroke="none" />
          <path d="M40 56l13-12 8 7 9-6 14 11z" fill="#623769" stroke="none" />
          <circle cx="87" cy="43" r="4" fill="#ffedb6" stroke="none" />
          <path d="M40 63h27m-27 5h40" strokeLinecap="round" />
          {[[40,36],[100,36],[40,56],[100,56]].map(([x,y]) =>
            <rect key={x + '-' + y} x={x! - 2} y={y! - 2} width="4" height="4" fill="white" strokeWidth="1" />)}
        </g>
        <path d="M91 56l29 14-12 3 8 13-7 4-8-13-8 9z" fill="#ffcb65" strokeWidth="2.4" />
      </g>
      <path fill="#ffcf86" d="M20 20q0 9 8 9-8 0-8 9 0-9-8-9 8 0 8-9M127 41q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6" />
    </svg>
  );
}

export function ModeArt({ mode }: { mode: CaptureMode }) {
  const full = mode === 'full-page';
  const multi = mode === 'multi-section';
  const viewport = mode === 'visible-viewport';
  return (
    <svg width="42" height="34" viewBox="0 0 42 34" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        <rect x="6" y="2" width="30" height="30" rx="3" fill="var(--surface)" />
        <path d="M6 8h30M10 5h1m2 0h1" />
        <rect x="10" y="11" width="22" height="8" rx="1.2" stroke="none"
          fill={full || multi || viewport ? 'var(--art)' : 'var(--faint)'} />
        <path d="M10 22h10v7H10zm12 0h10v7H22z" stroke="none"
          fill={full || multi ? 'var(--art)' : 'var(--faint)'} />
        {mode === 'selected-section' && <rect x="3" y="11.5" width="36" height="9" rx="1.5" fill="var(--art)" />}
        {viewport && <path d="M2 21h38" strokeDasharray="3 2" />}
        {multi && <path d="M10 11h22v8H10zm0 11h10v7H10z" strokeWidth="1.1" />}
      </g>
    </svg>
  );
}
