"use client";

import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { supabase } from '../../lib/supabase';
import * as roomService from './roomService';
import type { Room, RoomWithMembers, RoomListItem, CreateRoomInput, DiceLog, PerformCheckInput, PerformCustomInput, CombatSession, Combatant, RoomCharacterState } from './roomTypes';
import { cocCheck, rollDiceGroups } from '../../utils/dice';

interface RoomContextType {
  currentRoom: RoomWithMembers | null;
  loading: boolean;
  error: string | null;
  createRoom: (input: CreateRoomInput) => Promise<Room>;
  joinRoom: (roomCode: string, characterId: string) => Promise<void>;
  leaveRoom: (removeOthers?: boolean) => Promise<void>;
  detachFromRoom: () => Promise<void>;
  resumeRoom: () => Promise<void>;
  pauseRoom: () => Promise<void>;
  resumeRoomByKP: () => Promise<void>;
  renameRoom: (name: string) => Promise<void>;
  // KP 切换房间背景图（写入 rooms 表并本地同步，PL 端实时订阅 rooms 变更）
  setRoomBackground: (roomId: string, url: string | null, note: string | null) => Promise<void>;
  deleteRoom: () => Promise<void>;
  loadRoom: (roomId: string) => Promise<void>;
  clearRoom: () => void;
  getCreatedRooms: () => Promise<RoomListItem[]>;
  getJoinedRooms: () => Promise<RoomListItem[]>;
  broadcastMemberRemoved: (roomId: string, removedUserIds?: string[]) => Promise<void>;
  broadcastRoomUpdate: (roomId: string, event?: string) => Promise<void>;
  // 大厅房间历史的实时刷新计数（房间暂停/恢复等状态变化时自动递增）
  lobbyRefreshKey: number;
  // 房间共享掷骰 / 消息流（聊天记录式，实时同步）
  diceLogs: DiceLog[];
  performCheck: (input: PerformCheckInput) => Promise<void>;
  performCustomRoll: (input: PerformCustomInput) => Promise<void>;
  // KP 发起检定请求（指定若干玩家各掷一次），PL 端实时收到后各自掷骰应答
  sendCheckRequest: (input: {
    label: string;
    targetUserIds: string[];
    charName?: string | null;
    groupId?: string | null;
    groupName?: string | null;
    extraPayload?: Record<string, any>;
  }) => Promise<void>;
  // 向当前房间频道广播任意事件（KP 操作通知等；不受 RLS 限制）
  broadcastToRoom: (event: string, payload?: Record<string, any>) => Promise<void>;
  // 战斗轮（可见范围由 RLS 按公屏 / 密聊群作用域过滤）
  combatSessions: CombatSession[];
  // 房间级角色运行时状态（按 cid 索引；战斗造成的 HP 等长期保留）
  roomCharacterStates: Record<string, RoomCharacterState>;
  startCombat: (input: {
    roomId: string;
    createdBy: string;
    scopeGroupId: string | null;
    turnOrder: Combatant[];
  }) => Promise<CombatSession>;
  updateCombat: (
    sessionId: string,
    patch: Partial<Pick<CombatSession, 'status' | 'phase' | 'round' | 'turn_order' | 'current_index' | 'pending'>>
  ) => Promise<CombatSession>;
  endCombat: (sessionId: string) => Promise<void>;
  applyCombatDamage: (sessionId: string, cid: string, amount: number) => Promise<Combatant[]>;
  healCombatant: (sessionId: string, cid: string, amount: number) => Promise<Combatant[]>;
  resolveCombatCon: (sessionId: string, cid: string, success: boolean) => Promise<Combatant[]>;
  setCombatStatus: (sessionId: string, cid: string, status: string, majorWound: boolean) => Promise<Combatant[]>;
  addCombatEffects: (
    sessionId: string,
    cid: string,
    effects: { type: 'dot' | 'stun'; rounds: number; damage?: { count: number; sides: number; bonus?: number }[] }[]
  ) => Promise<Combatant[]>;
  tickCombatEffects: (sessionId: string, damages: { cid: string; amount: number }[]) => Promise<Combatant[]>;
}

const RoomContext = createContext<RoomContextType | null>(null);

