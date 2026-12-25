"use client";

import { useState } from 'react';
import type { Combatant, CombatantStatus } from './roomTypes';
import { DEFAULT_AVATAR } from '../../lib/constants';

export const COMBAT_STATUS_META: Record<CombatantStatus, { label: string; cls: string }> = {
  normal: { label: '正常', cls: 'bg-slate-700/80 text-slate-300' },
  unconscious: { label: '昏迷', cls: 'bg-blue-900/80 text-blue-200' },
  dying: { label: '濒死', cls: 'bg-amber-900/80 text-amber-200' },
  dead: { label: '死亡', cls: 'bg-slate-800 text-slate-500' },
};

// 保持"死亡角色固定在末尾"的排序不变式
export function normalizeCombatOrder(list: Combatant[]): Combatant[] {
  const alive = list.filter(c => c.status !== 'dead');
  const dead = list.filter(c => c.status === 'dead');
  return [...alive, ...dead];
}

interface CombatOrderListProps {
  combatants: Combatant[];
  onChange?: (next: Combatant[]) => void;
  editable?: boolean;
  statusEditable?: boolean;
  currentCid?: string | null;
}

export default function CombatOrderList({
  combatants,
  onChange,
  editable = false,
  statusEditable = false,
  currentCid = null,
}: CombatOrderListProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  const aliveCount = combatants.filter(c => c.status !== 'dead').length;

  const move = (from: number, to: number) => {
    if (!onChange) return;
    if (from === to) return;
    // 死亡角色不可移动，也不允许把存活角色拖到死亡区
    if (from >= aliveCount || to >= aliveCount) return;
    const next = [...combatants];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(normalizeCombatOrder(next));
  };

  const setStatus = (index: number, status: CombatantStatus) => {
    if (!onChange) return;
    const next = combatants.map((c, i) => (i === index ? { ...c, status } : c));
    onChange(normalizeCombatOrder(next));
  };

  return (
    <div className="flex flex-col gap-1">
      {combatants.map((c, index) => {
        const isDead = c.status === 'dead';
        const isCurrent = currentCid === c.cid;
        return (
          <div
            key={c.cid}
            draggable={editable && !isDead}
            onDragStart={() => setDragIndex(index)}
            onDragOver={e => {
              if (!editable || isDead) return;
              e.preventDefault();
              setOverIndex(index);
            }}
            onDragLeave={() => setOverIndex(prev => (prev === index ? null : prev))}
            onDrop={e => {
              e.preventDefault();
              if (dragIndex !== null) move(dragIndex, index);
              setDragIndex(null);
              setOverIndex(null);
            }}
            onDragEnd={() => { setDragIndex(null); setOverIndex(null); }}
            className={`flex items-center gap-2 px-2 py-1.5 rounded-lg border transition ${
              isCurrent
                ? 'border-red-500/80 bg-red-950/40'
                : 'border-slate-700/60 bg-slate-900/40'
            } ${editable && !isDead ? 'cursor-grab active:cursor-grabbing' : ''} ${
              overIndex === index ? 'ring-1 ring-cyan-500/60' : ''
            }`}
          >
            {/* 序号 / 拖拽柄 / 死亡锁定 */}
            <span className={`w-5 text-center text-[11px] font-black flex-shrink-0 ${
              isDead ? 'text-slate-600' : isCurrent ? 'text-red-300' : 'text-slate-500'
            }`}>
              {isDead ? '🔒' : index + 1}
            </span>

            <div className={`w-7 h-7 rounded-md overflow-hidden flex-shrink-0 ${
              isDead ? 'grayscale opacity-60' : ''
            }`}>
              <img src={c.avatar || DEFAULT_AVATAR} alt="" className="w-full h-full object-cover" />
            </div>

            <span className={`text-xs font-bold truncate flex-1 min-w-0 ${
              isDead ? 'text-slate-500 line-through' : 'text-slate-200'
            }`}>
              {c.name}
            </span>

            <span className={`text-[10px] font-mono flex-shrink-0 ${
              isDead ? 'text-slate-600' : c.hp <= 0 ? 'text-amber-400' : 'text-slate-400'
            }`}>
              HP {c.hp}/{c.hpMax}
            </span>

            {statusEditable ? (
              <select
                value={c.status}
                onChange={e => setStatus(index, e.target.value as CombatantStatus)}
                className={`text-[10px] font-bold rounded px-1 py-0.5 border border-slate-700 outline-none ${
                  COMBAT_STATUS_META[c.status].cls
                }`}
              >
                {(Object.keys(COMBAT_STATUS_META) as CombatantStatus[]).map(s => (
                  <option key={s} value={s}>{COMBAT_STATUS_META[s].label}</option>
                ))}
              </select>
            ) : (
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded flex-shrink-0 ${
                COMBAT_STATUS_META[c.status].cls
              }`}>
                {COMBAT_STATUS_META[c.status].label}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
