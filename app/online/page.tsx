"use client";
import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { supabase } from '../lib/supabase';
import { DEFAULT_AVATAR } from '../lib/constants';
import CharacterManager from './modules/CharacterManager';
import AvatarCropper from './modules/AvatarCropper';
import { RoomProvider, useRoom } from './modules/RoomContext';
import RoomView from './modules/RoomView';
import { CreateRoomModal } from './modules/CreateRoomModal';
import { JoinRoomModal } from './modules/JoinRoomModal';
import { RoomHistorySection } from './modules/RoomHistorySection';
import ThemeToggle from '../components/ThemeToggle';

function OnlinePageContent() {
  const router = useRouter();
  const [userId, setUserId] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);

  const { currentRoom, clearRoom, loadRoom } = useRoom();

  // 房间状态
  const [view, setView] = useState<'lobby' | 'room' | 'characters'|'simulation'>(() => {
    if (typeof window !== 'undefined') {
      const savedRoomId = localStorage.getItem('currentRoomId');
      return savedRoomId ? 'room' : 'lobby';
    }
    return 'lobby';
  });
  const [joinCode, setJoinCode] = useState('');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);

  // 个人信息
  const [displayName, setDisplayName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [avatarCacheKey, setAvatarCacheKey] = useState(0);
  const [onlineCount, setOnlineCount] = useState(0);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const [showProfile, setShowProfile] = useState(false);
  const [editName, setEditName] = useState('');
  const [editAvatarFile, setEditAvatarFile] = useState<File | null>(null);
  const [editAvatarPreview, setEditAvatarPreview] = useState('');
  const [cropperSrc, setCropperSrc] = useState<string | null>(null);
  const [croppedAvatar, setCroppedAvatar] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 登录检查 + 加载个人信息
  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) {
        router.push('/online/auth');
        return;
      }
      const uid = session.user.id;
      setUserId(uid);

      const { data: profile } = await supabase
        .from('profiles')
        .select('display_name, avatar_url')
        .eq('id', uid)
        .single();

      if (profile) {
        const name = profile.display_name || session.user.email || '调查员';
        setDisplayName(name);
        setAvatarUrl(profile.avatar_url || DEFAULT_AVATAR);
        localStorage.setItem('fish_display_name', name);
      } else {
        const name = session.user.email || '调查员';
        setDisplayName(name);
        localStorage.setItem('fish_display_name', name);
      }
      setChecking(false);
    }).catch(() => {
      // 鉴权检查异常也跳转登录页，避免永久卡 LOADING
      router.push('/online/auth');
    });
  }, [router]);

  // 在线人数追踪 (Realtime Presence)
  useEffect(() => {
    if (!userId) return;

    const channel = supabase.channel('online-users', {
      config: {
        presence: {
          key: 'online',
        },
      },
    });
    channelRef.current = channel;

    const getPresenceCount = () => {
      const state = channel.presence.state as Record<string, unknown[]>;
      return Object.values(state).reduce((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0);
    };

    channel
      .on('presence', { event: 'sync' }, () => setOnlineCount(getPresenceCount()))
      .on('presence', { event: 'join' }, () => setOnlineCount(getPresenceCount()))
      .on('presence', { event: 'leave' }, () => setOnlineCount(getPresenceCount()))
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          await channel.track({ user_id: userId });
          setOnlineCount(getPresenceCount());
        }
      });

    return () => {
      channel.untrack();
      channel.unsubscribe();
      channelRef.current = null;
    };
  }, [userId]);

  // 创建房间（KP）
  const handleCreateRoom = () => {
    setShowCreateModal(true);
  };

  // 加入房间
  const handleJoinRoom = () => {
    if (joinCode.length !== 4) {
      toast.error("请输入4位房间号");
      return;
    }
    setShowJoinModal(true);
  };

  // 离开房间
  const handleLeaveRoom = () => {
    clearRoom();
    setView('lobby');
    setJoinCode('');
    setHistoryRefreshKey(prev => prev + 1);
    localStorage.removeItem('currentRoomId');
  };

  // 进入房间（支持从历史记录进入，needJoin 表示需要重新选择角色）
  const handleEnterRoom = (info?: { roomId?: string; roomCode?: string; needJoin?: boolean }) => {
    if (info?.needJoin) {
      setJoinCode(info.roomCode || '');
      setShowJoinModal(true);
    } else {
      // 优先使用 currentRoom（如果已通过 loadRoom 加载），否则使用 info 中的 roomId
      const roomId = currentRoom?.id || info?.roomId;
      if (roomId) {
        localStorage.setItem('currentRoomId', roomId);
      }
      setView('room');
    }
  };

  // 恢复上次的房间
  useEffect(() => {
    if (checking) return;
    if (view === 'room' && !currentRoom && userId) {
      const savedRoomId = localStorage.getItem('currentRoomId');
      if (savedRoomId) {
        loadRoom(savedRoomId).then(() => {
          setView('room');
        }).catch(() => {
          setView('lobby');
          localStorage.removeItem('currentRoomId');
        });
      } else {
        setView('lobby');
      }
    }
  }, [view, currentRoom, userId, checking, loadRoom]);

  // 退出登录
  const handleLogout = async () => {
    await supabase.auth.signOut();
    router.push('/online/auth');
  };

  // 打开个人信息弹窗
  const handleOpenProfile = () => {
    setEditName(displayName);
    const cacheBusted = avatarUrl
      ? `${avatarUrl}${avatarUrl.includes('?') ? '&' : '?'}v=${Date.now()}`
      : '';
    setEditAvatarPreview(cacheBusted);
    setEditAvatarFile(null);
    setCroppedAvatar(null);
    setShowProfile(true);
  };

  // 头像上传处理（本地预览）
  const handleAvatarChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast.error("头像图片不能超过5MB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setCropperSrc(reader.result as string);
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleCropperConfirm = (croppedDataUrl: string) => {
    setCroppedAvatar(croppedDataUrl);
    setEditAvatarPreview(croppedDataUrl);
    setCropperSrc(null);
  };

  // 保存个人信息
  const handleSaveProfile = async () => {
    if (!editName.trim()) {
      toast.error("用户名不能为空");
      return;
    }
    if (!userId) return;
    setSavingProfile(true);
    try {
      const { error: nameError } = await supabase
        .from('profiles')
        .update({ display_name: editName.trim() })
        .eq('id', userId);

      if (nameError) {
        if (nameError.message.includes('duplicate')) {
          toast.error("该用户名已被使用");
        } else {
          toast.error(nameError.message);
        }
        setSavingProfile(false);
        return;
      }

      if (croppedAvatar) {
        const base64Response = await fetch(croppedAvatar);
        const blob = await base64Response.blob();
        const fileExt = 'png';
        const filePath = `${userId}/avatar.${fileExt}`;

        const { error: uploadError } = await supabase.storage
          .from('avatars')
          .upload(filePath, blob, { upsert: true });

        if (uploadError) {
          toast.error("头像上传失败");
          setSavingProfile(false);
          return;
        }

        const { data: urlData } = supabase.storage
          .from('avatars')
          .getPublicUrl(filePath);

        await supabase
          .from('profiles')
          .update({ avatar_url: urlData.publicUrl })
          .eq('id', userId);

        setAvatarUrl(urlData.publicUrl);
        setAvatarCacheKey(Date.now());
      }

      setDisplayName(editName.trim());
      localStorage.setItem('fish_display_name', editName.trim());
      toast.success("个人信息已更新");
      setShowProfile(false);
    } catch {
      toast.error("更新失败");
    }
    setSavingProfile(false);
  };

  // 加载中
  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-900">
        <div className="text-cyan-400 animate-pulse text-sm tracking-widest">LOADING...</div>
      </div>
    );
  }

  // 用户名 + 头像按钮
  const UserBadge = ({ dark }: { dark?: boolean }) => (
    <button
      onClick={handleOpenProfile}
      className={`flex items-center gap-2 px-2 py-1 rounded-lg transition ${
        dark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'
      }`}
    >
      {avatarUrl ? (
        <img src={`${avatarUrl}${avatarUrl.includes('?') ? '&' : '?'}v=${avatarCacheKey}`} alt="头像" className="w-7 h-7 rounded-full object-cover" />
      ) : (
        <img src={DEFAULT_AVATAR} alt="头像" className="w-7 h-7 rounded-full object-cover" />
      )}
      <span className={`text-sm ${dark ? 'text-slate-300' : 'text-slate-600'}`}>{displayName}</span>
    </button>
  );

  // 在线人数徽章
  const OnlineBadge = () => (
    <div className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800 border border-slate-700">
      <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
      <span className="text-xs text-slate-400">{Math.max(onlineCount, 1)}</span>
    </div>
  );

  // ===================== 大厅视图 =====================
  if (view === 'lobby') {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex flex-col">
        <header className="flex justify-between items-center px-6 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <span className="text-2xl">🐟</span>
            <span className="font-bold text-lg">鱼骰 <span className="text-cyan-400 text-xs font-normal">联机版</span></span>
          </div>
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <OnlineBadge />
            <UserBadge dark />
          </div>
        </header>

        <div className="flex-1 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl space-y-6">
            <div className="text-center">
              <h1 className="text-3xl font-bold mb-2">调查员大厅</h1>
              <p className="text-slate-500 text-xl">调查员{displayName}已接入系统。</p>
              <div className="flex items-center justify-center gap-2 mt-2">
                <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                <span className="text-sm text-slate-400">目前共有 {Math.max(onlineCount, 1)} 位调查员在线。</span>
              </div>
            </div>

            {/* 第一行：角色管理 + 战斗模拟 */}
            <div className="grid grid-cols-2 gap-10">
              <div className="bg-slate-800 rounded-2xl p-8 border border-slate-700 hover:border-cyan-800 transition flex flex-col">
                <h2 className="font-bold mb-2 flex items-center gap-2 text-lg">
                  <span className="text-2xl">📚</span> 角色管理
                </h2>
                <p className="text-slate-400 text-sm mb-6 leading-relaxed flex-1">创建和管理你的 PC、NPC 和怪物，数据跟随账号保存</p>
                <button
                  onClick={() => setView('characters')}
                  className="w-full py-3 bg-slate-700 hover:bg-cyan-600 rounded-xl font-bold transition active:scale-[0.98]"
                >
                  进入角色管理
                </button>
              </div>

              <div className="bg-slate-800 rounded-2xl p-8 border border-slate-700 hover:border-cyan-800 transition flex flex-col">
                <h2 className="font-bold mb-2 flex items-center gap-2 text-lg">
                  <span className="text-2xl">⚔️</span> 战斗模拟
                </h2>
                <p className="text-slate-400 text-sm mb-6 leading-relaxed flex-1">战斗自动模拟系统</p>
                <button
                  onClick={() => setView('simulation')}
                  className="w-full py-3 bg-slate-700 hover:bg-cyan-600 rounded-xl font-bold transition active:scale-[0.98]"
                >
                  进入战斗模拟
                </button>
              </div>
            </div>

            {/* 第二行：创建房间 + 加入房间 */}
            <div className="grid grid-cols-2 gap-10">
              <div className="bg-slate-800 rounded-2xl p-8 border border-slate-700 hover:border-cyan-800 transition flex flex-col">
                <h2 className="font-bold mb-2 flex items-center gap-2 text-lg">
                  <span className="text-2xl">🎭</span> 创建房间
                </h2>
                <p className="text-slate-400 text-sm mb-6 leading-relaxed flex-1">作为 KP 创建新房间，自定义房间名，获得4位房间号分享给玩家</p>
                <button
                  onClick={handleCreateRoom}
                  className="w-full py-3 bg-cyan-600 hover:bg-cyan-500 rounded-xl font-bold transition active:scale-[0.98] shadow-lg shadow-cyan-900/30"
                >
                  创建新房间
                </button>
              </div>

              <div className="bg-slate-800 rounded-2xl p-8 border border-slate-700 hover:border-cyan-800 transition flex flex-col">
                <h2 className="font-bold mb-2 flex items-center gap-2 text-lg">
                  <span className="text-2xl">🚪</span> 加入房间
                </h2>
                <p className="text-slate-400 text-sm mb-6 leading-relaxed flex-1">输入 KP 分享的4位房间号</p>
                <div className="flex gap-2 items-center">
                  <input
                    type="text"
                    maxLength={4}
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, ''))}
                    onKeyDown={(e) => e.key === 'Enter' && handleJoinRoom()}
                    className="w-24 p-2.5 text-center text-xl font-bold tracking-[0.3em] bg-slate-900 border border-slate-700 rounded-xl outline-none focus:border-cyan-500 transition"
                    placeholder="0000"
                  />
                  <button
                    onClick={handleJoinRoom}
                    disabled={joinCode.length !== 4}
                    className="flex-1 py-3 bg-slate-700 hover:bg-cyan-600 disabled:opacity-30 disabled:cursor-not-allowed rounded-xl font-bold transition whitespace-nowrap"
                  >
                    加入
                  </button>
                </div>
              </div>
            </div>

            {/* 房间历史 */}
            <div className="bg-slate-800 rounded-2xl border border-slate-700 p-6">
              <h2 className="font-bold mb-4 flex items-center gap-2 text-lg">
                <span className="text-xl">📋</span> 我的房间
              </h2>
              <RoomHistorySection userId={userId!} displayName={displayName} onRoomEnter={handleEnterRoom} refreshKey={historyRefreshKey} />
            </div>
          </div>
        </div>

        {showProfile && (
          <ProfileModal
            editName={editName}
            setEditName={setEditName}
            editAvatarPreview={editAvatarPreview}
            handleAvatarChange={handleAvatarChange}
            fileInputRef={fileInputRef}
            handleSave={handleSaveProfile}
            handleClose={() => setShowProfile(false)}
            handleLogout={handleLogout}
            saving={savingProfile}
          />
        )}

        {cropperSrc && (
          <AvatarCropper
            src={cropperSrc}
            onConfirm={handleCropperConfirm}
            onCancel={() => setCropperSrc(null)}
            size={256}
          />
        )}

        <CreateRoomModal
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onRoomCreated={() => handleEnterRoom()}
          userId={userId!}
        />

        <JoinRoomModal
          isOpen={showJoinModal}
          roomCode={joinCode}
          onClose={() => {
            setShowJoinModal(false);
            setJoinCode('');
          }}
          onRoomEnter={() => handleEnterRoom()}
        />
      </div>
    );
  }

  // ===================== 开发中占位视图 =====================
  const DevelopingView = ({ title, onBack }: { title: string; onBack: () => void }) => (
    <div className="min-h-screen bg-slate-900 text-white font-sans flex flex-col">
      <header className="flex justify-between items-center px-6 py-4 border-b border-slate-800 sticky top-0 z-10">
        <div className="flex items-center gap-4">
          <button
            onClick={onBack}
            className="text-slate-400 hover:text-cyan-400 text-sm font-bold transition"
          >
            ← 返回大厅
          </button>
          <div className="h-4 w-px bg-slate-700" />
          <span className="font-bold text-lg">{title}</span>
        </div>
        <div className="flex items-center gap-3">
          <ThemeToggle />
          <OnlineBadge />
          <UserBadge dark />
        </div>
      </header>
      <div className="flex-1 flex items-center justify-center p-4">
        <div className="text-center">
          <div className="text-6xl mb-4">🔧</div>
          <h2 className="text-2xl font-bold text-slate-300 mb-2">开发中</h2>
          <p className="text-slate-500">此功能正在紧锣密鼓地开发中，敬请期待。</p>
        </div>
      </div>
      {showProfile && (
        <ProfileModal
          editName={editName}
          setEditName={setEditName}
          editAvatarPreview={editAvatarPreview}
          handleAvatarChange={handleAvatarChange}
          fileInputRef={fileInputRef}
          handleSave={handleSaveProfile}
          handleClose={() => setShowProfile(false)}
          handleLogout={handleLogout}
          saving={savingProfile}
        />
      )}
      {cropperSrc && (
        <AvatarCropper
          src={cropperSrc}
          onConfirm={handleCropperConfirm}
          onCancel={() => setCropperSrc(null)}
          size={256}
        />
      )}
    </div>
  );

  // ===================== 角色管理视图 =====================
  if (view === 'characters') {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex flex-col">
        <header className="flex justify-between items-center px-6 py-4 border-b border-slate-800 sticky top-0 z-20 bg-slate-900">
          <div className="flex items-center gap-4">
            <button
              onClick={() => setView('lobby')}
              className="text-slate-400 hover:text-cyan-400 text-sm font-bold transition"
            >
              ← 返回大厅
            </button>
            <div className="h-4 w-px bg-slate-700" />
            <span className="font-bold text-lg">📚 角色管理</span>
          </div>
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <OnlineBadge />
            <UserBadge dark />
          </div>
        </header>
        <div className="flex-1 overflow-hidden">
          {userId && <CharacterManager userId={userId} />}
        </div>
        {showProfile && (
          <ProfileModal
            editName={editName}
            setEditName={setEditName}
            editAvatarPreview={editAvatarPreview}
            handleAvatarChange={handleAvatarChange}
            fileInputRef={fileInputRef}
            handleSave={handleSaveProfile}
            handleClose={() => setShowProfile(false)}
            handleLogout={handleLogout}
            saving={savingProfile}
          />
        )}
        {cropperSrc && (
          <AvatarCropper
            src={cropperSrc}
            onConfirm={handleCropperConfirm}
            onCancel={() => setCropperSrc(null)}
            size={256}
          />
        )}
      </div>
    );
  }

  // ===================== 战斗模拟视图 =====================
  if (view === 'simulation') {
    return <DevelopingView title="⚔️ 战斗模拟" onBack={() => setView('lobby')} />;
  }

  // ===================== 房间视图 =====================
  if (view === 'room') {
    return (
      <RoomView
        userId={userId!}
        displayName={displayName}
        avatarUrl={avatarUrl}
        onBackToLobby={handleLeaveRoom}
      />
    );
  }

  return null;
}

