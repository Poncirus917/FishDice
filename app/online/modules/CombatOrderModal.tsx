"use client";

import { useState } from 'react';
import type { CombatSession, Combatant } from './roomTypes';
import CombatOrderList, { normalizeCombatOrder } from './CombatOrderList';

interface CombatOrderModalProps {
  session: CombatSession;
  onConfirm: (combatants: Combatant[]) => Promise<void> | void;
  onClose: () => void;
}

// 每轮结束后的行动顺序确认（仅 KP）
// 默认重新按敏捷从高到低排序（不沿用上一轮顺序），死亡角色固定在末尾且不可拖动
export default function CombatOrderModal({ session, onConfirm, onClose }: CombatOrderModalProps) {
  const [order, setOrder] = useState<Combatant[]>(() => (
    normalizeCombatOrder([...(session.turn_order ?? [])].sort((a, b) => b.dex - a.dex))
  ));
  const [busy, setBusy] = useState(false);

  const handleConfirm = async () => {
    if (busy || order.length === 0) return;
    setBusy(true);
    try {
      await onConfirm(order);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className="absolute inset-0 bg-black/75" onClick={onClose} />
      <div
        className="relative w-[30rem] max-w-[92vw] max-h-[86vh] bg-slate-800 border border-red-900/70 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 py-3.5 border-b border-slate-700 flex-shrink-0">
          <span className="text-lg">🔁</span>
          <div className="min-w-0">
            <div className="font-bold text-sm text-red-200">第 {session.round} 轮结束 · 确认下一轮行动顺序</div>
            <div className="text-[10px] text-slate-500">默认按敏捷重新排序；可拖动调整，死亡角色固定在底部</div>
          </div>
          <button
            onClick={onClose}
            className="ml-auto w-7 h-7 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition text-sm leading-none"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4">
          <CombatOrderList
            combatants={order}
            onChange={setOrder}
            editable
            statusEditable
            currentCid={null}
          />
        </div>

        <div className="px-5 py-3 border-t border-slate-700 flex items-center gap-2 flex-shrink-0">
          <span className="text-[10px] text-slate-500">下轮开始后，当前行动者按此顺序依次出手。</span>
          <button
            onClick={handleConfirm}
            disabled={busy || order.length === 0}
            className="ml-auto px-5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold transition disabled:opacity-40"
          >
            {busy ? '确认中…' : `确认第 ${session.round + 1} 轮顺序`}
          </button>
        </div>
      </div>
    </div>
  );
}
