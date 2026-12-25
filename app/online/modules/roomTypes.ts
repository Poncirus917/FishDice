import type { DiceGroup } from '../../utils/dice';
import type { CardSectionsState } from './roomRules';
import type { Weapon } from '../../(single)/page';

export type RoomStatus = 'active' | 'paused' | 'deleted';
export type MemberStatus = 'active' | 'detached' | 'left' | 'removed';
export type MemberRole = 'kp' | 'pl';

export interface Room {
  id: string;
  room_code: string;
  name: string;
  creator_id: string;
  status: RoomStatus;
  // 房规（创建时确定；老房间由 rulesFromRoom 回退默认）
  card_sections: CardSectionsState;
  enable_push: boolean;
  enable_burn_luck: boolean;
  crit_threshold: number;
  fumble_threshold: number;
  // KP 设置的房间背景图（中央区域显示；null = 未设置）
  background_url: string | null;
  background_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface RoomMember {
  id: string;
  room_id: string;
  user_id: string;
  character_id: string | null;
  role: MemberRole;
  status: MemberStatus;
  // KP 在房间内揭示给其他 PL 的角色卡分区（不可逆）
  revealed_sections: string[];
  joined_at: string;
  left_at: string | null;
}

export interface RoomWithMembers extends Room {
  members: (RoomMember & { profile?: { display_name: string; avatar_url: string | null } })[];
  creator?: { display_name: string; avatar_url: string | null };
}

export interface RoomListItem {
  id: string;
  room_code: string;
  name: string;
  status: RoomStatus;
  created_at: string;
  member_count: number;
  user_role: MemberRole;
  member_status?: MemberStatus;
}

export interface CreateRoomInput {
  name: string;
  rules?: import('./roomRules').RoomRules;
  system?: string;
  playerLimit?: number;
  roundLimit?: number;
  gameMode?: string;
  maxRounds?: number;
  description?: string;
}

export interface JoinRoomInput {
  room_code: string;
  character_id: string;
}

// ---------- 掷骰 / 共享消息流 ----------

// check   明骰 1D100 技能/属性检定
// custom  明骰 自由掷骰
// damage  数值变化
// hidden  暗骰（仅 KP 可读）
// request KP 请求掷骰
// note    剧情笔记/文字记录
// status  状态变更
export type DiceMsgType = 'check' | 'custom' | 'damage' | 'hidden' | 'request' | 'note' | 'status' | 'speech' | 'whisper';

export interface DiceLog {
  id: string;
  room_id: string;
  user_id: string;
  character_id: string | null;
  char_name: string | null;
  msg_type: DiceMsgType;
  label: string;
  roll: number | null;
  target: number | null;
  level: string | null;
  payload: Record<string, any> | null;
  created_at: string;
}

export interface DiceLogInsert {
  room_id: string;
  user_id: string;
  character_id?: string | null;
  char_name?: string | null;
  msg_type: DiceMsgType;
  label: string;
  roll?: number | null;
  target?: number | null;
  level?: string | null;
  payload?: Record<string, any> | null;
}

// 发起一次 1D100 检定的入参（掷骰者客户端产生结果后写库）
export interface PerformCheckInput {
  label: string;
  target: number;
  characterId?: string | null;
  charName?: string | null;
  hidden?: boolean;
  // 暗骰时是否向其他玩家公开掷骰目的（技能名）：
  // true → PL 端占位行显示技能名；false → PL 端占位行 label 显示「暗骰」
  publicPurpose?: boolean;
  // 密聊群内掷骰：非空时仅该群成员与 KP 可见
  groupId?: string | null;
  groupName?: string | null;
  // 附加数据（如应答 KP 检定请求时携带 request_id）
  payload?: Record<string, any> | null;
}

// 发起一次自由掷骰（NdM 多组骰子 + 加值）的入参
export interface PerformCustomInput {
  label?: string;
  groups: DiceGroup[];
  bonus?: number;
  characterId?: string | null;
  charName?: string | null;
  // 暗骰：勾选后具体出目仅 KP 可见，其他玩家看到「？？？」
  hidden?: boolean;
  // 暗骰时是否向其他玩家公开掷骰目的：
  // true → PL 端占位行显示掷骰目的；false → PL 端占位行 label 显示「暗骰」
  publicPurpose?: boolean;
  // 密聊群内掷骰：非空时仅该群成员与 KP 可见
  groupId?: string | null;
  groupName?: string | null;
}

// room_npcs 一行：房间内的一个 NPC/怪物实例
export interface RoomNpcEntry {
  id: string;
  room_id: string;
  character_id: string;
  visible: boolean;
  added_at: string;
}

// private_groups 一行：KP 发起的一个密聊小群
export interface PrivateGroup {
  id: string;
  room_id: string;
  name: string;
  created_by: string;
  created_at: string;
}

// private_group_members 一行：密聊群中的一个成员及其发言权限
export interface PrivateGroupMember {
  group_id: string;
  user_id: string;
  can_speak: boolean;
  joined_at: string;
}

// 密聊群（带成员列表）——前端使用的聚合结构
export interface PrivateGroupWithMembers extends PrivateGroup {
  members: PrivateGroupMember[];
}

// 创建密聊群入参
export interface CreatePrivateGroupInput {
  roomId: string;
  createdBy: string;
  name?: string;
  memberUserIds: string[];
}

// room_backgrounds 一行：KP 导入的一张房间背景图
export interface RoomBackground {
  id: string;
  room_id: string;
  url: string;
  // Supabase Storage 中的对象路径（删除图片时用）
  storage_path: string;
  note: string | null;
  created_by: string;
  created_at: string;
}

// ---------- 战斗轮 ----------

export type CombatPhase = 'order_confirm' | 'acting' | 'reaction' | 'damage';
export type CombatantStatus = 'normal' | 'unconscious' | 'dying' | 'dead';
export type CombatantKind = 'pc' | 'npc' | 'mob' | 'kpc';

// 战斗中的附加效果（持续伤害 / 眩晕），rounds 为剩余回合
export interface CombatEffect {
  type: 'dot' | 'stun';
  rounds: number;
  // 持续伤害每回合的伤害骰
  damage?: { count: number; sides: number; bonus?: number }[];
}

// 战斗中的一名参战者（存于 combat_sessions.turn_order JSON）
export interface Combatant {
  // 本场战斗内的唯一标识：PC 用 pc:<user_id>，NPC/怪物用 entry:<room_npc id>
  cid: string;
  name: string;
  kind: CombatantKind;
  // 角色卡业务 ID（characters.data->>id；控制方客户端据此读取技能/武器）
  character_id: string;
  owner_user_id: string | null;
  avatar?: string;
  dex: number;
  hp: number;
  hpMax: number;
  status: CombatantStatus;
  major_wound?: boolean;                     // 重伤（与昏迷/濒死叠加）
  need_con?: 'dying' | 'unconscious' | null; // 待进行的体质检定
  effects?: CombatEffect[];                  // 持续伤害 / 眩晕
}

// 攻击 → 反应的暂存信息
export interface CombatPending {
  attacker_cid: string;
  attacker_name: string;
  target_cid: string;
  target_name: string;
  attack_label: string;
  attack_roll: number;
  attack_level: string;
  // 攻击是否命中（未命中时受击方不可闪避，但仍可选择反击）
  attack_hit?: boolean;
  // 攻击武器可否被闪避（缺省视为可闪避；肉搏固定可闪避）
  weapon_dodgeable?: boolean;
  // 攻击武器（伤害计算用）
  weapon_name: string;
  weapon_damage: { count: number; sides: number; bonus?: number }[];
  weapon_db: 'none' | 'half' | 'full';
  // 武器 / 怪物技能附加的状态效果（none 表示只造成伤害）
  weapon_status?: 'none' | 'burn' | 'stun' | 'burn_stun';
  // 持续伤害：每回合伤害骰 + DB + 回合数；眩晕：回合数
  weapon_dot_damage?: { count: number; sides: number; bonus?: number }[];
  weapon_dot_db?: 'none' | 'half' | 'full';
  weapon_dot_rounds?: number;
  weapon_stun_rounds?: number;
  // 反应结算后由 damage 阶段使用
  reaction_type?: 'dodge' | 'counter';
  reaction_level?: string;
  // 反击方式：auto_hit = 攻击大失败后的「反击必中」；max_damage = 「反击满伤害」
  counter_mode?: 'auto_hit' | 'max_damage';
  // 伤害承受方 / 造成方（damage 阶段）
  damage_winner_cid?: string;
  damage_winner_name?: string;
  damage_loser_cid?: string;
  damage_loser_name?: string;
}

export interface CombatSession {
  id: string;
  room_id: string;
  // null = 公屏战斗；非空 = 仅该密聊群可见
  scope_group_id: string | null;
  status: 'active' | 'ended';
  round: number;
  phase: CombatPhase;
  turn_order: Combatant[];
  current_index: number;
  pending: CombatPending | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

// 房间级角色运行时状态：战斗造成的 HP / 状态长期保留，独立于角色卡设定
export interface RoomCharacterState {
  room_id: string;
  cid: string;
  character_id: string | null;
  name: string | null;
  hp: number;
  hp_max: number;
  san?: number | null;
  san_max?: number | null;
  // KP 手动数值变化 / San Check 写入的运行时数值（缺失时回落到角色卡设定）
  mp?: number | null;
  mp_max?: number | null;
  luck?: number | null;
  luck_max?: number | null;
  // KP 临时调整：技能/属性增减量（key = 技能名，value = 增减值）
  skill_mods?: Record<string, number> | null;
  // KP 临时发放的武器（每项带 id，用于收回）
  extra_weapons?: Weapon[] | null;
  // KP 临时发放的随身物品（仅 PC / KPC，写入房间内的角色卡视图）
  extra_possessions?: string[] | null;
  status: CombatantStatus;
  major_wound: boolean;
  effects: CombatEffect[];
  updated_at: string;
}
