"use client";

import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { useRoom } from './RoomContext';
import { COMBAT_STATUS_META } from './CombatOrderList';
import { cocCheck, rollDiceGroups } from '../../utils/dice';
import { calcDBAndBuild } from '../../utils/attributes';
import { insertDiceLog, updateDiceLogPayload } from './roomService';
import type { CombatSession, Combatant, CombatPending, DiceLog } from './roomTypes';
import type { CharacterState, Weapon } from '../../(single)/page';

const LEVEL_RANK: Record<string, number> = {
  '大成功': 6,
  '极难成功': 5,
  '困难成功': 4,
  '成功': 3,
  '失败': 2,
  '大失败': 1,
};

const isSuccessLevel = (level: string | null | undefined) => (LEVEL_RANK[level ?? ''] ?? 0) >= 3;

const FALLBACK_WEAPON: Weapon = {
  name: '肉搏',
  skill: '格斗',
  type: 'melee',
  damage: [{ count: 1, sides: 3 }],
  dbType: 'full',
  attacks: 1,
  multi: false,
  malfunction: null,
  dodgeable: true, // 肉搏固定可被闪避
};

// 角色卡上的状态效果 → 展示文字（含持续伤害数值与回合数、眩晕回合数）
const dotDiceText = (dot?: { count: number; sides: number; bonus?: number }[]) =>
  (dot || [])
    .filter(d => d.count >= 1 && d.sides >= 1)
    .map(d => (d.bonus ? `${d.count}D${d.sides}+${d.bonus}` : `${d.count}D${d.sides}`))
    .join('+') || '—';

function statusTextOf(
  se?: string | null,
  dot?: { count: number; sides: number; bonus?: number }[],
  dotRounds?: number,
  stunRounds?: number,
): string {
  if (!se || se === 'none') return '';
  const parts: string[] = [];
  if (se === 'burn' || se === 'burn_stun') {
    parts.push(`🩸持续伤害 ${dotDiceText(dot)} × ${dotRounds ?? 0} 回合`);
  }
  if (se === 'stun' || se === 'burn_stun') parts.push(`💫眩晕 ${stunRounds ?? 0} 回合`);
  return parts.join('｜');
}

function skillValue(char: CharacterState | null, names: string[]): number {
  if (!char) return 0;
  for (const name of names) {
    const v = char.skills?.[name] ?? char.attributes?.[name];
    if (v) return Number(v);
  }
  return 0;
}

function dodgeValue(char: CharacterState | null): number {
  if (!char) return 0;
  const dodge = Number(char.skills?.['闪避'] ?? 0);
  if (dodge > 0) return dodge;
  return Math.floor(Number(char.attributes?.['敏捷'] ?? 0) / 2);
}

// 反击：怪物用「技能」，PC/NPC 用格斗/斗殴/近战
function counterValue(char: CharacterState | null): number {
  if (char?.type === 'mob') return Number(char.skills?.['技能'] ?? 0);
  return skillValue(char, ['格斗', '斗殴', '近战']);
}

function weaponTarget(char: CharacterState | null, weapon: Weapon): number {
  return skillValue(char, [weapon.skill, '格斗', '斗殴', '近战']);
}

// 武器伤害公式展示：骰子段 + DB 标注（full=+DB，half=+½DB）；无伤害骰时显示「—」
function weaponDamageText(w: Weapon): string {
  const parts = (w.damage || [])
    .filter(p => p.count >= 1 && p.sides >= 1)
    .map(p => (p.bonus ? `${p.count}D${p.sides}+${p.bonus}` : `${p.count}D${p.sides}`));
  const dmg = parts.join('+') || '—';
  const db = w.dbType === 'full' ? '+DB' : w.dbType === 'half' ? '+½DB' : '';
  const base = db ? `${dmg} ${db}` : dmg;
  const se = w.statusEffect ?? 'none';
  const extra: string[] = [];
  if (se === 'burn' || se === 'burn_stun') {
    extra.push(`🩸${dotDiceText(w.dotDamage)}×${w.dotRounds ?? 0}`);
  }
  if (se === 'stun' || se === 'burn_stun') extra.push(`💫${w.stunRounds ?? 0}回合`);
  return extra.length ? `${base} ${extra.join(' ')}` : base;
}

// 怪物没有「肉搏」：命中值取攻击技能自身绑定的技能数值；PC/NPC 用武器自身的使用技能
function attackSkillValue(char: CharacterState | null, weapon: Weapon | null, isMob: boolean): number {
  if (!weapon) return 0;
  if (isMob) {
    const byName = Number(char?.skills?.[weapon.skill] ?? char?.skills?.[weapon.name] ?? 0);
    return byName > 0 ? byName : Number(char?.skills?.['技能'] ?? 0);
  }
  return weaponTarget(char, weapon);
}

const KIND_LABEL: Record<string, string> = { pc: 'PC', npc: 'NPC', mob: '怪', kpc: 'KPC' };

interface CombatWorkbenchProps {
  session: CombatSession;
  allCharacters: Record<string, CharacterState>;
  myCharacterId: string | null;
  userId: string;
  displayName: string;
  isCreator: boolean;
  scopeGroupName: string | null;
  onEndCombat: () => Promise<void> | void;
  onOpenOrderConfirm: () => void;
}

