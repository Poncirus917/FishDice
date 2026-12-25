"use client";

import { useState } from 'react';
import type { Combatant } from './roomTypes';
import type { PrivateGroupWithMembers } from './roomTypes';
import CombatOrderList, { normalizeCombatOrder } from './CombatOrderList';

const KIND_LABEL: Record<Combatant['kind'], string> = {
  pc: 'PC',
  npc: 'NPC',
  mob: '怪物',
  kpc: 'KPC',
};

interface CombatSetupModalProps {
  candidates: Combatant[];
  groups: PrivateGroupWithMembers[];
  defaultScope: 'public' | string;
  onClose: () => void;
  onStart: (scopeGroupId: string | null, combatants: Combatant[]) => Promise<void> | void;
}

export default function CombatSetupModal({
  candidates,
  groups,
  defaultScope,
  onClose,
  onStart,
}: CombatSetupModalProps) {
  const sorted = [...candidates].sort((a, b) => b.dex - a.dex);
  const [selected, setSelected] = useState<Combatant[]>(sorted);
  const [scope, setScope] = useState<'public' | string>(defaultScope);
  const [busy, setBusy] = useState(false);

  // 密聊战斗只允许该群成员的角色参战（KP 的 NPC / 怪物 / KPC 不受此限），
  // 否则群外玩家的角色会出现在行动顺序里却无人能操作
  const inScope = (c: Combatant, s: 'public' | string): boolean => {
    if (c.kind !== 'pc') return true;
    if (s === 'public') return true;
    const group = groups.find(g => g.id === s);
    return !!group?.members.some(m => m.user_id === c.owner_user_id);
  };
  const scopedCandidates = sorted.filter(c => inScope(c, scope));
  const selectedInScope = selected.filter(c => inScope(c, scope));

  const handleScopeChange = (next: 'public' | string) => {
    setScope(next);
    // 切换频道后默认把该频道内可参战的角色全部选中（仍按敏捷排序）
    setSelected(sorted.filter(c => inScope(c, next)));
  };

  const isSelected = (cid: string) => selected.some(c => c.cid === cid);

  const toggle = (candidate: Combatant) => {
    setSelected(prev => {
      if (prev.some(c => c.cid === candidate.cid)) {
        return prev.filter(c => c.cid !== candidate.cid);
      }
      // 新加入的参战者按敏捷重新插回默认顺序
      return normalizeCombatOrder([...prev, candidate].sort((a, b) => b.dex - a.dex));
    });
  };

  const handleStart = async () => {
    const effective = selected.filter(c => inScope(c, scope));
    if (effective.length === 0 || busy) return;
    setBusy(true);
    try {
      await onStart(scope === 'public' ? null : scope, normalizeCombatOrder(effective));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/70" />
      <div
        className="relative w-[46rem] max-w-[94vw] max-h-[88vh] bg-slate-800 border border-red-900/70 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 py-3.5 border-b border-slate-700 flex-shrink-0">
          <span className="text-lg">⚔</span>
          <span className="font-bold text-sm text-red-200">开启战斗轮</span>
          <span className="text-[10px] text-slate-500">勾选参战角色 → 确认行动顺序（默认按敏捷从高到低）</span>
          <button
            onClick={onClose}
            className="ml-auto w-7 h-7 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700 transition text-sm leading-none"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 min-h-0 flex gap-4 p-4">
          {/* 左列：参战角色复选框 */}
          <div className="w-1/2 min-w-0 flex flex-col gap-2">
            <div>
              <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest">战斗频道</label>
              <select
                value={scope}
                onChange={e => handleScopeChange(e.target.value)}
                className="mt-1.5 w-full bg-slate-900/70 border border-slate-700 rounded-xl px-3 py-2 text-xs outline-none focus:border-red-500"
              >
                <option value="public">公屏（全房可见）</option>
                {groups.map(g => (
                  <option key={g.id} value={g.id}>密聊 · {g.name}（仅该群可见）</option>
                ))}
              </select>
              {scope !== 'public' && (
                <p className="mt-1 text-[10px] text-rose-400/80">
                  密聊战斗仅可选择该群成员的角色；KP 的 NPC / 怪物不受限制。
                </p>
              )}
            </div>

            <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest mt-1">
              参战角色（已选 {selectedInScope.length}/{scopedCandidates.length}）
            </p>
            <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1 pr-1">
              {scopedCandidates.length === 0 && (
                <p className="text-xs text-slate-500 italic py-3">房间内暂无可参战角色。</p>
              )}
              {scopedCandidates.map(c => (
                <label
                  key={c.cid}
                  className={`flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer transition ${
                    isSelected(c.cid)
                      ? 'bg-red-950/30 border border-red-900/50'
                      : 'bg-slate-900/40 border border-slate-700/50 hover:bg-slate-800/60'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={isSelected(c.cid)}
                    onChange={() => toggle(c)}
                    className="accent-red-500 flex-shrink-0"
                  />
                  <span className="text-[10px] font-black text-slate-500 flex-shrink-0 w-8">{KIND_LABEL[c.kind]}</span>
                  <span className="text-xs font-bold text-slate-200 truncate flex-1 min-w-0">{c.name}</span>
                  <span className="text-[10px] font-mono text-slate-400 flex-shrink-0">DEX {c.dex}</span>
                  <span className="text-[10px] font-mono text-slate-500 flex-shrink-0">HP {c.hp}/{c.hpMax}</span>
                </label>
              ))}
            </div>
          </div>

          {/* 右列：行动顺序（可拖动） */}
          <div className="w-1/2 min-w-0 flex flex-col gap-2">
            <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
              行动顺序（拖动调整；可手动指定先手）
            </p>
            <div className="flex-1 min-h-0 overflow-y-auto pr-1">
              {selectedInScope.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-3">请在左侧勾选参战角色。</p>
              ) : (
                <CombatOrderList combatants={selectedInScope} onChange={setSelected} editable />
              )}
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-slate-700 flex items-center gap-2 flex-shrink-0">
          <p className="text-[10px] text-slate-500">
            战斗开始后，仅当前行动者可发动攻击；其他玩家需经 KP 批准才能进行非战斗掷骰。
          </p>
          <button
            onClick={handleStart}
            disabled={selectedInScope.length === 0 || busy}
            className="ml-auto px-5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold transition disabled:opacity-40"
          >
            {busy ? '开启中…' : '⚔ 开始战斗轮'}
          </button>
        </div>
      </div>
    </div>
  );
}
