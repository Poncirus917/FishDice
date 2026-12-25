"use client";

import { useState } from 'react';
import toast from 'react-hot-toast';
import type { CharacterState, Weapon, DBType } from '../../(single)/page';

const DICE_SIDES = [3, 4, 6, 8, 10, 12, 20, 100];
const DB_OPTIONS: Array<{ value: DBType; label: string }> = [
  { value: 'none', label: '无 DB' },
  { value: 'half', label: '0.5DB' },
  { value: 'full', label: '1DB' },
];
// 附加状态效果（与角色卡武器栏一致）
const STATUS_OPTIONS: Array<{ value: NonNullable<Weapon['statusEffect']>; label: string }> = [
  { value: 'none', label: '无' },
  { value: 'burn', label: '持续伤害' },
  { value: 'stun', label: '眩晕' },
  { value: 'burn_stun', label: '持续伤害+眩晕' },
];
const hasDot = (se?: string | null) => se === 'burn' || se === 'burn_stun';
const hasStun = (se?: string | null) => se === 'stun' || se === 'burn_stun';

type DicePart = { count: number; sides: number; bonus?: number };

// 使用技能：输入 + 模糊匹配上拉框（只能选中技能列表中的技能）
function SkillAutocomplete({
  value,
  options,
  onChange,
}: {
  value: string;
  options: Array<{ name: string; value: number }>;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const hasInput = value.trim() !== '';
  const keyword = value.trim().toLowerCase();
  const filtered = options.filter(o => o.name.toLowerCase().includes(keyword));
  const invalid = hasInput && !options.some(o => o.name === value.trim());

  return (
    <div className="relative">
      <input
        type="text"
        value={value}
        placeholder="输入技能名模糊搜索，如：格斗 / 射击"
        onChange={e => { onChange(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className={`w-full bg-slate-800 border rounded-lg px-3 py-2 text-sm text-slate-100 outline-none placeholder-slate-600 ${
          invalid ? 'border-red-600' : 'border-slate-700 focus:border-cyan-500'
        }`}
      />
      {open && hasInput && filtered.length > 0 && (
        <div className="absolute z-20 left-0 right-0 mt-1 max-h-44 overflow-y-auto bg-slate-800 border border-slate-700 rounded-lg shadow-xl">
          {filtered.map(o => (
            <div
              key={o.name}
              onMouseDown={e => { e.preventDefault(); onChange(o.name); setOpen(false); }}
              className="px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700 cursor-pointer"
            >
              {o.name}（{o.value}）
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// KP 临时发放武器：名称 / 类型 / 使用技能 / 伤害骰与 DB / 次数 / 对多 / 故障值
// 只写入房间运行时状态（extra_weapons），不回写角色卡设定
export default function GrantWeaponModal({
  targetName,
  character,
  busy,
  onClose,
  onSubmit,
}: {
  targetName: string;
  character: CharacterState;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (weapon: Weapon) => void | Promise<void>;
}) {
  const isMob = character.type === 'mob';
  // 可选「使用技能」：属性 + 技能（怪物直接用武器名作为攻击技能，不需要选）
  const skillOptions = Object.entries({ ...(character.attributes || {}), ...(character.skills || {}) })
    .map(([name, value]) => ({ name, value: Number(value) || 0 }));
  const skillNames = skillOptions.map(o => o.name);
  const defaultSkill = skillNames.includes('格斗')
    ? '格斗'
    : (skillNames.includes('斗殴') ? '斗殴' : (skillNames[0] || ''));

  const [name, setName] = useState('');
  const [type, setType] = useState<Weapon['type']>('melee');
  const [skill, setSkill] = useState(defaultSkill);
  const [damage, setDamage] = useState<DicePart[]>([
    { count: 1, sides: 6 },
  ]);
  const [dbType, setDbType] = useState<DBType>('full');
  const [attacks, setAttacks] = useState(1);
  const [multi, setMulti] = useState(false);
  const [malfunction, setMalfunction] = useState<number | ''>('');
  // 附加状态效果：持续伤害（伤害骰 + DB + 回合数）/ 眩晕（回合数）
  const [statusEffect, setStatusEffect] = useState<NonNullable<Weapon['statusEffect']>>('none');
  const [dotDamage, setDotDamage] = useState<DicePart[]>([{ count: 1, sides: 4 }]);
  const [dotDbType, setDotDbType] = useState<DBType>('none');
  const [dotRounds, setDotRounds] = useState(1);
  const [stunRounds, setStunRounds] = useState(1);
  // 该武器攻击能否被闪避（默认可以闪避）
  const [dodgeable, setDodgeable] = useState(true);

  const updatePart = (i: number, patch: Partial<DicePart>) => {
    setDamage(prev => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  };
  const updateDotPart = (i: number, patch: Partial<DicePart>) => {
    setDotDamage(prev => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  };
  const normalizeParts = (parts: DicePart[]) => parts.map(d => ({
    count: Math.max(1, Math.floor(d.count) || 1),
    sides: Math.max(1, Math.floor(d.sides) || 6),
    ...(typeof d.bonus === 'number' && d.bonus !== 0 ? { bonus: d.bonus } : {}),
  }));

  const handleSubmit = () => {
    const weaponName = name.trim();
    if (!weaponName) {
      toast('请填写武器名称');
      return;
    }
    if (damage.length === 0) {
      toast('请至少配置一段伤害骰');
      return;
    }
    if (!isMob && !skill.trim()) {
      toast('请选择使用技能');
      return;
    }
    // 非怪物武器的使用技能必须来自角色卡技能列表（输入 + 模糊匹配选择）
    if (!isMob && !skillNames.includes(skill.trim())) {
      toast('使用技能需从角色卡技能列表中选择');
      return;
    }
    if (malfunction !== '' && (Number(malfunction) < 1 || Number(malfunction) > 100)) {
      toast('故障值需为 1-100 的整数，或留空表示无故障值');
      return;
    }
    // 状态效果校验：含持续伤害须有伤害骰与回合数；含眩晕须有回合数
    if (hasDot(statusEffect) && !dotDamage.some(d => d.count >= 1 && d.sides >= 1)) {
      toast('请填写持续伤害的每回合伤害骰');
      return;
    }
    if (hasDot(statusEffect) && dotRounds < 1) {
      toast('持续伤害回合数至少为 1');
      return;
    }
    if (hasStun(statusEffect) && stunRounds < 1) {
      toast('眩晕回合数至少为 1');
      return;
    }

    const weapon: Weapon = {
      name: weaponName,
      // 怪物没有独立技能列表：攻击技能名与武器名一致
      skill: isMob ? weaponName : skill.trim(),
      type,
      damage: normalizeParts(damage),
      dbType,
      statusEffect,
      ...(hasDot(statusEffect) ? { dotDamage: normalizeParts(dotDamage), dotDbType, dotRounds } : {}),
      ...(hasStun(statusEffect) ? { stunRounds } : {}),
      attacks: Math.max(1, Math.floor(attacks) || 1),
      multi,
      malfunction: malfunction === '' ? null : Math.floor(Number(malfunction)),
      dodgeable,
    };
    onSubmit(weapon);
  };

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[65] p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-lg max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between p-4 border-b border-slate-800">
          <h2 className="text-lg font-bold text-white">
            发放临时武器
            <span className="ml-2 text-xs font-normal text-slate-400">给「{targetName}」</span>
          </h2>
          <button
            onClick={onClose}
            disabled={busy}
            className="text-slate-400 hover:text-white text-xl disabled:opacity-50"
          >
            ×
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <p className="text-xs text-slate-500">
            发放的武器只在本房间内生效（不回写角色卡），战斗轮中可直接选用。
          </p>

          {/* 名称 / 类型 */}
          <div className="flex items-end gap-3">
            <div className="flex-1">
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">武器名称</label>
              <input
                type="text"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="如：霰弹枪"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500 placeholder-slate-600"
              />
            </div>
            <div className="w-28">
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">类型</label>
              <select
                value={type}
                onChange={e => setType(e.target.value as Weapon['type'])}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
              >
                <option value="melee">近战</option>
                <option value="ranged">远程</option>
              </select>
            </div>
          </div>

          {/* 使用技能（怪物不需要）：输入 + 模糊匹配上拉框 */}
          {!isMob && (
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">使用技能</label>
              <SkillAutocomplete
                value={skill}
                options={skillOptions}
                onChange={setSkill}
              />
            </div>
          )}

          {/* 伤害骰 */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-bold text-slate-400">伤害（最多 3 段，可每段 +固定值）</label>
              {damage.length < 3 && (
                <button
                  onClick={() => setDamage(prev => [...prev, { count: 1, sides: 6 }])}
                  className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300"
                >
                  + 添加一段
                </button>
              )}
            </div>
            <div className="space-y-2">
              {damage.map((d, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  {i > 0 && <span className="text-slate-500">+</span>}
                  <input
                    type="number"
                    min={1}
                    value={d.count}
                    onChange={e => updatePart(i, { count: Math.max(1, parseInt(e.target.value) || 1) })}
                    className="w-14 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-sm text-center text-slate-100 outline-none focus:border-cyan-500"
                  />
                  <span className="text-slate-400">D</span>
                  <select
                    value={d.sides}
                    onChange={e => updatePart(i, { sides: parseInt(e.target.value) || 6 })}
                    className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-sm text-slate-100 outline-none focus:border-cyan-500"
                  >
                    {DICE_SIDES.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                  <input
                    type="number"
                    value={d.bonus ?? ''}
                    placeholder="+0"
                    onChange={e => updatePart(i, { bonus: e.target.value === '' ? undefined : (parseInt(e.target.value) || 0) })}
                    className="w-16 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-sm text-center text-amber-400 outline-none focus:border-cyan-500 placeholder-slate-600"
                  />
                  {damage.length > 1 && (
                    <button
                      onClick={() => setDamage(prev => prev.filter((_, idx) => idx !== i))}
                      className="text-slate-500 hover:text-red-400 px-1"
                      title="删除该段"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* DB / 次数 / 对多 / 故障值 */}
          <div className="flex items-end gap-3 flex-wrap">
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">伤害加值</label>
              <select
                value={dbType}
                onChange={e => setDbType(e.target.value as DBType)}
                className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
              >
                {DB_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">次数</label>
              <input
                type="number"
                min={1}
                value={attacks}
                onChange={e => setAttacks(Math.max(1, parseInt(e.target.value) || 1))}
                className="w-16 bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-center text-slate-100 outline-none focus:border-cyan-500"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">故障值</label>
              <input
                type="number"
                min={1}
                max={100}
                value={malfunction}
                onChange={e => setMalfunction(e.target.value === '' ? '' : Math.floor(Number(e.target.value)))}
                placeholder="无"
                className="w-20 bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-center text-slate-100 outline-none focus:border-cyan-500 placeholder-slate-600"
              />
            </div>
            <label className="flex items-center gap-2 pb-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={multi}
                onChange={e => setMulti(e.target.checked)}
                className="w-3.5 h-3.5 accent-cyan-500"
              />
              一次可打多人
            </label>
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1.5">可否被闪避</label>
              <select
                value={dodgeable ? '1' : '0'}
                onChange={e => setDodgeable(e.target.value === '1')}
                className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
                title="设为不可闪避时（如枪械），受击方只能反击或跳过"
              >
                <option value="1">可闪避</option>
                <option value="0">不可闪避</option>
              </select>
            </div>
          </div>

          {/* 附加状态效果：持续伤害 / 眩晕 */}
          <div className="rounded-lg border border-slate-700/70 p-2.5 space-y-2">
            <div className="flex items-end gap-3 flex-wrap">
              <div>
                <label className="block text-[11px] font-bold text-slate-400 mb-1.5">附加状态</label>
                <select
                  value={statusEffect}
                  onChange={e => setStatusEffect(e.target.value as NonNullable<Weapon['statusEffect']>)}
                  className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-slate-100 outline-none focus:border-cyan-500"
                >
                  {STATUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </div>
              {hasStun(statusEffect) && (
                <div>
                  <label className="block text-[11px] font-bold text-slate-400 mb-1.5">眩晕回合数</label>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    value={stunRounds}
                    onChange={e => setStunRounds(Math.min(99, Math.max(1, parseInt(e.target.value) || 1)))}
                    className="w-20 bg-slate-800 border border-slate-700 rounded-lg px-2 py-2 text-sm text-center text-slate-100 outline-none focus:border-cyan-500"
                  />
                </div>
              )}
            </div>

            {/* 持续伤害：每回合伤害骰（最多 3 段）+ DB + 回合数 */}
            {hasDot(statusEffect) && (
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {dotDamage.map((d, i) => (
                    <div key={i} className="flex items-center gap-1">
                      {i > 0 && <span className="text-slate-500">+</span>}
                      <input
                        type="number"
                        min={1}
                        value={d.count}
                        onChange={e => updateDotPart(i, { count: Math.max(1, parseInt(e.target.value) || 1) })}
                        className="w-12 bg-slate-800 border border-slate-700 rounded-lg px-1.5 py-1.5 text-sm text-center text-slate-100 outline-none focus:border-cyan-500"
                      />
                      <span className="text-slate-400">D</span>
                      <select
                        value={d.sides}
                        onChange={e => updateDotPart(i, { sides: parseInt(e.target.value) || 4 })}
                        className="bg-slate-800 border border-slate-700 rounded-lg px-1.5 py-1.5 text-sm text-slate-100 outline-none focus:border-cyan-500"
                      >
                        {DICE_SIDES.map(s => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <input
                        type="number"
                        value={d.bonus ?? ''}
                        placeholder="+0"
                        onChange={e => updateDotPart(i, { bonus: e.target.value === '' ? undefined : (parseInt(e.target.value) || 0) })}
                        className="w-14 bg-slate-800 border border-slate-700 rounded-lg px-1.5 py-1.5 text-sm text-center text-amber-400 outline-none focus:border-cyan-500 placeholder-slate-600"
                      />
                      {dotDamage.length > 1 && (
                        <button
                          onClick={() => setDotDamage(prev => prev.filter((_, idx) => idx !== i))}
                          className="text-slate-500 hover:text-red-400 px-1"
                          title="删除该段"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  ))}
                  {dotDamage.length < 3 && (
                    <button
                      onClick={() => setDotDamage(prev => [...prev, { count: 1, sides: 4 }])}
                      className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300"
                    >
                      + 添加一段
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={dotDbType}
                    onChange={e => setDotDbType(e.target.value as DBType)}
                    className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100 outline-none focus:border-cyan-500"
                    title="持续伤害的 DB 类型"
                  >
                    {DB_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <span className="text-xs text-slate-400">回合数</span>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    value={dotRounds}
                    onChange={e => {
                      const n = Math.min(99, Math.max(1, parseInt(e.target.value) || 1));
                      setDotRounds(n);
                    }}
                    className="w-16 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-sm text-center text-slate-100 outline-none focus:border-cyan-500"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="p-4 border-t border-slate-800 flex justify-end gap-2">
          <button
            onClick={onClose}
            disabled={busy}
            className="px-5 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg text-sm transition disabled:opacity-50"
          >
            取消
          </button>
          <button
            onClick={handleSubmit}
            disabled={busy}
            className="px-5 py-2 bg-cyan-600 hover:bg-cyan-500 rounded-lg text-sm font-bold text-white transition disabled:opacity-50"
          >
            {busy ? '发放中…' : '发放武器'}
          </button>
        </div>
      </div>
    </div>
  );
}
