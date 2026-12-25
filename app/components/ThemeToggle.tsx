"use client";

import { useEffect, useState } from 'react';

export const THEME_STORAGE_KEY = 'fish_dice_theme';
export const THEME_EVENT = 'fish-dice-theme-change';

export type ThemeMode = 'dark' | 'light';

/** 把主题写到 <html data-theme> 上（暗色为默认，不写属性） */
export function applyTheme(mode: ThemeMode) {
  const root = document.documentElement;
  if (mode === 'light') {
    root.setAttribute('data-theme', 'light');
  } else {
    root.removeAttribute('data-theme');
  }
  root.style.colorScheme = mode;
}

interface ThemeToggleProps {
  /** 仅显示图标，用于空间紧凑的头部 */
  compact?: boolean;
  className?: string;
}

export default function ThemeToggle({ compact = false, className = '' }: ThemeToggleProps) {
  const [mode, setMode] = useState<ThemeMode>('dark');

  useEffect(() => {
    const sync = () => {
      setMode(document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
    };
    sync();
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, []);

  const toggle = () => {
    const next: ThemeMode = mode === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // localStorage 不可用时仅本次生效
    }
    window.dispatchEvent(new Event(THEME_EVENT));
  };

  const label = mode === 'light' ? '亮色' : '暗色';

  return (
    <button
      type="button"
      onClick={toggle}
      title={`当前为${label}模式，点击切换为${mode === 'light' ? '暗色' : '亮色'}模式`}
      aria-label="切换亮色 / 暗色主题"
      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800 text-slate-300 hover:text-cyan-400 hover:border-cyan-600 text-xs font-bold transition shrink-0 ${className}`}
    >
      <span className="text-sm leading-none">{mode === 'light' ? '☀️' : '🌙'}</span>
      {!compact && <span>{label}</span>}
    </button>
  );
}
