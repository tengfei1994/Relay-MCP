import { Search, X } from "lucide-react";
import { useRef } from "react";
import "./directory.css";

interface DirectorySearchProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  busy?: boolean;
}

export function DirectorySearch({ label, value, onChange, placeholder, busy }: DirectorySearchProps) {
  const input = useRef<HTMLInputElement>(null);
  function clear() {
    onChange("");
    input.current?.focus();
  }
  return <div className="directory-search">
    <Search size={16} aria-hidden="true" />
    <input ref={input} aria-label={label} aria-busy={busy} value={value} placeholder={placeholder ?? label}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Escape" && value && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          clear();
        }
      }} />
    {value && <button type="button" aria-label="Clear search" onClick={clear}><X size={15} aria-hidden="true" /></button>}
  </div>;
}