// ===================== 主页面组件 =====================
export default function OnlinePage() {
  const router = useRouter();
  const [userId, setUserId] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);
  // 记录本标签首次恢复的账号，用于检测“同浏览器登录另一个账号”的情况
  const initialUidRef = useRef<string | null>(null);
  const accountConflictNotifiedRef = useRef(false);

  useEffect(() => {
    let mounted = true;

    const redirectToAuth = () => {
      if (mounted) setAuthReady(true); // 防止跳转失败时永久卡 LOADING
      router.replace('/online/auth');
    };

    // 鉴权状态变化：退出 → 回登录页；账号被其它标签切换 → 明确提示而非静默混乱
    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        redirectToAuth();
        return;
      }
      if (
        (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') &&
        session &&
        initialUidRef.current &&
        session.user.id !== initialUidRef.current &&
        !accountConflictNotifiedRef.current
      ) {
        accountConflictNotifiedRef.current = true;
        toast.error('检测到同一浏览器登录了另一个账号。多账号同时使用请开隐身窗口或使用不同浏览器，否则数据会互相干扰。');
      }
    });

    supabase.auth
      .getSession()
      .then(({ data: { session } }) => {
        if (!mounted) return;
        if (!session) {
          // 未登录：必须在外层直接跳转（内层组件仅在登录后才渲染，否则会永久卡 LOADING）
          redirectToAuth();
          return;
        }
        initialUidRef.current = session.user.id;
        setUserId(session.user.id);
        setAuthReady(true);
      })
      .catch(() => {
        if (mounted) redirectToAuth();
      });

    return () => {
      mounted = false;
      authListener.subscription.unsubscribe();
    };
  }, [router]);

  // 鉴权检查完成前显示 LOADING（检查必定会结束：成功进入 或 跳转登录页）
  if (!authReady || !userId) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-900">
        <div className="text-cyan-400 animate-pulse text-sm tracking-widest">LOADING...</div>
      </div>
    );
  }

  return (
    <RoomProvider userId={userId}>
      <OnlinePageContent />
    </RoomProvider>
  );
}