export function RoomProvider({ userId, children }: { userId: string; children: React.ReactNode }) {
  const [currentRoom, setCurrentRoom] = useState<RoomWithMembers | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const currentRoomRef = useRef<RoomWithMembers | null>(null);
  currentRoomRef.current = currentRoom;
  // 用于调试：跟踪最新的 channel 状态
  const channelStatusRef = useRef<string>('uninitialized');
  const [lobbyRefreshKey, setLobbyRefreshKey] = useState(0);
  const [diceLogs, setDiceLogs] = useState<DiceLog[]>([]);
  const [combatSessions, setCombatSessions] = useState<CombatSession[]>([]);
  // 房间级角色运行时状态（按 cid 索引）：战斗造成的 HP 等长期保留
  const [roomCharacterStates, setRoomCharacterStates] = useState<Record<string, RoomCharacterState>>({});

  const setupRoomChannel = useCallback(async (roomId: string) => {
    // 取消旧的 channel
    if (channelRef.current) {
      console.log('[setupRoomChannel] 取消旧 channel:', channelStatusRef.current);
      channelRef.current.unsubscribe();
    }

    const channelName = `room-${roomId}`;
    console.log('[setupRoomChannel] 创建新 channel:', channelName);

    const channel = supabase.channel(channelName);

    // 监听 Postgres Changes（所有表的变化）
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'room_members' },
      async (payload) => {
        const newRoomId = (payload as any).new?.room_id;
        const oldRoomId = (payload as any).old?.room_id;
        console.log('[setupRoomChannel] postgres_changes 收到:', {
          eventType: payload.eventType,
          new_room_id: newRoomId,
          old_room_id: oldRoomId,
          target_room_id: roomId,
        });

        if (newRoomId !== roomId && oldRoomId !== roomId) {
          console.log('[setupRoomChannel] 不是当前房间的变化，忽略');
          return;
        }

        console.log('[setupRoomChannel] 是当前房间的变化，刷新...');
        if (!currentRoomRef.current) {
          console.log('[setupRoomChannel] currentRoom 为 null，忽略刷新');
          return;
        }
        const room = await roomService.getRoom(roomId);
        if (room) {
          console.log('[setupRoomChannel] 房间已刷新:', {
            members: room.members.length,
            member_ids: room.members.map(m => m.user_id),
          });
          setCurrentRoom(room);
        }
      }
    );

    // 监听 dice_logs 新增（掷骰 / 消息实时同步，聊天记录式追加）
    // hidden 暗骰行由 RLS 过滤，PL 客户端根本收不到；note 笔记行同理只有作者能收到
    channel.on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'dice_logs' },
      (payload) => {
        const row = (payload as any).new as DiceLog;
        if (!row || row.room_id !== roomId) return;
        console.log('[setupRoomChannel] dice_logs INSERT:', { id: row.id, msg_type: row.msg_type });
        setDiceLogs(prev => (prev.some(l => l.id === row.id) ? prev : [...prev, row]));
      }
    );

    // 监听 dice_logs 删除（KP 删除单条掷骰记录，实时从所有客户端移除）
    channel.on(
      'postgres_changes',
      { event: 'DELETE', schema: 'public', table: 'dice_logs' },
      (payload) => {
        const oldRow = (payload as any).old as { id?: string; room_id?: string } | null;
        if (!oldRow?.id || (oldRow.room_id && oldRow.room_id !== roomId)) return;
        console.log('[setupRoomChannel] dice_logs DELETE:', { id: oldRow.id });
        setDiceLogs(prev => prev.filter(l => l.id !== oldRow.id));
      }
    );

    // 监听 dice_logs 更新（KP 批准战斗中的掷骰申请等），实时同步到所有相关客户端
    channel.on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'dice_logs' },
      (payload) => {
        const row = (payload as any).new as DiceLog;
        if (!row || row.room_id !== roomId) return;
        setDiceLogs(prev => prev.map(l => (l.id === row.id ? row : l)));
      }
    );

    // 监听战斗会话变化（开始 / 推进 / 结束；密聊战斗由 RLS 过滤）
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'combat_sessions', filter: `room_id=eq.${roomId}` },
      (payload) => {
        const row = ((payload as any).new || (payload as any).old) as CombatSession | null;
        if (!row || row.room_id !== roomId) return;
        const eventType = (payload as any).eventType as string;
        if (eventType === 'DELETE') {
          setCombatSessions(prev => prev.filter(s => s.id !== row.id));
          return;
        }
        setCombatSessions(prev => {
          const exists = prev.some(s => s.id === row.id);
          // Realtime 的 UPDATE 只携带发生变化的列（默认 REPLICA IDENTITY），
          // 必须与本地旧值合并，否则会丢掉 turn_order 等未变字段
          return exists
            ? prev.map(s => (s.id === row.id ? { ...s, ...row } : s))
            : [...prev, row];
        });
      }
    );

    // 监听房间角色运行时状态（战斗造成的 HP / 状态长期保留，不回写角色卡）
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'room_character_states', filter: `room_id=eq.${roomId}` },
      (payload) => {
        const row = (payload as any).new as RoomCharacterState | null;
        if (!row || row.room_id !== roomId) return;
        setRoomCharacterStates(prev => ({ ...prev, [row.cid]: { ...prev[row.cid], ...row } }));
      }
    );

    // 监听广播事件：dice_log_deleted（删除单条记录的广播兜底，
    // 补充 postgres_changes DELETE 事件在部分环境下不到达其它端的问题）
    channel.on('broadcast', { event: 'dice_log_deleted' }, (payload) => {
      const deletedId = (payload.payload as any)?.id as string | undefined;
      if (!deletedId) return;
      console.log('[setupRoomChannel] 收到 dice_log_deleted 广播:', deletedId);
      setDiceLogs(prev => prev.filter(l => l.id !== deletedId));
    });

    // 监听 room_npcs 变更（KP 导入 / 移除 NPC、怪物）：通知 RoomView 重新加载房间角色
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'room_npcs' },
      (payload) => {
        const row = ((payload as any).new || (payload as any).old) as { room_id?: string } | null;
        if (!row || row.room_id !== roomId) return;
        console.log('[setupRoomChannel] room_npcs changed:', (payload as any).eventType);
        window.dispatchEvent(new CustomEvent('room-npcs-changed'));
      }
    );

    // 监听广播事件：member_removed
    channel.on('broadcast', { event: 'member_removed' }, async (payload) => {
      console.log('[setupRoomChannel] 收到 member_removed 广播:', payload.payload);
      window.dispatchEvent(new CustomEvent('member-removed', { detail: payload.payload }));
    });

    // 监听广播事件：room_paused（KP 暂停房间，PL 弹窗提示暂离）
    channel.on('broadcast', { event: 'room_paused' }, async () => {
      console.log('[setupRoomChannel] 收到 room_paused 广播');
      window.dispatchEvent(new CustomEvent('room-paused'));
    });

    // 监听广播事件：room_npcs_changed（KP 切换 NPC/怪物在场状态，
    // 补充 postgres_changes 在行离开 RLS 可见集合时不推送的问题）
    channel.on('broadcast', { event: 'room_npcs_changed' }, async () => {
      console.log('[setupRoomChannel] 收到 room_npcs_changed 广播');
      window.dispatchEvent(new CustomEvent('room-npcs-changed'));
    });

    // 监听广播事件：check_request_cancelled（KP 取消检定请求）
    channel.on('broadcast', { event: 'check_request_cancelled' }, async (payload) => {
      console.log('[setupRoomChannel] 收到 check_request_cancelled 广播:', payload.payload);
      window.dispatchEvent(new CustomEvent('check-request-cancelled', { detail: payload.payload }));
    });

    // 监听 rooms UPDATE（KP 切换背景图 / 改名等）：直接合并到当前房间，PL 端无需刷新即可同步
    channel.on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
      (payload) => {
        const row = (payload as any).new as Partial<RoomWithMembers> | null;
        if (!row) return;
        setCurrentRoom(prev => (prev && prev.id === roomId ? { ...prev, ...row } : prev));
      }
    );

    // 监听广播事件：room_update
    channel.on('broadcast', { event: 'room_update' }, async (payload) => {
      console.log('[setupRoomChannel] 收到 room_update 广播:', payload.payload);
      if (!currentRoomRef.current) {
        console.log('[setupRoomChannel] currentRoom 为 null，忽略广播刷新');
        return;
      }
      const room = await roomService.getRoom(roomId);
      if (room) {
        console.log('[setupRoomChannel] 房间已刷新（广播）:', {
          members: room.members.length,
          member_ids: room.members.map(m => m.user_id),
        });
        setCurrentRoom(room);
      }
    });

    // 订阅 channel
    console.log('[setupRoomChannel] 开始订阅...');
    const sub = await channel.subscribe(async (status) => {
      console.log('[setupRoomChannel] 订阅状态变化:', status);
      channelStatusRef.current = status;
      if (status === 'SUBSCRIBED') {
        console.log('[setupRoomChannel] 订阅成功，channel ready');
      } else if (status === 'CHANNEL_ERROR') {
        console.error('[setupRoomChannel] 订阅错误！');
      }
    });

    console.log('[setupRoomChannel] subscribe 返回值:', sub);
    channelRef.current = channel;

    return () => {
      console.log('[setupRoomChannel] cleanup: 取消 channel');
      channel.unsubscribe();
      channelRef.current = null;
      channelStatusRef.current = 'unsubscribed';
    };
  }, []);

  const broadcastRoomUpdate = useCallback(async (roomId: string, event = 'room_update') => {
    console.log('[broadcastRoomUpdate] 尝试发送:', { roomId, event, channelStatus: channelStatusRef.current });
    if (channelRef.current) {
      try {
        await channelRef.current.send({
          type: 'broadcast',
          event,
        });
        console.log('[broadcastRoomUpdate] 发送成功');
      } catch (err) {
        console.error('[broadcastRoomUpdate] 发送失败:', err);
      }
    } else {
      console.log('[broadcastRoomUpdate] 没有可用的 channel');
    }
  }, []);

  const broadcastMemberRemoved = useCallback(async (roomId: string, removedUserIds?: string[]) => {
    console.log('[broadcastMemberRemoved] 发送事件:', { roomId, removedUserIds, channelStatus: channelStatusRef.current });
    if (channelRef.current) {
      try {
        await channelRef.current.send({
          type: 'broadcast',
          event: 'member_removed',
          payload: { removedUserIds: removedUserIds || [] }
        });
        console.log('[broadcastMemberRemoved] 发送成功');
      } catch (err) {
        console.error('[broadcastMemberRemoved] 发送失败:', err);
      }
    } else {
      console.error('[broadcastMemberRemoved] 没有可用的 channel');
    }
  }, []);

  // 发起一次 1D100 检定：掷骰者客户端掷骰 → 写 dice_logs → 实时推送给全房。
  // 检定使用房间创建时配置的房规（大成功 ≤crit_threshold / 大失败 ≥fumble_threshold），
  // 老房间字段缺失时回退默认 3 / 98
  //
  // 暗骰（KP 勾选 hidden，或技能为「心理学」时自动暗骰）：
  // 为保证数据库级信息隔离，采用双行写入：
  //   真实行 msg_type='hidden'：含真实 roll/target/level，仅 KP 可见（RLS 过滤）
  //   占位行 msg_type='check'：roll=null、target=null、level='？？？'，全房可见
  //   占位行 payload.companion_for 指向真实行 id，KP 端据此过滤占位行避免重复
  //   占位行 label：publicPurpose 为 true 时显示技能名，否则显示「暗骰」
  const performCheck = useCallback(async (input: PerformCheckInput): Promise<void> => {
    const room = currentRoomRef.current;
    if (!room) throw new Error('当前不在房间中');

    const result = cocCheck(
      input.target,
      room.crit_threshold ?? 3,
      room.fumble_threshold ?? 98,
    );
    const groupPayload = input.groupId
      ? { group_id: input.groupId, group_name: input.groupName ?? null }
      : {};
    const isDark = input.hidden || input.label === '心理学';

    if (isDark) {
      // 真实行 id 由本地生成：hidden 行 PL 无法回读（SELECT 策略仅 KP 可见）
      const realId = crypto.randomUUID();
      await roomService.insertHiddenDiceLog(realId, {
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'hidden',
        label: input.label,
        roll: result.roll,
        target: input.target,
        level: result.level,
        payload: { ...(input.payload ?? {}), ...groupPayload },
      });
      await roomService.insertDiceLog({
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'check',
        label: input.publicPurpose ? input.label : '暗骰',
        roll: null,
        target: null,
        level: '？？？',
        payload: {
          companion_for: realId,
          hidden: true,
          public_purpose: input.publicPurpose ? input.label : null,
          ...(input.payload ?? {}),
          ...groupPayload,
        },
      });
    } else {
      await roomService.insertDiceLog({
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'check',
        label: input.label,
        roll: result.roll,
        target: input.target,
        level: result.level,
        // 密聊群内掷骰：payload 携带群 id，RLS 据此限制可见范围（仅群成员与 KP）
        payload: {
          ...(input.payload ?? {}),
          ...groupPayload,
        },
      });
    }
    // 不需要本地追加：自己的 INSERT 也会通过 Postgres Changes 回推，保持单一数据源
  }, [userId]);

  // KP 发起检定请求：写一条 msg_type='request' 日志（payload 携带 request_id 与目标玩家名单），
  // PL 端实时收到后各自用角色卡数值掷骰应答，应答行携带同一 request_id，各端据此聚合进度。
  // 是否通过、通过后如何处理由 KP 自行判断，这里不做任何通过条件设定。
  const sendCheckRequest = useCallback(async (input: {
    label: string;
    targetUserIds: string[];
    charName?: string | null;
    groupId?: string | null;
    groupName?: string | null;
    // 附加到 request 日志 payload（如理智检定的扣 San 骰设置）
    extraPayload?: Record<string, any>;
  }): Promise<void> => {
    const room = currentRoomRef.current;
    if (!room) throw new Error('当前不在房间中');
    const label = input.label.trim();
    if (!label) throw new Error('请填写检定项目');
    if (input.targetUserIds.length === 0) throw new Error('请至少选择一名目标玩家');
    await roomService.insertDiceLog({
      room_id: room.id,
      user_id: userId,
      char_name: input.charName ?? '守秘人',
      msg_type: 'request',
      label,
      roll: null,
      target: null,
      level: `已向 ${input.targetUserIds.length} 名玩家发起`,
      payload: {
        request_id: crypto.randomUUID(),
        user_ids: input.targetUserIds,
        ...(input.extraPayload ?? {}),
        ...(input.groupId ? { group_id: input.groupId, group_name: input.groupName ?? null } : {}),
      },
    });
  }, [userId]);

  // 发起一次自由掷骰：本地按 NdM(+加值) 结算 → 写 dice_logs → 实时推送给全房。
  // level 字段存完整过程明细，与单机版格式一致，如 2D6+1 = 3+2+1 = 6
  //
  // 暗骰（KP 勾选 hidden）：双行写入，真实行仅 KP 可见，占位行全房显示「【暗骰】？？？」
  const performCustomRoll = useCallback(async (input: PerformCustomInput): Promise<void> => {
    const room = currentRoomRef.current;
    if (!room) throw new Error('当前不在房间中');

    const groups = (input.groups || []).filter(g => g.count >= 1 && g.sides >= 1);
    if (groups.length === 0) throw new Error('请配置至少一组有效骰子');

    const bonus = input.bonus || 0;
    const result = rollDiceGroups(groups, bonus);

    const formula = result.parts.map(p => `${p.group.count}D${p.group.sides}`).join('+');
    const process = result.parts.flatMap(p => p.rolls).join('+');
    const bonusStr = bonus !== 0 ? `${bonus > 0 ? '+' : ''}${bonus}` : '';
    const detail = `${formula}${bonusStr} = ${process}${bonusStr} = ${result.total}`;
    const label = input.label?.trim() || '自由掷骰';
    const groupPayload = input.groupId
      ? { group_id: input.groupId, group_name: input.groupName ?? null }
      : null;

    if (input.hidden) {
      // 真实行 id 由本地生成：hidden 行 PL 无法回读（SELECT 策略仅 KP 可见）
      const realId = crypto.randomUUID();
      await roomService.insertHiddenDiceLog(realId, {
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'hidden',
        label,
        roll: result.total,
        target: null,
        level: detail,
        payload: groupPayload,
      });
      await roomService.insertDiceLog({
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'custom',
        label: input.publicPurpose ? label : '暗骰',
        roll: null,
        target: null,
        level: '？？？',
        payload: {
          companion_for: realId,
          hidden: true,
          public_purpose: input.publicPurpose ? label : null,
          ...(groupPayload ?? {}),
        },
      });
    } else {
      await roomService.insertDiceLog({
        room_id: room.id,
        user_id: userId,
        character_id: input.characterId ?? null,
        char_name: input.charName ?? null,
        msg_type: 'custom',
        label,
        roll: result.total,
        target: null,
        level: detail,
        payload: groupPayload,
      });
    }
  }, [userId]);

  // 向当前房间频道广播任意事件（用于 postgres_changes 因 RLS 丢事件的场景，
  // 如怪物 visible true→false 后该行离开 PL 的可见集合）
  const broadcastToRoom = useCallback(async (event: string, payload: Record<string, any> = {}): Promise<void> => {
    if (!channelRef.current) throw new Error('当前不在房间中');
    await channelRef.current.send({ type: 'broadcast', event, payload });
  }, []);

  // ---------- 战斗轮 ----------
  const startCombat = useCallback(async (input: {
    roomId: string;
    createdBy: string;
    scopeGroupId: string | null;
    turnOrder: Combatant[];
  }): Promise<CombatSession> => {
    const session = await roomService.startCombat(input);
    setCombatSessions(prev => [
      session,
      ...prev.filter(s => !(s.room_id === session.room_id && s.scope_group_id === session.scope_group_id && s.status === 'active')),
    ]);
    return session;
  }, []);

  const updateCombat = useCallback(async (
    sessionId: string,
    patch: Partial<Pick<CombatSession, 'status' | 'phase' | 'round' | 'turn_order' | 'current_index' | 'pending'>>
  ): Promise<CombatSession> => {
    const session = await roomService.updateCombatSession(sessionId, patch);
    setCombatSessions(prev => prev.map(s => (s.id === sessionId ? session : s)));
    return session;
  }, []);

  const endCombat = useCallback(async (sessionId: string): Promise<void> => {
    await roomService.endCombatSession(sessionId);
    setCombatSessions(prev => prev.map(s => (
      s.id === sessionId ? { ...s, status: 'ended' as const, pending: null } : s
    )));
  }, []);

  const applyCombatDamage = useCallback(async (
    sessionId: string,
    cid: string,
    amount: number
  ): Promise<Combatant[]> => {
    const order = await roomService.applyCombatDamage(sessionId, cid, amount);
    setCombatSessions(prev => prev.map(s => (
      s.id === sessionId ? { ...s, turn_order: order } : s
    )));
    return order;
  }, []);

  // 战斗状态机：治疗 / 体质检定 / 状态设定 / 附加效果 / 回合结算
  const syncCombatOrder = useCallback((sessionId: string, order: Combatant[]) => {
    setCombatSessions(prev => prev.map(s => (
      s.id === sessionId ? { ...s, turn_order: order } : s
    )));
  }, []);

  const healCombatant = useCallback(async (sessionId: string, cid: string, amount: number) => {
    const order = await roomService.applyCombatHeal(sessionId, cid, amount);
    syncCombatOrder(sessionId, order);
    return order;
  }, [syncCombatOrder]);

  const resolveCombatCon = useCallback(async (sessionId: string, cid: string, success: boolean) => {
    const order = await roomService.resolveCombatCon(sessionId, cid, success);
    syncCombatOrder(sessionId, order);
    return order;
  }, [syncCombatOrder]);

  const setCombatStatus = useCallback(async (sessionId: string, cid: string, status: string, majorWound: boolean) => {
    const order = await roomService.setCombatStatus(sessionId, cid, status, majorWound);
    syncCombatOrder(sessionId, order);
    return order;
  }, [syncCombatOrder]);

  const addCombatEffects = useCallback(async (
    sessionId: string,
    cid: string,
    effects: { type: 'dot' | 'stun'; rounds: number; damage?: { count: number; sides: number; bonus?: number }[] }[]
  ) => {
    const order = await roomService.addCombatEffects(sessionId, cid, effects);
    syncCombatOrder(sessionId, order);
    return order;
  }, [syncCombatOrder]);

  const tickCombatEffects = useCallback(async (
    sessionId: string,
    damages: { cid: string; amount: number }[]
  ) => {
    const order = await roomService.tickCombatEffects(sessionId, damages);
    syncCombatOrder(sessionId, order);
    return order;
  }, [syncCombatOrder]);

  const loadRoom = useCallback(async (roomId: string): Promise<void> => {
    console.log('[loadRoom] 开始加载房间:', roomId);
    setLoading(true);
    setError(null);
    try {
      const room = await roomService.getRoom(roomId);
      console.log('[loadRoom] 房间数据:', { id: room?.id, status: room?.status, members: room?.members?.length });
      if (room) {
        const isRoomCreator = room.creator_id === userId;

        if (isRoomCreator && room.status === 'paused') {
          // KP 进入暂停房间：自动解除暂停，房间恢复 active
          await roomService.resumeRoomByKP(roomId);
          room.status = 'active';
          console.log('[loadRoom] KP 进入，房间已自动恢复');
        }

        // 若我是暂离成员且房间已恢复（active），进入时自动恢复为 active（保留原角色卡）
        const myMember = room.members.find(m => m.user_id === userId);
        if (myMember && myMember.status === 'detached' && room.status === 'active') {
          await roomService.resumeRoom(roomId, userId);
          myMember.status = 'active';
          myMember.left_at = null;
        }
        setCurrentRoom(room);
        await setupRoomChannel(roomId);
        console.log('[loadRoom] channel 设置完成');

        // 拉取历史掷骰 / 消息日志（订阅建立后再拉，避免漏掉订阅前的瞬间插入；按 id 去重合并）
        try {
          const history = await roomService.getDiceLogs(roomId);
          setDiceLogs(prev => {
            const map = new Map(prev.map(l => [l.id, l]));
            history.forEach(l => map.set(l.id, l));
            return Array.from(map.values()).sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            );
          });
        } catch (logErr) {
          console.error('[loadRoom] 加载掷骰日志失败:', logErr);
        }

        // 拉取战斗会话（RLS 只返回本人可见的公屏 / 密聊战斗）
        try {
          const sessions = await roomService.getCombatSessions(roomId);
          setCombatSessions(sessions);
        } catch (combatErr) {
          console.error('[loadRoom] 加载战斗会话失败:', combatErr);
          setCombatSessions([]);
        }

        // 拉取房间级角色运行时状态（战斗后的 HP 等长期保留）
        try {
          const states = await roomService.getRoomCharacterStates(roomId);
          setRoomCharacterStates(Object.fromEntries(states.map(s => [s.cid, s])));
        } catch (stateErr) {
          console.error('[loadRoom] 加载角色运行时状态失败:', stateErr);
          setRoomCharacterStates({});
        }
      } else {
        setError('房间不存在');
      }
      setLoading(false);
    } catch (err: any) {
      console.error('[loadRoom] 加载失败:', err);
      setError(err.message || '加载房间失败');
      setLoading(false);
      throw err;
    }
  }, [setupRoomChannel]);

  const createRoom = useCallback(async (input: CreateRoomInput): Promise<Room> => {
    setLoading(true);
    setError(null);
    try {
      const room = await roomService.createRoom(userId, input);
      setLoading(false);
      return room;
    } catch (err: any) {
      setError(err.message || '创建房间失败');
      setLoading(false);
      throw err;
    }
  }, [userId]);

  const joinRoom = useCallback(async (roomCode: string, characterId: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const room = await roomService.joinRoom(userId, { room_code: roomCode, character_id: characterId });
      await loadRoom(room.id);
      // 广播兜底：确保其他客户端立即重新拉取（含角色绑定/可见性），不依赖 postgres_changes 是否到达
      await broadcastToRoom('room_update', { joinedUserId: userId }).catch(err => {
        console.warn('[joinRoom] 广播失败（不影响加入）:', err);
      });
    } catch (err: any) {
      setError(err.message || '加入房间失败');
      setLoading(false);
      throw err;
    }
  }, [userId, loadRoom, broadcastToRoom]);

  const leaveRoom = useCallback(async (removeOthers = false): Promise<void> => {
    if (!currentRoom) {
      console.log('[leaveRoom] currentRoom 为 null，跳过');
      return;
    }
    console.log('[leaveRoom] 开始执行:', { roomId: currentRoom.id, userId, removeOthers });
    setLoading(true);
    setError(null);
    try {
      // 更新数据库
      await roomService.leaveRoom(currentRoom.id, userId, removeOthers);
      console.log('[leaveRoom] DB 更新完成');

      // 发送广播通知其他客户端
      if (channelRef.current) {
        console.log('[leaveRoom] 发送广播，channel status:', channelStatusRef.current);
        if (removeOthers) {
          await channelRef.current.send({
            type: 'broadcast',
            event: 'member_removed',
            payload: { removedUserIds: ['all'] }
          });
          console.log('[leaveRoom] 已广播 member_removed (all)');
        } else {
          await channelRef.current.send({
            type: 'broadcast',
            event: 'room_update',
            payload: { removedUserId: userId }
          });
          console.log('[leaveRoom] 已广播 room_update (PL 退出)');
        }
      } else {
        console.warn('[leaveRoom] channel 不存在，无法广播');
      }

      // 广播发送完成后，再清空本地状态
      setCurrentRoom(null);
      currentRoomRef.current = null;
      setDiceLogs([]);
      setCombatSessions([]);
      setRoomCharacterStates({});
      console.log('[leaveRoom] 本地状态已清空');

      setLoading(false);
    } catch (err: any) {
      console.error('[leaveRoom] 失败:', err);
      setError(err.message || '离开房间失败');
      setLoading(false);
      throw err;
    }
  }, [currentRoom, userId]);

  const detachFromRoom = useCallback(async (): Promise<void> => {
    if (!currentRoom) return;
    setLoading(true);
    setError(null);
    try {
      await roomService.detachFromRoom(currentRoom.id, userId);
      if (channelRef.current) {
        await channelRef.current.send({
          type: 'broadcast',
          event: 'room_update',
          payload: { detachedUserId: userId }
        });
      }
      setCurrentRoom(null);
      currentRoomRef.current = null;
      setDiceLogs([]);
      setCombatSessions([]);
      setRoomCharacterStates({});
      setLoading(false);
    } catch (err: any) {
      setError(err.message || '暂离房间失败');
      setLoading(false);
      throw err;
    }
  }, [currentRoom, userId]);

  const pauseRoom = useCallback(async (): Promise<void> => {
    if (!currentRoom) return;
    setLoading(true);
    setError(null);
    try {
      await roomService.pauseRoom(currentRoom.id);
      if (channelRef.current) {
        // 暂停房间：广播 room_paused（不是 member_removed，PL 应看到"房间已暂停"而非"被移除"）
        await channelRef.current.send({
          type: 'broadcast',
          event: 'room_paused',
          payload: {}
        });
      }
      setCurrentRoom(prev => prev ? { ...prev, status: 'paused' } : null);
      setLoading(false);
    } catch (err: any) {
      setError(err.message || '暂停房间失败');
      setLoading(false);
      throw err;
    }
  }, [currentRoom]);

  const resumeRoomByKP = useCallback(async (): Promise<void> => {
    if (!currentRoom) return;
    setLoading(true);
    setError(null);
    try {
      await roomService.resumeRoomByKP(currentRoom.id);
      setCurrentRoom(prev => prev ? { ...prev, status: 'active' } : null);
      setLoading(false);
    } catch (err: any) {
      setError(err.message || '恢复房间失败');
      setLoading(false);
      throw err;
    }
  }, [currentRoom]);

  // KP 修改房间名：更新数据库后本地即时改名，并广播 room_update 让房内 PL 重新拉取
  const renameRoom = useCallback(async (name: string): Promise<void> => {
    const room = currentRoomRef.current;
    if (!room) return;
    const trimmed = name.trim();
    if (!trimmed) throw new Error('房间名称不能为空');
    if (trimmed.length > 30) throw new Error('房间名称不能超过30个字');

    setError(null);
    try {
      await roomService.renameRoom(room.id, trimmed);
      setCurrentRoom(prev => prev ? { ...prev, name: trimmed } : null);
      // 房内 PL 不订阅 rooms 表变更，通过广播触发其 getRoom 刷新
      await broadcastRoomUpdate(room.id);
    } catch (err: any) {
      setError(err.message || '房间名更新失败');
      throw err;
    }
  }, [broadcastRoomUpdate]);

  // KP 切换房间背景图：更新 rooms 表后本地即时生效；PL 端通过 rooms 实时订阅同步
  const setRoomBackground = useCallback(async (
    roomId: string,
    url: string | null,
    note: string | null
  ): Promise<void> => {
    await roomService.setRoomBackground(roomId, url, note);
    setCurrentRoom(prev => (
      prev && prev.id === roomId ? { ...prev, background_url: url, background_note: note } : prev
    ));
  }, []);

  const deleteRoom = useCallback(async (): Promise<void> => {
    if (!currentRoom) return;
    setLoading(true);
    setError(null);
    try {
      if (channelRef.current) {
        await channelRef.current.send({
          type: 'broadcast',
          event: 'member_removed',
          payload: { removedUserIds: ['all'] }
        });
      }
      await roomService.deleteRoom(currentRoom.id);
      setCurrentRoom(null);
      currentRoomRef.current = null;
      setDiceLogs([]);
      setCombatSessions([]);
      setRoomCharacterStates({});
      setLoading(false);
    } catch (err: any) {
      setError(err.message || '删除房间失败');
      setLoading(false);
      throw err;
    }
  }, [currentRoom]);

  const clearRoom = useCallback(() => {
    if (channelRef.current) {
      channelRef.current.unsubscribe();
      channelRef.current = null;
    }
    setCurrentRoom(null);
    currentRoomRef.current = null;
    setDiceLogs([]);
  }, []);

  // 大厅实时订阅：监听 rooms 表 UPDATE（如 KP 进入暂停房间后自动恢复 active），
  // 房间状态一变就递增 lobbyRefreshKey，驱动房间历史自动刷新，无需 PL 手动刷新页面
  useEffect(() => {
    if (!userId) return;

    const lobbyChannel = supabase.channel(`lobby-rooms-${userId}`);

    lobbyChannel.on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'rooms' },
      (payload) => {
        const newRow = (payload as any).new;
        const oldRow = (payload as any).old;
        console.log('[lobby-realtime] rooms UPDATE:', {
          roomId: newRow?.id,
          oldStatus: oldRow?.status,
          newStatus: newRow?.status,
          oldName: oldRow?.name,
          newName: newRow?.name,
        });

        // 房间状态（active/paused）或房间名变化时刷新大厅列表（如 KP 改名）
        if (newRow?.status !== oldRow?.status || newRow?.name !== oldRow?.name) {
          setLobbyRefreshKey(k => k + 1);
        }
      }
    );

    // 监听自己的成员记录变化（如 KP 在自己暂离期间将其移除：status → removed）
    // RLS 只放行本人可见的成员行，再在此按 user_id 精确过滤，确保只响应自己的变更
    lobbyChannel.on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'room_members' },
      (payload) => {
        const newRow = (payload as any).new;
        const oldRow = (payload as any).old;
        if (newRow?.user_id !== userId) return;

        console.log('[lobby-realtime] room_members UPDATE:', {
          roomId: newRow?.room_id,
          oldStatus: oldRow?.status,
          newStatus: newRow?.status,
        });

        // 状态变化即刷新历史（被移除时房间卡片应实时消失，无需手动刷新）
        if (newRow?.status !== oldRow?.status) {
          setLobbyRefreshKey(k => k + 1);
        }
      }
    );

    lobbyChannel.subscribe((status) => {
      console.log('[lobby-realtime] 订阅状态:', status);
    });

    return () => {
      lobbyChannel.unsubscribe();
    };
  }, [userId]);

  const getCreatedRooms = useCallback(async (): Promise<RoomListItem[]> => {
    return await roomService.getUserCreatedRooms(userId);
  }, [userId]);

  const getJoinedRooms = useCallback(async (): Promise<RoomListItem[]> => {
    return await roomService.getUserJoinedRooms(userId);
  }, [userId]);

  useEffect(() => {
    return () => {
      if (channelRef.current) {
        channelRef.current.unsubscribe();
      }
    };
  }, []);

  const value: RoomContextType = {
    currentRoom,
    loading,
    error,
    createRoom,
    joinRoom,
    leaveRoom,
    detachFromRoom,
    resumeRoom: async () => {},
    pauseRoom,
    resumeRoomByKP,
    renameRoom,
    setRoomBackground,
    deleteRoom,
    loadRoom,
    clearRoom,
    getCreatedRooms,
    getJoinedRooms,
    broadcastMemberRemoved,
    broadcastRoomUpdate,
    lobbyRefreshKey,
    diceLogs,
    performCheck,
    performCustomRoll,
    sendCheckRequest,
    broadcastToRoom,
    combatSessions,
    roomCharacterStates,
    startCombat,
    updateCombat,
    endCombat,
    applyCombatDamage,
    healCombatant,
    resolveCombatCon,
    setCombatStatus,
    addCombatEffects,
    tickCombatEffects,
  };

  return <RoomContext.Provider value={value}>{children}</RoomContext.Provider>;
}

export function useRoom(): RoomContextType {
  const context = useContext(RoomContext);
  if (!context) {
    throw new Error('useRoom must be used within a RoomProvider');
  }
  return context;
}
