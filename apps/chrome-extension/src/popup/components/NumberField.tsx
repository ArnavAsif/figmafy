import { useState } from 'react';

interface Props {
  id?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}

export function NumberField({ id, label, value, min, max, onCommit }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  return <input id={id} aria-label={label} className="input" type="text" inputMode="numeric"
    value={draft ?? String(value)}
    onFocus={e => e.currentTarget.select()}
    onChange={e => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
    onKeyDown={e => {
      if (e.key === 'Enter') e.currentTarget.blur();
      if (e.key === 'Escape') setDraft(null);
    }}
    onBlur={() => {
      if (draft) onCommit(Math.min(max, Math.max(min, Number(draft))));
      setDraft(null);
    }} />;
}
