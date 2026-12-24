import { useState } from 'react';
import { isHexColor, toHexColor } from '../lib/format';
import { fieldClass } from './ui';

// A color chosen with the browser's picker or typed as a hex code.
export function ColorField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (color: string) => void;
}) {
  // Text being typed; until it is a color, the last valid one stays in use.
  const [typed, setTyped] = useState<string>();
  // A color chosen another way, such as a swatch, replaces typed text.
  const current = typed !== undefined && (!isHexColor(typed) || toHexColor(typed) === value);
  return (
    <span className="flex items-center gap-2">
      <input
        type="color"
        aria-label={`${label}, picker`}
        value={value}
        onChange={(e) => {
          setTyped(undefined);
          onChange(e.target.value);
        }}
        className="size-9 shrink-0 cursor-pointer rounded border border-line bg-page"
      />
      <input
        aria-label={`${label}, hex code`}
        value={current ? typed : value}
        maxLength={7}
        spellCheck={false}
        aria-invalid={typed !== undefined && !isHexColor(typed)}
        onChange={(e) => {
          setTyped(e.target.value);
          if (isHexColor(e.target.value)) onChange(toHexColor(e.target.value));
        }}
        onBlur={() => setTyped(undefined)}
        className={`${fieldClass} w-24 py-1.5 font-mono`}
      />
    </span>
  );
}