// ===================== 个人信息弹窗组件 =====================
function ProfileModal({
  editName,
  setEditName,
  editAvatarPreview,
  handleAvatarChange,
  fileInputRef,
  handleSave,
  handleClose,
  handleLogout,
  saving,
}: {
  editName: string;
  setEditName: (v: string) => void;
  editAvatarPreview: string;
  handleAvatarChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  handleSave: () => void;
  handleClose: () => void;
  handleLogout: () => void;
  saving: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-sm bg-slate-800 rounded-2xl shadow-2xl border border-slate-700 p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-xl font-bold text-center text-cyan-400 mb-6">个人信息</h2>

        <div className="flex flex-col items-center mb-6">
          <div className="relative w-20 h-20 rounded-full overflow-hidden border-2 border-slate-600 group cursor-pointer"
            onClick={() => fileInputRef.current?.click()}
          >
            {editAvatarPreview ? (
              <img src={editAvatarPreview} alt="头像" className="w-full h-full object-cover" />
            ) : (
              <div className="w-full h-full flex items-center justify-center bg-slate-700 text-2xl font-bold text-cyan-400">
                {editName?.[0] || '?'}
              </div>
            )}
            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition flex items-center justify-center">
              <span className="text-white text-xs">更换</span>
            </div>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={handleAvatarChange}
          />
          <p className="text-xs text-slate-500 mt-2">点击头像更换，最大5MB</p>
        </div>

        <div className="mb-6">
          <label className="block text-sm font-medium mb-1.5 text-slate-300">用户名</label>
          <input
            type="text"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            maxLength={20}
            className="w-full p-3 rounded-xl bg-slate-900 border border-slate-700 focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 outline-none transition-all text-white"
            placeholder="给自己取个名字"
          />
        </div>

        <div className="space-y-3">
          <button
            onClick={handleSave}
            disabled={saving}
            className="w-full py-3 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 active:scale-[0.98] rounded-xl font-bold transition shadow-lg shadow-cyan-900/30"
          >
            {saving ? '保存中...' : '保存修改'}
          </button>
          <button
            onClick={handleLogout}
            className="w-full py-2.5 text-red-400 hover:bg-red-500/10 rounded-xl text-sm font-medium transition"
          >
            退出登录
          </button>
          <button
            onClick={handleClose}
            className="w-full py-2 text-slate-400 hover:text-slate-200 text-sm transition"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