export default function CombatWorkbench({
  session,
  allCharacters,
  myCharacterId,
  userId,
  displayName,
  isCreator,
  scopeGroupName,
  onEndCombat,
  onOpenOrderConfirm,
}: CombatWorkbenchProps) {
  const { currentRoom, updateCombat, applyCombatDamage, performCheck, diceLogs, healCombatant, resolveCombatCon, setCombatStatus, addCombatEffects } = useRoom();
  const [targetCid, setTargetCid] = useState('');
  const [weaponIndex, setWeaponIndex] = useState(0);
  const [attackBusy, setAttackBusy] = useState(false);
  const [requestLabel, setRequestLabel] = useState('');
  const [requestBusy, setRequestBusy] = useState(false);
  // 非战斗行动：技能检定（治疗 / 精神分析 / 侦查等）
  const [actionSkill, setActionSkill] = useState('');
  const [actionTargetCid, setActionTargetCid] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  // KP 结算：治疗量与手动状态
  const [settleCid, setSettleCid] = useState('');
  const [healAmount, setHealAmount] = useState('');
  const [settleStatus, setSettleStatus] = useState<'normal' | 'unconscious' | 'dying' | 'dead'>('normal');

  const order = Array.isArray(session.turn_order) ? session.turn_order : [];
  const current = order[session.current_index];
  const pending = session.pending;

  const charOf = (c: Combatant | undefined | null): CharacterState | null =>
    (c ? allCharacters[c.character_id] ?? null : null);

  const canControl = (c: Combatant | undefined | null): boolean => {
    if (!c) return false;
    if (isCreator) return c.kind !== 'pc' || c.owner_user_id === userId;
    return c.owner_user_id === userId;
  };

  const currentChar = charOf(current);
  // 怪物（type='mob'）没有默认「肉搏」：只用角色卡上登记的技能（存于 weapons 字段）
  const isMobActor = currentChar?.type === 'mob' || current?.kind === 'mob';
  const weapons: Weapon[] = isMobActor
    ? (currentChar?.weapons ?? [])
    : (currentChar?.weapons?.length ? currentChar.weapons : [FALLBACK_WEAPON]);
  const pickedWeapon: Weapon | null = weapons[Math.min(weaponIndex, weapons.length - 1)] ?? null;
  const attackTargetValue = attackSkillValue(currentChar, pickedWeapon, isMobActor);
  // 怪物没有「技能」时无法命中，只能跳过本轮行动
  const mobNoSkill = isMobActor && attackTargetValue <= 0;

  const otherCombatants = order.filter(c => c.cid !== current?.cid && c.status !== 'dead');
  const selectedTarget = otherCombatants.find(c => c.cid === targetCid) ?? otherCombatants[0] ?? null;

  const writeLog = async (input: {
    msg_type: DiceLog['msg_type'];
    label: string;
    roll?: number | null;
    target?: number | null;
    level?: string | null;
    payload?: Record<string, any>;
    asCid?: string;
  }) => {
    const actor = order.find(c => c.cid === input.asCid) ?? current;
    await insertDiceLog({
      room_id: session.room_id,
      user_id: userId,
      character_id: actor?.character_id ?? myCharacterId,
      char_name: actor?.name ?? displayName,
      msg_type: input.msg_type,
      label: input.label,
      roll: input.roll ?? null,
      target: input.target ?? null,
      level: input.level ?? null,
      payload: {
        combat_session_id: session.id,
        group_id: session.scope_group_id,
        group_name: scopeGroupName,
        ...(input.payload ?? {}),
      },
    });
  };

  // 是否处于眩晕（有 stun 效果且剩余回合 > 0）
  const isStunned = (c: Combatant | undefined): boolean =>
    !!c?.effects?.some(e => e.type === 'stun' && e.rounds > 0);

  // 结算结束后推进到下一名可行动角色（跳过死亡 / 眩晕）；全部行动完毕则进入下一轮顺序确认
  const advanceAfterTurn = async (nextOrder?: Combatant[]) => {
    const latestOrder = nextOrder ?? order;
    let nextIndex = session.current_index + 1;
    const stunnedNames: string[] = [];
    while (nextIndex < latestOrder.length) {
      const c = latestOrder[nextIndex];
      if (c.status === 'dead') { nextIndex++; continue; }
      if (isStunned(c)) { stunnedNames.push(c.name); nextIndex++; continue; }
      break;
    }
    if (stunnedNames.length > 0) {
      await writeLog({
        msg_type: 'status',
        label: `💫 ${stunnedNames.join('、')} 处于眩晕，跳过了行动`,
        payload: { combat_event: 'notice' },
      });
    }
    if (nextIndex >= latestOrder.length) {
      await updateCombat(session.id, {
        phase: 'order_confirm',
        current_index: 0,
        pending: null,
        ...(nextOrder ? { turn_order: nextOrder } : {}),
      });
    } else {
      await updateCombat(session.id, {
        phase: 'acting',
        current_index: nextIndex,
        pending: null,
        ...(nextOrder ? { turn_order: nextOrder } : {}),
      });
    }
  };

  const handleAttack = async () => {
    if (!current || !currentChar || !selectedTarget || attackBusy) return;
    if (!pickedWeapon) {
      toast.error(isMobActor
        ? '该怪物没有可用的技能，只能跳过本轮行动'
        : '当前角色没有可用武器');
      return;
    }
    if (mobNoSkill) {
      toast.error('该怪物没有「技能」，只能跳过本轮行动');
      return;
    }
    setAttackBusy(true);
    try {
      const result = cocCheck(
        attackTargetValue,
        currentRoom?.crit_threshold ?? 3,
        currentRoom?.fumble_threshold ?? 98,
      );
      const statusEffect = pickedWeapon.statusEffect ?? 'none';
      const statusExtra = {
        weapon_dot_damage: pickedWeapon.dotDamage,
        weapon_dot_db: pickedWeapon.dotDbType ?? 'none',
        weapon_dot_rounds: pickedWeapon.dotRounds,
        weapon_stun_rounds: pickedWeapon.stunRounds,
      };
      const attackHit = isSuccessLevel(result.level);
      const dodgeable = pickedWeapon.dodgeable !== false;
      await writeLog({
        msg_type: 'check',
        label: `⚔ ${current.name} 攻击 ${selectedTarget.name}（${pickedWeapon.name}）`,
        roll: result.roll,
        target: attackTargetValue,
        level: result.level,
        payload: {
          combat_event: 'attack',
          attacker_cid: current.cid,
          target_cid: selectedTarget.cid,
          weapon_name: pickedWeapon.name,
          weapon_damage: pickedWeapon.damage,
          weapon_db: pickedWeapon.dbType ?? (pickedWeapon.type === 'melee' ? 'full' : 'none'),
          weapon_status: statusEffect,
          weapon_dodgeable: dodgeable,
          attack_hit: attackHit,
          ...statusExtra,
          attack_level: result.level,
          attack_roll: result.roll,
        },
      });

      // 无论是否命中都进入反应阶段：未命中时受击方不可闪避，但仍可选择反击
      const nextPending: CombatPending = {
        attacker_cid: current.cid,
        attacker_name: current.name,
        target_cid: selectedTarget.cid,
        target_name: selectedTarget.name,
        attack_label: pickedWeapon.name,
        attack_roll: result.roll,
        attack_level: result.level,
        attack_hit: attackHit,
        weapon_dodgeable: dodgeable,
        weapon_name: pickedWeapon.name,
        weapon_damage: pickedWeapon.damage,
        weapon_db: pickedWeapon.dbType ?? (pickedWeapon.type === 'melee' ? 'full' : 'none'),
        weapon_status: statusEffect,
        ...statusExtra,
      };
      if (!attackHit) {
        await writeLog({
          msg_type: 'status',
          label: `❌ ${current.name} 的攻击未命中 ${selectedTarget.name}（对方不可闪避，可选择反击）`,
          payload: { combat_event: 'notice' },
        });
      }
      await updateCombat(session.id, { phase: 'reaction', pending: nextPending });
    } catch (err: any) {
      toast.error(err.message || '攻击失败');
    } finally {
      setAttackBusy(false);
    }
  };

  // 反击用的武器数据：怪物取其角色卡上的技能（weapons[0]），PC/NPC 用默认肉搏
  const buildCounterWeaponPatch = (targetName: string, targetChar: CharacterState | null) => {
    const counterWeapon = targetChar?.weapons?.[0] ?? null;
    const useMobSkill = targetChar?.type === 'mob';
    return {
      weapon_name: useMobSkill
        ? `${targetName} 的反击（${counterWeapon?.name ?? '技能'}）`
        : `${targetName} 的反击`,
      weapon_damage: useMobSkill ? (counterWeapon?.damage ?? []) : FALLBACK_WEAPON.damage,
      weapon_db: useMobSkill ? (counterWeapon?.dbType ?? 'full') : 'full',
      weapon_status: useMobSkill ? (counterWeapon?.statusEffect ?? 'none') : 'none',
      weapon_dot_damage: useMobSkill ? counterWeapon?.dotDamage : undefined,
      weapon_dot_db: counterWeapon?.dotDbType ?? 'none',
      weapon_dot_rounds: useMobSkill ? counterWeapon?.dotRounds : undefined,
      weapon_stun_rounds: useMobSkill ? counterWeapon?.stunRounds : undefined,
    };
  };

  // 受击方跳过反应：攻击命中时才进入伤害结算，未命中 / 大失败则本轮直接结束
  const handleSkipReaction = async () => {
    if (!pending) return;
    try {
      await writeLog({
        msg_type: 'status',
        label: `⏭ ${pending.target_name} 放弃反应`,
        payload: { combat_event: 'notice' },
      });
      if (pending.attack_hit === false) {
        await advanceAfterTurn();
        return;
      }
      await updateCombat(session.id, {
        phase: 'damage',
        pending: {
          ...pending,
          damage_winner_cid: pending.attacker_cid,
          damage_winner_name: pending.attacker_name,
          damage_loser_cid: pending.target_cid,
          damage_loser_name: pending.target_name,
        },
      });
    } catch (err: any) {
      toast.error(err.message || '操作失败');
    }
  };

  // 受击方反应：type = 闪避 / 反击；counterMode = 攻击大失败后的「反击必中 / 反击满伤害」
  const handleReaction = async (type: 'dodge' | 'counter', counterMode?: 'auto_hit' | 'max_damage') => {
    if (!pending) return;
    const target = order.find(c => c.cid === pending.target_cid);
    const targetChar = charOf(target);

    // 大失败后的强制反击：不掷命中骰，直接进入伤害结算
    if (type === 'counter' && counterMode) {
      try {
        const isMax = counterMode === 'max_damage';
        await writeLog({
          msg_type: 'status',
          label: `${isMax ? '💥 反击满伤害' : '↩️ 反击必中'}：${pending.target_name} → ${pending.attacker_name}（攻击大失败）`,
          // reaction 事件让房间背景区播放反击光束特效
          payload: {
            combat_event: 'reaction',
            reaction_type: 'counter',
            attacker_cid: pending.attacker_cid,
            target_cid: pending.target_cid,
          },
        });
        await updateCombat(session.id, {
          phase: 'damage',
          pending: {
            ...pending,
            reaction_type: 'counter',
            reaction_level: isMax ? '反击·满伤害' : '反击·必中',
            counter_mode: counterMode,
            damage_winner_cid: pending.target_cid,
            damage_winner_name: pending.target_name,
            damage_loser_cid: pending.attacker_cid,
            damage_loser_name: pending.attacker_name,
            ...buildCounterWeaponPatch(pending.target_name, targetChar),
          },
        });
      } catch (err: any) {
        toast.error(err.message || '反击失败');
      }
      return;
    }

    const value = type === 'dodge' ? dodgeValue(targetChar) : counterValue(targetChar);
    if (value <= 0) {
      toast.error(type === 'dodge'
        ? '该角色没有闪避技能'
        : targetChar?.type === 'mob' ? '该怪物没有「技能」，无法反击' : '该角色没有格斗/斗殴技能');
      return;
    }
    try {
      const result = cocCheck(
        value,
        currentRoom?.crit_threshold ?? 3,
        currentRoom?.fumble_threshold ?? 98,
      );
      await writeLog({
        msg_type: 'check',
        label: `${type === 'dodge' ? '🛡' : '↩️'} ${pending.target_name} ${type === 'dodge' ? '闪避' : '反击'} ${pending.attacker_name}`,
        roll: result.roll,
        target: value,
        level: result.level,
        payload: {
          combat_event: 'reaction',
          reaction_type: type,
          reaction_level: result.level,
          reaction_roll: result.roll,
          attacker_cid: pending.attacker_cid,
          target_cid: pending.target_cid,
        },
        asCid: target?.cid,
      });

      const attackRank = LEVEL_RANK[pending.attack_level] ?? 0;
      const attackHit = pending.attack_hit !== false; // 旧数据无该字段时视为命中
      const reactionRank = LEVEL_RANK[result.level] ?? 0;
      const reactionSuccess = isSuccessLevel(result.level);

      if (type === 'dodge') {
        if (reactionSuccess && reactionRank >= attackRank) {
          await writeLog({
            msg_type: 'status',
            label: `🛡 ${pending.target_name} 闪避成功，${pending.attacker_name} 的攻击落空`,
            payload: { combat_event: 'notice' },
          });
          await advanceAfterTurn();
          return;
        }
        // 闪避失败：攻击方造成伤害
        await updateCombat(session.id, {
          phase: 'damage',
          pending: {
            ...pending,
            reaction_type: type,
            reaction_level: result.level,
            damage_winner_cid: pending.attacker_cid,
            damage_winner_name: pending.attacker_name,
            damage_loser_cid: pending.target_cid,
            damage_loser_name: pending.target_name,
          } as CombatPending,
        });
        return;
      }

      // 反击成功：攻击命中时需反击等级高于攻击；攻击本就未命中时反击成功即可命中
      if (reactionSuccess && (!attackHit || reactionRank > attackRank)) {
        await updateCombat(session.id, {
          phase: 'damage',
          pending: {
            ...pending,
            reaction_type: type,
            reaction_level: result.level,
            damage_winner_cid: pending.target_cid,
            damage_winner_name: pending.target_name,
            damage_loser_cid: pending.attacker_cid,
            damage_loser_name: pending.attacker_name,
            ...buildCounterWeaponPatch(pending.target_name, targetChar),
          },
        });
        return;
      }

      // 攻击未命中且反击也没成功：无人受伤，本轮结束
      if (!attackHit) {
        await writeLog({
          msg_type: 'status',
          label: `↩️ ${pending.target_name} 的反击没能击中 ${pending.attacker_name}`,
          payload: { combat_event: 'notice' },
        });
        await advanceAfterTurn();
        return;
      }

      // 攻击命中且反击等级不及攻击：攻击方获得伤害机会
      await updateCombat(session.id, {
        phase: 'damage',
        pending: {
          ...pending,
          reaction_type: type,
          reaction_level: result.level,
          damage_winner_cid: pending.attacker_cid,
          damage_winner_name: pending.attacker_name,
          damage_loser_cid: pending.target_cid,
          damage_loser_name: pending.target_name,
        } as CombatPending,
      });
    } catch (err: any) {
      toast.error(err.message || '反应失败');
    }
  };

  // 伤害骰：武器伤害段 + DB（伤害加值）
  const handleDamage = async () => {
    if (!pending?.damage_winner_cid || !pending?.damage_loser_cid) return;
    const winner = order.find(c => c.cid === pending.damage_winner_cid);
    const loser = order.find(c => c.cid === pending.damage_loser_cid);
    if (!winner || !loser) return;
    const winnerChar = charOf(winner);

    try {
      const groups = (pending.weapon_damage || [])
        .filter(p => p.count >= 1 && p.sides >= 1)
        .map(p => ({ count: p.count, sides: p.sides }));

      let bonus = (pending.weapon_damage || []).reduce((s, p) => s + (p.bonus || 0), 0);
      const db = calcDBAndBuild(
        Number(winnerChar?.attributes?.['力量'] ?? 0),
        Number(winnerChar?.attributes?.['体型'] ?? 0),
      );
      // 无伤害骰且无 DB（仅造成状态的攻击）时不掷伤害骰
      const hasDb = !!db && pending.weapon_db !== 'none';
      const statusText = statusTextOf(
        pending.weapon_status,
        pending.weapon_dot_damage,
        pending.weapon_dot_rounds,
        pending.weapon_stun_rounds,
      );

      let total = 0;
      let detail = '';
      if (pending.counter_mode === 'max_damage') {
        // 反击满伤害：武器伤害骰与 DB 全部取最大值，不掷骰
        const validParts = (pending.weapon_damage || []).filter(p => p.count >= 1 && p.sides >= 1);
        const maxWeapon = validParts.reduce((s, p) => s + p.count * p.sides + (p.bonus || 0), 0);
        let maxDb = 0;
        if (db && pending.weapon_db !== 'none') {
          const diceMatch = db.db.match(/([+-]?)(\d+)d(\d+)/i);
          if (diceMatch) {
            let count = Number(diceMatch[2]) || 1;
            if (pending.weapon_db === 'half' && count > 1) count = Math.max(1, Math.floor(count / 2));
            maxDb = count * (Number(diceMatch[3]) || 6);
          } else {
            const num = Number(db.db) || 0;
            maxDb = pending.weapon_db === 'half' ? Math.floor(num / 2) : num;
          }
        }
        total = maxWeapon + maxDb;
        const formula = validParts
          .map(p => `${p.count}D${p.sides}${p.bonus ? (p.bonus > 0 ? `+${p.bonus}` : `${p.bonus}`) : ''}`)
          .join('+') || '—';
        const dbStr = maxDb !== 0 ? `${maxDb > 0 ? '+' : ''}${maxDb} DB` : '';
        detail = `满伤害 ${formula}${dbStr ? ` ${dbStr}` : ''} = ${total}`;
      } else if (groups.length > 0 || hasDb) {
        if (db && pending.weapon_db !== 'none') {
          const diceMatch = db.db.match(/([+-]?)(\d+)d(\d+)/i);
          if (diceMatch) {
            let count = Number(diceMatch[2]) || 1;
            if (pending.weapon_db === 'half' && count > 1) count = Math.max(1, Math.floor(count / 2));
            groups.push({ count, sides: Number(diceMatch[3]) || 6 });
          } else {
            const num = Number(db.db) || 0;
            bonus += pending.weapon_db === 'half' ? Math.floor(num / 2) : num;
          }
        }

        const result = rollDiceGroups(groups, bonus);
        const formula = groups.map(g => `${g.count}D${g.sides}`).join('+');
        const process = result.parts.flatMap(p => p.rolls).join('+');
        const bonusStr = bonus !== 0 ? `${bonus > 0 ? '+' : ''}${bonus}` : '';
        detail = `${formula}${bonusStr} = ${process}${bonusStr} = ${result.total}`;
        total = result.total;
      }

      // 伤害为 0 时不调用扣血 RPC（只结算状态效果）
      let updatedOrder = total > 0
        ? await applyCombatDamage(session.id, loser.cid, total)
        : order;

      // 附加持续伤害 / 眩晕效果（回合数取武器设定，缺省 1 回合）
      const effectsToAdd: { type: 'dot' | 'stun'; rounds: number; damage?: { count: number; sides: number; bonus?: number }[] }[] = [];
      if (pending.weapon_status === 'burn' || pending.weapon_status === 'burn_stun') {
        effectsToAdd.push({
          type: 'dot',
          rounds: pending.weapon_dot_rounds ?? 1,
          damage: pending.weapon_dot_damage,
        });
      }
      if (pending.weapon_status === 'stun' || pending.weapon_status === 'burn_stun') {
        effectsToAdd.push({ type: 'stun', rounds: pending.weapon_stun_rounds ?? 1 });
      }
      if (effectsToAdd.length > 0) {
        updatedOrder = await addCombatEffects(session.id, loser.cid, effectsToAdd);
      }

      await writeLog({
        msg_type: 'custom',
        label: total > 0
          ? `💥 ${winner.name} 对 ${loser.name} 造成伤害（${pending.weapon_name}）${statusText ? ` ${statusText}` : ''}`
          : `✨ ${winner.name} 对 ${loser.name} 造成状态效果（${pending.weapon_name}）${statusText ? ` ${statusText}` : ''}`,
        roll: total,
        target: null,
        level: total > 0 ? detail : `无伤害${statusText ? ` · 附加 ${statusText}` : ''}`,
        payload: {
          combat_event: 'damage',
          damage_winner_cid: winner.cid,
          damage_loser_cid: loser.cid,
          amount: total,
          weapon_status: pending.weapon_status ?? 'none',
        },
        asCid: winner.cid,
      });

      await advanceAfterTurn(total > 0 ? updatedOrder : undefined);
    } catch (err: any) {
      toast.error(err.message || '伤害结算失败');
    }
  };

  // KP：跳过当前行动者（用于角色暂离 / 剧情需要）
  const handleSkipTurn = async () => {
    if (!current) return;
    try {
      await writeLog({
        msg_type: 'status',
        label: `⏭ KP 跳过 ${current.name} 的行动`,
        payload: { combat_event: 'notice' },
      });
      await advanceAfterTurn();
    } catch (err: any) {
      toast.error(err.message || '跳过失败');
    }
  };

  // 体质检定（濒死维持 / 昏迷判定）：由该角色的控制方或 KP 掷
  const handleConCheck = async (c: Combatant) => {
    if (attackBusy) return;
    const char = charOf(c);
    const target = Number(char?.attributes?.['体质'] ?? 50);
    setAttackBusy(true);
    try {
      const result = cocCheck(
        target,
        currentRoom?.crit_threshold ?? 3,
        currentRoom?.fumble_threshold ?? 98,
      );
      const success = isSuccessLevel(result.level);
      await writeLog({
        msg_type: 'check',
        label: `🩺 ${c.name} 体质检定（${c.need_con === 'dying' ? '濒死维持' : '昏迷判定'}）`,
        roll: result.roll,
        target,
        level: result.level,
        payload: {
          combat_event: 'con_check',
          cid: c.cid,
          con_kind: c.need_con ?? null,
          con_success: success,
        },
      });
      const updated = await resolveCombatCon(session.id, c.cid, success);
      const after = updated.find(x => x.cid === c.cid);
      if (after) {
        await writeLog({
          msg_type: 'status',
          label: after.status === 'dead'
            ? `☠ ${c.name} 濒死维持失败，死亡`
            : after.status === 'normal'
              ? `✅ ${c.name} 撑住了（${c.need_con === 'dying' ? '濒死维持成功，等待治疗' : '恢复意识'}）`
              : `💤 ${c.name} 仍处于${after.status === 'dying' ? '濒死' : '昏迷'}`,
          payload: { combat_event: 'notice' },
        });
      }
    } catch (err: any) {
      toast.error(err.message || '体质检定失败');
    } finally {
      setAttackBusy(false);
    }
  };

  // KP 随时检定 / 自由掷骰（KPC / NPC / 怪物，不消耗任何角色轮次）
  const kpControlled = order.filter(c => c.kind !== 'pc');
  const [kpCid, setKpCid] = useState('');
  const [kpSkill, setKpSkill] = useState('');
  const [kpFree, setKpFree] = useState('1D6');
  const [kpBusy, setKpBusy] = useState(false);
  // 行动菜单：null=入口按钮；'action'=消耗本轮行动；'instant'=不消耗行动的掷骰申请
  const [menu, setMenu] = useState<null | 'action' | 'instant'>(null);

  // 换人或换轮次后收起菜单，避免停留在上一名角色的界面
  useEffect(() => {
    setMenu(null);
  }, [session.current_index, session.round, session.phase]);

  // 非战斗行动：当前行动者的目标 / 无目标技能检定（结果由 KP 结算）
  const handleAction = async () => {
    if (!current || !currentChar || !actionSkill || actionBusy) return;
    const target = Number(currentChar.skills?.[actionSkill] ?? 0);
    if (target <= 0) { toast.error('该技能没有数值'); return; }
    setActionBusy(true);
    try {
      const result = cocCheck(
        target,
        currentRoom?.crit_threshold ?? 3,
        currentRoom?.fumble_threshold ?? 98,
      );
      const targetName = order.find(c => c.cid === actionTargetCid)?.name;
      await writeLog({
        msg_type: 'check',
        label: `🎯 ${current.name} 使用「${actionSkill}」${targetName ? ` → ${targetName}` : ''}`,
        roll: result.roll,
        target,
        level: result.level,
        payload: {
          combat_event: 'action',
          action_skill: actionSkill,
          action_target_cid: actionTargetCid || null,
          action_target_name: targetName ?? null,
        },
      });
      setActionSkill('');
      setActionTargetCid('');
      // 使用技能会消耗本轮行动：掷骰后立即结束自己的轮次
      await advanceAfterTurn();
    } catch (err: any) {
      toast.error(err.message || '掷骰失败');
    } finally {
      setActionBusy(false);
    }
  };

  // KP 结算：治疗
  const handleHeal = async () => {
    const amount = parseInt(healAmount);
    if (!settleCid || !amount || amount <= 0) { toast.error('请选择角色并输入治疗量'); return; }
    try {
      const updated = await healCombatant(session.id, settleCid, amount);
      const c = updated.find(x => x.cid === settleCid);
      await writeLog({
        msg_type: 'status',
        label: `💚 ${c?.name ?? '角色'} 恢复 ${amount} HP（${c?.hp ?? 0}/${c?.hpMax ?? 0}）`,
        payload: { combat_event: 'notice' },
      });
      setHealAmount('');
    } catch (err: any) {
      toast.error(err.message || '治疗失败');
    }
  };

  // KP 结算：手动设定状态
  const handleSetStatus = async () => {
    if (!settleCid) { toast.error('请选择角色'); return; }
    try {
      await setCombatStatus(session.id, settleCid, settleStatus, false);
      const c = order.find(x => x.cid === settleCid);
      await writeLog({
        msg_type: 'status',
        label: `🛠 KP 将 ${c?.name ?? '角色'} 设为「${settleStatus === 'normal' ? '正常' : settleStatus === 'unconscious' ? '昏迷' : settleStatus === 'dying' ? '濒死' : '死亡'}」`,
        payload: { combat_event: 'notice' },
      });
    } catch (err: any) {
      toast.error(err.message || '设定状态失败');
    }
  };

  // KP 随时检定 / 自由掷骰：不消耗任何角色的轮次，仅记录日志
  const handleKpRoll = async (mode: 'skill' | 'free') => {
    if (!kpCid || kpBusy) return;
    const actor = order.find(c => c.cid === kpCid);
    const char = charOf(actor);
    if (!actor || !char) { toast.error('请选择角色'); return; }

    setKpBusy(true);
    try {
      if (mode === 'skill') {
        const target = Number(char.skills?.[kpSkill] ?? 0);
        if (!kpSkill || target <= 0) { toast.error('请选择有数值的技能'); return; }
        const result = cocCheck(
          target,
          currentRoom?.crit_threshold ?? 3,
          currentRoom?.fumble_threshold ?? 98,
        );
        await writeLog({
          msg_type: 'check',
          label: `🎲 ${actor.name} 使用「${kpSkill}」（KP 检定）`,
          roll: result.roll,
          target,
          level: result.level,
          payload: {
            combat_event: 'kp_roll',
            cid: actor.cid,
            skill: kpSkill,
          },
        });
      } else {
        // 自由掷骰：解析 NdM(+K) 形式，如 1D6+2、2D4
        const m = kpFree.trim().match(/^(\d{1,2})[dD](\d{1,3})(?:\s*([+-])\s*(\d{1,3}))?$/);
        if (!m) { toast.error('格式示例：1D6、2D4+2'); return; }
        const count = Math.max(1, Number(m[1]));
        const sides = Math.max(2, Number(m[2]));
        const bonus = m[4] ? (m[3] === '-' ? -Number(m[4]) : Number(m[4])) : 0;
        const result = rollDiceGroups([{ count, sides }], bonus);
        const process = result.parts.flatMap(p => p.rolls).join('+');
        const bonusStr = bonus !== 0 ? `${bonus > 0 ? '+' : ''}${bonus}` : '';
        await writeLog({
          msg_type: 'custom',
          label: `🎲 ${actor.name} 自由掷骰（KP）`,
          roll: result.total,
          target: null,
          level: `${count}D${sides}${bonusStr} = ${process}${bonusStr} = ${result.total}`,
          payload: {
            combat_event: 'kp_roll',
            cid: actor.cid,
          },
        });
      }
    } catch (err: any) {
      toast.error(err.message || '掷骰失败');
    } finally {
      setKpBusy(false);
    }
  };

  // ---------- 战斗中的非战斗掷骰申请 ----------
  const combatRequests = diceLogs.filter(l =>
    l.msg_type === 'request'
    && l.payload?.combat_request
    && l.payload?.combat_session_id === session.id
  );
  const myRequests = combatRequests.filter(l => l.user_id === userId && !l.payload?.answered);
  const pendingApprovals = combatRequests.filter(l => !l.payload?.approved && !l.payload?.rejected && l.user_id !== userId);

  const handleSendRequest = async () => {
    const label = requestLabel.trim();
    if (!label) {
      toast('请填写申请掷骰的项目');
      return;
    }
    setRequestBusy(true);
    try {
      const myChar = myCharacterId ? allCharacters[myCharacterId] : null;
      await insertDiceLog({
        room_id: session.room_id,
        user_id: userId,
        character_id: myCharacterId,
        char_name: myChar?.name ?? displayName,
        msg_type: 'request',
        label,
        level: '战斗轮掷骰申请',
        payload: {
          combat_request: true,
          combat_session_id: session.id,
          approved: false,
          rejected: false,
          group_id: session.scope_group_id,
          group_name: scopeGroupName,
        },
      });
      setRequestLabel('');
      toast.success('申请已发送，等待 KP 批准');
    } catch (err: any) {
      toast.error(err.message || '申请失败');
    } finally {
      setRequestBusy(false);
    }
  };

  const handleApprove = async (req: DiceLog, approved: boolean) => {
    try {
      await updateDiceLogPayload(req.id, {
        ...(req.payload ?? {}),
        approved,
        rejected: !approved,
      });
      await insertDiceLog({
        room_id: session.room_id,
        user_id: userId,
        char_name: '守秘人',
        msg_type: 'status',
        label: `${approved ? '✅ KP 批准' : '❌ KP 拒绝'}「${req.label}」的掷骰申请`,
        payload: {
          combat_session_id: session.id,
          group_id: session.scope_group_id,
          group_name: scopeGroupName,
          combat_event: 'notice',
        },
      });
    } catch (err: any) {
      toast.error(err.message || '审批失败');
    }
  };

  const handleApprovedRoll = async (req: DiceLog) => {
    if (session.phase !== 'acting') {
      toast.error('当前正在等待反应/伤害结算，不能进行其他掷骰');
      return;
    }
    const myChar = myCharacterId ? allCharacters[myCharacterId] : null;
    if (!myChar) {
      toast.error('请先选择你的角色卡');
      return;
    }
    const target = req.label === '理智'
      ? (myChar.san?.current ?? 0)
      : req.label === '幸运'
        ? (myChar.luck?.current ?? 0)
        : Number(myChar.skills?.[req.label] ?? myChar.attributes?.[req.label] ?? 0);
    if (target <= 0) {
      toast.error(`你的角色卡上没有「${req.label}」，无法掷骰`);
      return;
    }
    try {
      await performCheck({
        label: req.label,
        target,
        characterId: myCharacterId,
        charName: myChar.name,
        groupId: session.scope_group_id,
        groupName: scopeGroupName,
        payload: { combat_session_id: session.id, combat_request_id: req.id },
      });
      await updateDiceLogPayload(req.id, {
        ...(req.payload ?? {}),
        approved: true,
        answered: true,
      });
      toast.success(`已掷「${req.label}」`);
    } catch (err: any) {
      toast.error(err.message || '掷骰失败');
    }
  };

  // ---------- 渲染 ----------
  const phaseLabel =
    session.phase === 'order_confirm' ? '本轮结束 · 等待确认顺序'
      : session.phase === 'reaction' ? '等待受击方反应'
        : session.phase === 'damage' ? '等待伤害结算'
          : `${current?.name ?? '—'} 行动中`;

  return (
    <div className="flex flex-col gap-2 h-full min-h-0">
      {/* 顶栏：轮次 / 当前行动者 / KP 控制 */}
      <div className="flex items-center gap-2 flex-shrink-0">
        <span className="px-2.5 py-1 rounded-lg bg-red-950/80 border border-red-800 text-red-200 text-xs font-black">
          ⚔ 战斗轮 第 {session.round} 轮
        </span>
        <span className="text-xs font-bold text-red-200/90">{phaseLabel}</span>
        {session.scope_group_id && (
          <span className="text-xs font-bold text-rose-400">🤫 仅密聊·{scopeGroupName || '密聊'}可见</span>
        )}
        <div className="ml-auto flex items-center gap-1.5 flex-shrink-0">
          {isCreator && session.phase === 'order_confirm' && (
            <button
              onClick={onOpenOrderConfirm}
              className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition"
            >
              🔁 确认行动顺序
            </button>
          )}
          {isCreator && session.phase === 'acting' && (
            <button
              onClick={handleSkipTurn}
              className="px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 text-xs font-bold transition"
            >
              ⏭ 跳过当前
            </button>
          )}
          {isCreator && (
            <button
              onClick={onEndCombat}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 border border-red-900/60 hover:bg-red-900/40 text-red-300 text-xs font-bold transition"
            >
              ■ 结束战斗
            </button>
          )}
        </div>
      </div>

      {/* 行动顺序条 */}
      <div className="flex items-center gap-1.5 flex-wrap flex-shrink-0 max-h-[3.6rem] overflow-y-auto">
        {order.map((c, i) => (
          <div
            key={c.cid}
            className={`flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-bold ${
              i === session.current_index && session.phase !== 'order_confirm'
                ? 'border-red-500 bg-red-950/50 text-red-100'
                : c.status === 'dead'
                  ? 'border-slate-800 bg-slate-900/40 text-slate-600'
                  : 'border-slate-700 bg-slate-900/40 text-slate-300'
            }`}
          >
            <span className="font-mono text-slate-500">{i + 1}</span>
            <span className={`truncate max-w-[7rem] ${c.status === 'dead' ? 'line-through' : ''}`}>{c.name}</span>
            <span className="font-mono text-slate-400">HP {c.hp}/{c.hpMax}</span>
            <span className={`px-1 rounded ${COMBAT_STATUS_META[c.status].cls}`}>
              {COMBAT_STATUS_META[c.status].label}
            </span>
            {c.major_wound && c.status !== 'dead' && (
              <span className="px-1 rounded bg-orange-900/70 text-orange-200">重伤</span>
            )}
            {(c.effects || []).map((e, ei) => (
              <span
                key={`${e.type}-${ei}`}
                className={`px-1 rounded ${e.type === 'dot' ? 'bg-rose-900/70 text-rose-200' : 'bg-cyan-900/70 text-cyan-200'}`}
                title={e.type === 'dot' ? '持续伤害' : '眩晕'}
              >
                {e.type === 'dot' ? '🩸' : '💫'}{e.rounds}
              </span>
            ))}
            {c.need_con && (
              <span className="px-1 rounded bg-amber-800/80 text-amber-100 animate-pulse">需体质</span>
            )}
          </div>
        ))}
      </div>

      <div className="flex-1 min-h-0 flex gap-3 overflow-hidden">
        {/* 左：行动 / 反应 / 伤害 操作 */}
        <div className="flex-1 min-w-0 overflow-y-auto pr-1 flex flex-col gap-2">
          {session.phase === 'order_confirm' && (
            <div className="rounded-xl border border-amber-900/60 bg-amber-950/20 p-3 text-xs text-amber-200">
              本轮所有角色已行动一次。{isCreator ? '请点击「确认行动顺序」，按敏捷重新排序后开始下一轮。' : '等待 KP 确认下一轮行动顺序。'}
            </div>
          )}

          {/* 待进行的体质检定（HP 归零后：濒死维持 / 昏迷判定） */}
          {order.filter(c => c.need_con).map(c => (
            <div
              key={`con-${c.cid}`}
              className="rounded-xl border border-amber-800/60 bg-amber-950/25 p-2 flex items-center gap-2 text-xs text-amber-200"
            >
              <span>
                ⚠ <b>{c.name}</b> HP 归零，需进行体质检定（{c.need_con === 'dying' ? '濒死维持' : '昏迷判定'}）
              </span>
              {canControl(c) ? (
                <button
                  onClick={() => handleConCheck(c)}
                  disabled={attackBusy}
                  className="ml-auto px-2.5 py-1 rounded-lg bg-amber-700 hover:bg-amber-600 text-white font-bold disabled:opacity-40"
                >
                  🎲 掷体质
                </button>
              ) : (
                <span className="ml-auto text-amber-400/70">等待 {c.name} 掷骰…</span>
              )}
            </div>
          ))}

          {session.phase === 'acting' && (
            <>
              {!current ? (
                <p className="text-xs text-slate-500 italic">战斗已结束。</p>
              ) : (
                <>
                  {/* 两类行动入口（仅在未进入菜单时显示） */}
                  {menu === null && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      onClick={() => setMenu('action')}
                      disabled={!canControl(current)}
                      className={`rounded-xl border p-3 text-left transition disabled:opacity-40 disabled:cursor-not-allowed ${
                        menu === 'action'
                          ? 'border-red-500 bg-red-950/60'
                          : 'border-red-900/60 bg-red-950/25 hover:bg-red-950/45'
                      }`}
                    >
                      <div className="text-sm font-black text-red-100">⚔ 消耗行动</div>
                      <div className="text-xs text-slate-400 mt-0.5">
                        {canControl(current)
                          ? '攻击 / 使用技能（治疗、精神分析等），用后本轮结束'
                          : `当前是 ${current.name} 的轮次，仅其控制者可用`}
                      </div>
                    </button>
                    <button
                      onClick={() => setMenu('instant')}
                      className={`rounded-xl border p-3 text-left transition ${
                        menu === 'instant'
                          ? 'border-cyan-600 bg-cyan-950/40'
                          : 'border-slate-700 bg-slate-900/40 hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="text-sm font-black text-slate-100">✋ 不消耗行动</div>
                      <div className="text-xs text-slate-400 mt-0.5">
                        {isCreator ? '随时检定 / 自由掷骰 / 审批申请' : '申请掷骰（侦查等），不消耗本轮'}
                      </div>
                    </button>
                  </div>
                  )}

                  {menu === 'action' && canControl(current) && (
                    <div className="rounded-xl border border-red-900/50 bg-red-950/20 p-3 flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setMenu(null)}
                      className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-bold transition"
                    >
                      ← 返回
                    </button>
                    <span className="text-xs font-bold text-red-100">你的行动：{current.name}</span>
                    <span className="text-xs text-slate-400">点选攻击目标与武器</span>
                    <button
                      onClick={handleAttack}
                      disabled={attackBusy || !selectedTarget || attackTargetValue <= 0 || !pickedWeapon}
                      className="ml-auto px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition disabled:opacity-40"
                    >
                      {attackBusy ? '攻击中…' : '⚔ 攻击'}
                    </button>
                  </div>

                  {/* 怪物：没有「技能」时只能跳过本轮行动 */}
                  {mobNoSkill && (
                    <p className="text-xs font-bold text-amber-300">
                      ⚠ 该怪物的角色卡上没有「技能」，本轮只能跳过行动。
                    </p>
                  )}

                  <div className="flex items-start gap-2">
                    {/* 攻击目标表格 */}
                    <div className="flex-1 min-w-0 rounded-lg border border-slate-700/70 overflow-hidden">
                      <div className="px-2 py-1 bg-slate-800/90 text-xs font-black text-slate-400 uppercase tracking-wider border-b border-slate-700/70">
                        攻击目标
                      </div>
                      <div className="max-h-32 overflow-y-auto">
                        <table className="w-full text-xs">
                          <thead className="text-slate-500 sticky top-0 bg-slate-900/90">
                            <tr className="border-b border-slate-700/50">
                              <th className="text-left px-2 py-1 font-bold">目标</th>
                              <th className="text-right px-2 py-1 font-bold">HP</th>
                              <th className="text-right px-2 py-1 font-bold">敏捷</th>
                            </tr>
                          </thead>
                          <tbody>
                            {otherCombatants.length === 0 && (
                              <tr>
                                <td colSpan={3} className="px-2 py-2 text-slate-600 italic text-center">无可攻击目标</td>
                              </tr>
                            )}
                            {otherCombatants.map(c => (
                              <tr
                                key={c.cid}
                                onClick={() => setTargetCid(c.cid)}
                                className={`cursor-pointer transition ${
                                  selectedTarget?.cid === c.cid
                                    ? 'bg-red-900/40 text-red-100'
                                    : 'hover:bg-slate-700/50 text-slate-300'
                                }`}
                              >
                                <td className="px-2 py-1.5 font-bold truncate">{KIND_LABEL[c.kind] || c.kind}·{c.name}</td>
                                <td className="px-2 py-1.5 text-right font-mono text-slate-400 whitespace-nowrap">{c.hp}/{c.hpMax}</td>
                                <td className="px-2 py-1.5 text-right font-mono text-slate-500 whitespace-nowrap">{c.dex}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {/* 攻击方式表格 */}
                    <div className="flex-1 min-w-0 rounded-lg border border-slate-700/70 overflow-hidden">
                      <div className="px-2 py-1 bg-slate-800/90 text-xs font-black text-slate-400 uppercase tracking-wider border-b border-slate-700/70">
                        攻击方式
                      </div>
                      <div className="max-h-32 overflow-y-auto">
                        <table className="w-full text-xs">
                          <thead className="text-slate-500 sticky top-0 bg-slate-900/90">
                            <tr className="border-b border-slate-700/50">
                              <th className="text-left px-2 py-1 font-bold">武器</th>
                              <th className="text-right px-2 py-1 font-bold">命中</th>
                              <th className="text-right px-2 py-1 font-bold">伤害</th>
                            </tr>
                          </thead>
                          <tbody>
                            {weapons.length === 0 && (
                              <tr>
                                <td colSpan={3} className="px-2 py-2 text-slate-600 italic text-center">
                                  {isMobActor ? '该怪物没有登记技能' : '没有可用武器'}
                                </td>
                              </tr>
                            )}
                            {weapons.map((w, i) => {
                              const tv = attackSkillValue(currentChar, w, isMobActor);
                              return (
                                <tr
                                  key={`${w.name}-${i}`}
                                  onClick={() => setWeaponIndex(i)}
                                  className={`cursor-pointer transition ${
                                    i === Math.min(weaponIndex, weapons.length - 1)
                                      ? 'bg-red-900/40 text-red-100'
                                      : 'hover:bg-slate-700/50 text-slate-300'
                                  }`}
                                >
                                  <td className="px-2 py-1.5">
                                    <div className="font-bold truncate">
                                      {w.name}
                                      {w.dodgeable === false && (
                                        <span className="ml-1 text-[9px] font-normal text-rose-400">不可闪避</span>
                                      )}
                                    </div>
                                    <div className="text-xs text-slate-500 truncate">{isMobActor ? '技能' : w.skill}</div>
                                  </td>
                                  <td className="px-2 py-1.5 text-right font-mono text-cyan-300 whitespace-nowrap">{tv}%</td>
                                  <td className="px-2 py-1.5 text-right font-mono text-slate-400 whitespace-nowrap">{weaponDamageText(w)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  <p className="text-xs text-slate-500">
                    攻击后由受击方选择闪避 / 反击或跳过：未命中时不可闪避；带「不可闪避」的武器只能反击；攻击大失败时可选择反击必中或反击满伤害。
                  </p>

                  {/* 非战斗行动：治疗 / 精神分析 / 侦查等（可指定对象，也可无对象） */}
                  <details className="rounded-lg border border-slate-700/70 bg-slate-900/50 p-2">
                    <summary className="text-xs font-bold text-slate-300 cursor-pointer select-none">
                      🎯 其他行动（治疗 / 精神分析 / 侦查…）
                    </summary>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <select
                        value={actionSkill}
                        onChange={e => setActionSkill(e.target.value)}
                        className="bg-slate-900 border border-slate-700 rounded-lg px-1.5 py-1 text-xs outline-none focus:border-cyan-500 text-slate-100"
                      >
                        <option value="">选择技能</option>
                        {Object.keys(currentChar?.skills ?? {}).map(s => (
                          <option key={s} value={s}>{s}（{currentChar?.skills?.[s]}）</option>
                        ))}
                      </select>
                      <select
                        value={actionTargetCid}
                        onChange={e => setActionTargetCid(e.target.value)}
                        className="bg-slate-900 border border-slate-700 rounded-lg px-1.5 py-1 text-xs outline-none focus:border-cyan-500 text-slate-100"
                      >
                        <option value="">无对象</option>
                        {order.map(c => (
                          <option key={c.cid} value={c.cid}>{c.name}</option>
                        ))}
                      </select>
                      <button
                        onClick={handleAction}
                        disabled={actionBusy || !actionSkill}
                        className="px-3 py-1 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-bold disabled:opacity-40"
                      >
                        {actionBusy ? '掷骰中…' : '🎲 掷骰'}
                      </button>
                    </div>
                    <p className="text-xs text-slate-500 mt-1">
                      使用技能会消耗本轮行动，掷骰后自动结束你的轮次；若只是不消耗回合的临时掷骰（如侦查），请用「不消耗行动」提交申请交由 KP 批准。
                    </p>
                  </details>
                </div>
              )}

                  {menu === 'action' && !canControl(current) && (
                    <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-3 text-xs text-slate-400">
                      当前是 <b className="text-slate-200">{current.name}</b> 的轮次，只有其控制者可以攻击或使用技能。
                    </div>
                  )}

                  {menu === 'instant' && (
                    <div className="rounded-xl border border-cyan-900/50 bg-slate-900/40 p-3 flex flex-col gap-3">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setMenu(null)}
                          className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-bold transition"
                        >
                          ← 返回
                        </button>
                        <span className="text-xs font-bold text-slate-200">不消耗行动</span>
                        <span className="text-xs text-slate-500">申请掷骰与即时裁定，不影响行动顺序</span>
                      </div>
                      {isCreator ? (
                        <>
                          {/* KP：随时检定 / 自由掷骰（不消耗任何角色轮次） */}
                          <div className="flex flex-col gap-1.5">
                            <p className="text-xs font-black text-cyan-300/80 uppercase tracking-widest">🎲 随时检定 / 自由掷骰</p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <select
                                value={kpCid}
                                onChange={e => { setKpCid(e.target.value); setKpSkill(''); }}
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs outline-none focus:border-cyan-500 text-slate-100"
                              >
                                <option value="">选择 KPC / NPC / 怪物</option>
                                {kpControlled.map(c => (
                                  <option key={c.cid} value={c.cid}>{c.name}</option>
                                ))}
                              </select>
                              <select
                                value={kpSkill}
                                onChange={e => setKpSkill(e.target.value)}
                                disabled={!kpCid}
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs outline-none focus:border-cyan-500 text-slate-100 disabled:opacity-40"
                              >
                                <option value="">技能检定</option>
                                {Object.keys(charOf(order.find(c => c.cid === kpCid))?.skills ?? {}).map(s => (
                                  <option key={s} value={s}>
                                    {s}（{charOf(order.find(c => c.cid === kpCid))?.skills?.[s]}）
                                  </option>
                                ))}
                              </select>
                              <button
                                onClick={() => handleKpRoll('skill')}
                                disabled={kpBusy || !kpSkill}
                                className="px-3 py-1.5 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-bold disabled:opacity-40"
                              >
                                掷技能
                              </button>
                              <input
                                value={kpFree}
                                onChange={e => setKpFree(e.target.value)}
                                placeholder="1D6 / 2D4+2"
                                className="w-24 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs outline-none focus:border-cyan-500"
                              />
                              <button
                                onClick={() => handleKpRoll('free')}
                                disabled={kpBusy || !kpCid}
                                className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 text-xs font-bold disabled:opacity-40"
                              >
                                自由掷骰
                              </button>
                            </div>
                            <p className="text-xs text-slate-600">先选角色再掷；掷骰不消耗任何角色的轮次。</p>
                          </div>

                          {/* KP：申请审批 */}
                          <div className="flex flex-col gap-1.5">
                            <p className="text-xs font-black text-cyan-300/80 uppercase tracking-widest">📝 掷骰申请审批</p>
                            {pendingApprovals.length === 0 ? (
                              <p className="text-xs text-slate-600 italic">暂无待审批申请</p>
                            ) : (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                {pendingApprovals.map(req => (
                                  <div key={req.id} className="rounded-lg border border-amber-900/60 bg-amber-950/20 p-2 flex flex-col gap-1">
                                    <div className="text-xs font-bold text-amber-200 truncate">{req.label}</div>
                                    <div className="text-xs text-slate-500 truncate">{req.char_name || '玩家'}</div>
                                    <div className="flex items-center gap-1">
                                      <button
                                        onClick={() => handleApprove(req, true)}
                                        className="px-2 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold"
                                      >
                                        允许
                                      </button>
                                      <button
                                        onClick={() => handleApprove(req, false)}
                                        className="px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-200 text-xs font-bold"
                                      >
                                        拒绝
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          {/* KP：结算（治疗 / 手动设定状态） */}
                          <div className="flex flex-col gap-1.5">
                            <p className="text-xs font-black text-cyan-300/80 uppercase tracking-widest">🛠 结算：治疗 / 状态</p>
                            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                              <select
                                value={settleCid}
                                onChange={e => setSettleCid(e.target.value)}
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 outline-none focus:border-cyan-500 text-slate-100"
                              >
                                <option value="">选择角色</option>
                                {order.map(c => (
                                  <option key={c.cid} value={c.cid}>{c.name}（{c.hp}/{c.hpMax}）</option>
                                ))}
                              </select>
                              <input
                                type="number"
                                min={1}
                                value={healAmount}
                                onChange={e => setHealAmount(e.target.value)}
                                placeholder="治疗量"
                                className="w-16 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 outline-none focus:border-cyan-500 text-slate-100"
                              />
                              <button
                                onClick={handleHeal}
                                className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white font-bold"
                              >
                                💚 治疗
                              </button>
                              <select
                                value={settleStatus}
                                onChange={e => setSettleStatus(e.target.value as typeof settleStatus)}
                                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 outline-none focus:border-cyan-500 text-slate-100"
                              >
                                <option value="normal">正常</option>
                                <option value="unconscious">昏迷</option>
                                <option value="dying">濒死</option>
                                <option value="dead">死亡</option>
                              </select>
                              <button
                                onClick={handleSetStatus}
                                className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white font-bold"
                              >
                                🛠 设状态
                              </button>
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          {/* PL：提交不消耗行动的掷骰申请 */}
                          <div className="flex flex-col gap-1.5">
                            <p className="text-xs font-black text-cyan-300/80 uppercase tracking-widest">📝 申请掷骰（不消耗本轮行动）</p>
                            <div className="flex items-center gap-1.5">
                              <input
                                value={requestLabel}
                                onChange={e => setRequestLabel(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') handleSendRequest(); }}
                                placeholder="如：侦查 / 聆听"
                                className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs outline-none focus:border-cyan-500"
                              />
                              <button
                                onClick={handleSendRequest}
                                disabled={requestBusy}
                                className="px-3 py-1.5 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-bold transition disabled:opacity-40"
                              >
                                提交申请
                              </button>
                            </div>
                            <p className="text-xs text-slate-500">
                              别人的轮次也能申请；KP 批准后即可掷骰，不影响当前行动顺序。
                            </p>
                          </div>
                        </>
                      )}

                      {/* 双方共用：我的申请及状态 */}
                      {myRequests.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <p className="text-xs font-black text-slate-500 uppercase tracking-widest">我的申请</p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            {myRequests.map(req => (
                              <div
                                key={req.id}
                                className={`rounded-lg border p-2 flex flex-col gap-1 ${
                                  req.payload?.approved
                                    ? 'border-emerald-900/60 bg-emerald-950/20'
                                    : req.payload?.rejected
                                      ? 'border-slate-700 bg-slate-900/40'
                                      : 'border-amber-900/60 bg-amber-950/20'
                                }`}
                              >
                                <div className="text-xs font-bold text-slate-200 truncate">{req.label}</div>
                                <div className="text-xs text-slate-500">
                                  {req.payload?.approved ? '已批准' : req.payload?.rejected ? '已拒绝' : '等待 KP 批准'}
                                </div>
                                {req.payload?.approved && (
                                  <button
                                    onClick={() => handleApprovedRoll(req)}
                                    disabled={session.phase !== 'acting'}
                                    className="px-2 py-1 rounded bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-bold transition disabled:opacity-40"
                                  >
                                    掷骰
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                </>
              )}
            </>
          )}

          {session.phase === 'reaction' && pending && (() => {
            const isFumble = pending.attack_level === '大失败';
            const attackHit = pending.attack_hit !== false;
            const dodgeable = pending.weapon_dodgeable !== false;
            const target = order.find(c => c.cid === pending.target_cid);
            const targetChar = charOf(target);
            const canCounter = counterValue(targetChar) > 0;
            const reactionText = isFumble
              ? '反击必中 / 反击满伤害'
              : attackHit
                ? (dodgeable ? '闪避 / 反击' : '反击（该武器不可闪避）')
                : '反击（攻击未命中，不可闪避）';
            return (
              <div className="rounded-xl border border-amber-900/60 bg-amber-950/20 p-3 flex flex-col gap-2">
                <div className="text-xs font-bold text-amber-100">
                  {isFumble
                    ? `${pending.attacker_name} 攻击大失败！${pending.target_name} 可反击必中 / 反击满伤害`
                    : attackHit
                      ? `${pending.attacker_name} 的攻击命中 ${pending.target_name}（${pending.attack_level}）`
                      : `${pending.attacker_name} 的攻击未命中 ${pending.target_name}（${pending.attack_level}）`}
                </div>
                {!canControl(target) ? (
                  <p className="text-xs text-slate-400">
                    等待 <b className="text-slate-200">{pending.target_name}</b> 进行{reactionText}或跳过…
                  </p>
                ) : (
                  <div className="flex items-center gap-2 flex-wrap">
                    {!isFumble && (
                      <span className="text-xs text-slate-400">
                        {attackHit && dodgeable ? `闪避 ${dodgeValue(targetChar)} / ` : ''}
                        反击 {counterValue(targetChar)}
                      </span>
                    )}
                    {/* 大失败：只能选择两种强制反击；未命中：只能反击（不可闪避） */}
                    {!isFumble && attackHit && (
                      <button
                        onClick={() => handleReaction('dodge')}
                        disabled={!dodgeable || dodgeValue(targetChar) <= 0}
                        title={dodgeable ? undefined : '该武器攻击无法被闪避'}
                        className="px-3 py-1.5 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-bold transition disabled:opacity-40"
                      >
                        🛡 闪避
                      </button>
                    )}
                    {!isFumble && (
                      <button
                        onClick={() => handleReaction('counter')}
                        disabled={!canCounter}
                        className="px-3 py-1.5 rounded-lg bg-orange-700 hover:bg-orange-600 text-white text-xs font-bold transition disabled:opacity-40"
                      >
                        ↩️ 反击
                      </button>
                    )}
                    {isFumble && canCounter && (
                      <>
                        <button
                          onClick={() => handleReaction('counter', 'auto_hit')}
                          className="px-3 py-1.5 rounded-lg bg-orange-700 hover:bg-orange-600 text-white text-xs font-bold transition"
                        >
                          ↩️ 反击必中
                        </button>
                        <button
                          onClick={() => handleReaction('counter', 'max_damage')}
                          className="px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-600 text-white text-xs font-bold transition"
                        >
                          💥 反击满伤害
                        </button>
                      </>
                    )}
                    {isFumble && !canCounter && (
                      <span className="text-xs text-rose-300">该角色没有格斗/斗殴技能，无法反击</span>
                    )}
                    <button
                      onClick={handleSkipReaction}
                      className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 text-xs font-bold transition"
                    >
                      跳过反应
                    </button>
                  </div>
                )}
              </div>
            );
          })()}

          {session.phase === 'damage' && pending?.damage_winner_cid && (
            <div className="rounded-xl border border-red-900/60 bg-red-950/30 p-3 flex flex-col gap-2">
              <div className="text-xs font-bold text-red-100">
                伤害机会：{pending.damage_winner_name} → {pending.damage_loser_name}
                {pending.reaction_type && !pending.reaction_level
                  ? ''
                  : pending.reaction_type
                    ? `（对方${pending.reaction_type === 'dodge' ? '闪避' : '反击'}：${pending.reaction_level ?? '—'}）`
                    : '（对方跳过反应）'}
              </div>
              {statusTextOf(
                pending.weapon_status,
                pending.weapon_dot_damage,
                pending.weapon_dot_rounds,
                pending.weapon_stun_rounds,
              ) && (
                <div className="text-xs text-amber-300">
                  该攻击附加状态：{statusTextOf(
                    pending.weapon_status,
                    pending.weapon_dot_damage,
                    pending.weapon_dot_rounds,
                    pending.weapon_stun_rounds,
                  )}
                </div>
              )}
              {canControl(order.find(c => c.cid === pending.damage_winner_cid)) ? (
                <button
                  onClick={handleDamage}
                  className="self-start px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition"
                >
                  {pending.counter_mode === 'max_damage'
                    ? '💥 结算满伤害'
                    : (pending.weapon_damage?.length ?? 0) > 0 || pending.weapon_db !== 'none'
                      ? '🎲 掷伤害'
                      : '✨ 结算状态效果'}
                </button>
              ) : (
                <p className="text-xs text-slate-400">
                  等待 <b className="text-slate-200">{pending.damage_winner_name}</b> 掷伤害…
                </p>
              )}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
