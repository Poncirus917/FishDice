-- ============================================
-- 鱼骰联机版 Supabase 数据库 Schema
-- 在 Supabase Dashboard → SQL Editor 中执行
-- 执行顺序：整份脚本一次运行，或单独运行"变更脚本"段落
-- ============================================

-- 1. profiles 表（用户个人信息，关联 auth.users）
CREATE TABLE IF NOT EXISTS profiles (
  id UUID REFERENCES auth.users(id) PRIMARY KEY,
  email TEXT,
  display_name TEXT,
  avatar_url TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- display_name 唯一约束（用户名不可重复）
ALTER TABLE profiles DROP CONSTRAINT IF EXISTS unique_display_name;
ALTER TABLE profiles ADD CONSTRAINT unique_display_name UNIQUE (display_name);

-- 2. 注册时自动创建 profile 行（从 user_metadata 取 display_name，email 从 auth.users 同步；默认头像）
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (id, email, display_name, avatar_url)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data->>'display_name', '/default-avatar.png')
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 3. characters 表（角色卡，data 存完整 CharacterState JSON）
CREATE TABLE IF NOT EXISTS characters (
  id BIGSERIAL PRIMARY KEY,
  owner_id UUID REFERENCES auth.users(id) NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_characters_owner ON characters(owner_id);

-- 4. RLS: profiles
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own profile" ON profiles;
CREATE POLICY "Users can view own profile" ON profiles
  FOR SELECT USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own profile" ON profiles;
CREATE POLICY "Users can update own profile" ON profiles
  FOR UPDATE USING (auth.uid() = id);

-- 允许匿名/任何用户通过 email 查询是否已注册（用于注册页失焦检测，只返回count）
DROP POLICY IF EXISTS "Anyone can check email existence" ON profiles;
CREATE POLICY "Anyone can check email existence" ON profiles
  FOR SELECT USING (true);

-- 5. RLS: characters（用户只能 CRUD 自己的角色）
ALTER TABLE characters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own characters" ON characters;
CREATE POLICY "Users can view own characters" ON characters
  FOR SELECT USING (auth.uid() = owner_id);

DROP POLICY IF EXISTS "Users can insert own characters" ON characters;
CREATE POLICY "Users can insert own characters" ON characters
  FOR INSERT WITH CHECK (auth.uid() = owner_id);

DROP POLICY IF EXISTS "Users can update own characters" ON characters;
CREATE POLICY "Users can update own characters" ON characters
  FOR UPDATE USING (auth.uid() = owner_id);

DROP POLICY IF EXISTS "Users can delete own characters" ON characters;
CREATE POLICY "Users can delete own characters" ON characters
  FOR DELETE USING (auth.uid() = owner_id);

-- 6. 头像存储桶（public）
INSERT INTO storage.buckets (id, name, public)
VALUES ('avatars', 'avatars', true)
ON CONFLICT (id) DO NOTHING;

-- 7. Storage RLS: avatars
DROP POLICY IF EXISTS "Anyone can read avatars" ON storage.objects;
CREATE POLICY "Anyone can read avatars" ON storage.objects
  FOR SELECT USING (bucket_id = 'avatars');

DROP POLICY IF EXISTS "Authenticated users can upload avatars" ON storage.objects;
CREATE POLICY "Authenticated users can upload avatars" ON storage.objects
  FOR INSERT TO authenticated WITH CHECK (bucket_id = 'avatars');

DROP POLICY IF EXISTS "Authenticated users can update avatars" ON storage.objects;
CREATE POLICY "Authenticated users can update avatars" ON storage.objects
  FOR UPDATE TO authenticated USING (bucket_id = 'avatars');

DROP POLICY IF EXISTS "Authenticated users can delete avatars" ON storage.objects;
CREATE POLICY "Authenticated users can delete avatars" ON storage.objects
  FOR DELETE TO authenticated USING (bucket_id = 'avatars');

-- ============================================
-- 变更脚本（如果表已经存在，运行以下内容即可）
-- ============================================

-- 给已有的 profiles 表加 email 列
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS email TEXT;

-- 把已有用户的邮箱从 auth.users 同步到 profiles.email
UPDATE profiles
SET email = auth.users.email
FROM auth.users
WHERE profiles.id = auth.users.id
  AND profiles.email IS NULL;

-- 更新触发器（保存 email；注册默认头像为鱼骰默认头像）
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (id, email, display_name, avatar_url)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data->>'display_name', '/default-avatar.png')
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 允许任何人查询 profiles（用于邮箱存在性检测）
DROP POLICY IF EXISTS "Anyone can check email existence" ON profiles;
CREATE POLICY "Anyone can check email existence" ON profiles
  FOR SELECT USING (true);

-- ============================================
-- 8. rooms 表（房间信息）
-- ============================================
CREATE TABLE IF NOT EXISTS rooms (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (char_length(name) <= 30),
  creator_id UUID REFERENCES auth.users(id) NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'deleted')),
  -- PC 角色卡对其他 PL 的分区可见性（创建时由 KP 勾选，默认全可见）
  card_sections JSONB NOT NULL DEFAULT '{"story":true,"possessions":true,"backgrounds":true,"core":true,"skills":true,"weapons":true,"spells":true}',
  enable_push BOOLEAN NOT NULL DEFAULT true,        -- 孤注一掷
  enable_burn_luck BOOLEAN NOT NULL DEFAULT true,  -- 燃烧幸运
  crit_threshold INT NOT NULL DEFAULT 3 CHECK (crit_threshold BETWEEN 1 AND 5),      -- 大成功阈值
  fumble_threshold INT NOT NULL DEFAULT 98 CHECK (fumble_threshold BETWEEN 96 AND 100), -- 大失败阈值
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rooms_creator ON rooms(creator_id);
CREATE INDEX IF NOT EXISTS idx_rooms_status ON rooms(status);
CREATE INDEX IF NOT EXISTS idx_rooms_code ON rooms(room_code);

-- Realtime 要求：UPDATE 事件需完整旧行（改名/暂停后客户端需对比 old/new 的 name、status）
ALTER TABLE rooms REPLICA IDENTITY FULL;

-- 9. room_members 表（房间成员）
CREATE TABLE IF NOT EXISTS room_members (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES rooms(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users(id) NOT NULL,
  character_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('kp', 'pl')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'detached', 'left', 'removed')),
  -- KP 在房间内揭示给其他 PL 的角色卡分区（只增不减）
  revealed_sections JSONB NOT NULL DEFAULT '[]',
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  left_at TIMESTAMPTZ,
  UNIQUE(room_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_room_members_room ON room_members(room_id);
CREATE INDEX IF NOT EXISTS idx_room_members_user ON room_members(user_id);
CREATE INDEX IF NOT EXISTS idx_room_members_status ON room_members(status);

-- 10. RLS: rooms
ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view rooms they're in" ON rooms;
CREATE POLICY "Users can view rooms they're in" ON rooms
  FOR SELECT TO authenticated
  USING (
    auth.uid() = creator_id OR
    auth.uid() IS NOT NULL
  );

DROP POLICY IF EXISTS "Authenticated users can create rooms" ON rooms;
CREATE POLICY "Authenticated users can create rooms" ON rooms
  FOR INSERT TO authenticated WITH CHECK (true);

DROP POLICY IF EXISTS "Creator can update rooms" ON rooms;
CREATE POLICY "Creator can update rooms" ON rooms
  FOR UPDATE TO authenticated
  USING (auth.uid() = creator_id)
  WITH CHECK (auth.uid() = creator_id);

DROP POLICY IF EXISTS "Creator can delete rooms" ON rooms;
CREATE POLICY "Creator can delete rooms" ON rooms
  FOR DELETE TO authenticated
  USING (auth.uid() = creator_id);

-- 11. RLS: room_members
ALTER TABLE room_members ENABLE ROW LEVEL SECURITY;

-- 辅助函数：SECURITY DEFINER 以属主身份执行、绕过 RLS，必须在下面的策略之前定义。
-- 供 room_members 自身及 dice_logs / room_npcs 的策略调用，避免子查询自引用同表导致无限递归。
CREATE OR REPLACE FUNCTION public.is_room_member(p_room_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.room_members
    WHERE room_id = p_room_id AND user_id = p_user_id
  );
$$;

CREATE OR REPLACE FUNCTION public.is_room_creator(p_room_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.rooms
    WHERE id = p_room_id AND creator_id = p_user_id
  );
$$;

DROP POLICY IF EXISTS "Users can view room members" ON room_members;
-- 同房间成员必须能互相看到（否则 PL 只能看到 KP 和自己）。
-- 注意：不能直接在策略中子查询 room_members 自身（RLS 自引用 → 无限递归，条件失效），
-- 必须改用 SECURITY DEFINER 函数 is_room_member / is_room_creator（函数体绕过 RLS）。
CREATE POLICY "Users can view room members" ON room_members
  FOR SELECT USING (
    public.is_room_creator(room_id, auth.uid()) OR
    public.is_room_member(room_id, auth.uid())
  );

DROP POLICY IF EXISTS "Authenticated users can join rooms" ON room_members;
CREATE POLICY "Authenticated users can join rooms" ON room_members
  FOR INSERT TO authenticated WITH CHECK (true);

DROP POLICY IF EXISTS "Users can update their own membership" ON room_members;
CREATE POLICY "Users can update their own membership" ON room_members
  FOR UPDATE USING (
    public.is_room_creator(room_id, auth.uid()) OR
    auth.uid() = user_id
  );

-- ============================================
-- 12. dice_logs 表（房间共享掷骰 / 消息流，类似聊天记录）
-- ============================================
-- msg_type 说明：
--   check   明骰：1D100 技能/属性检定，全房可见
--   custom  明骰：自由掷骰（阶段3）
--   damage  数值变化日志（阶段3）
--   hidden  暗骰：仅 KP（房间创建者）可读取内容，PL 端只见"KP 进行了暗骰"提示（阶段3）
--   request KP 请求掷骰的系统消息（阶段4）
--   note    剧情笔记 / 文字记录（私有，仅作者本人可读）
--   status  状态变更（重伤、疯狂、揭示角色卡分区等）
--   speech  房间发言，全房可见
--   whisper KP 发起的密聊小群消息，仅群成员与 KP 可读（群 id 存 payload.group_id）
CREATE TABLE IF NOT EXISTS dice_logs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES rooms(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users(id) NOT NULL,
  character_id TEXT,
  char_name TEXT,
  msg_type TEXT NOT NULL CHECK (msg_type IN ('check', 'custom', 'damage', 'hidden', 'request', 'note', 'status', 'speech', 'whisper')),
  label TEXT NOT NULL DEFAULT '',
  roll INTEGER,
  target INTEGER,
  level TEXT,
  payload JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dice_logs_room ON dice_logs(room_id, created_at);

-- Realtime 要求：UPDATE/DELETE 事件需完整旧行（INSERT 不依赖，先为后续阶段备好）
ALTER TABLE dice_logs REPLICA IDENTITY FULL;

-- ============================================
-- 12b. private_groups 密聊小群表（KP 发起，选定一个或多个 PL；消息走 dice_logs whisper）
-- ============================================
CREATE TABLE IF NOT EXISTS private_groups (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES rooms(id) ON DELETE CASCADE NOT NULL,
  name TEXT NOT NULL,
  created_by UUID REFERENCES auth.users(id) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_private_groups_room ON private_groups(room_id);

CREATE TABLE IF NOT EXISTS private_group_members (
  group_id UUID REFERENCES private_groups(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users(id) NOT NULL,
  -- KP 可控制该群是否允许 PL 发言（KP 本人不受限制）
  can_speak BOOLEAN NOT NULL DEFAULT true,
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (group_id, user_id)
);

-- SECURITY DEFINER 辅助函数（绕过 RLS，避免策略自引用递归）：
-- 用户是否为某密聊群成员
CREATE OR REPLACE FUNCTION public.is_private_group_member(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.private_group_members
    WHERE group_id = p_group_id AND user_id = p_user_id
  );
$$;

-- 用户是否为某密聊群中被允许发言的成员（can_speak=true）
CREATE OR REPLACE FUNCTION public.is_private_group_speaker(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.private_group_members
    WHERE group_id = p_group_id AND user_id = p_user_id AND can_speak = true
  );
$$;

-- 用户是否为某密聊群所属房间的创建者（KP）
CREATE OR REPLACE FUNCTION public.is_private_group_room_creator(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.private_groups g
    JOIN public.rooms r ON r.id = g.room_id
    WHERE g.id = p_group_id AND r.creator_id = p_user_id
  );
$$;

-- RLS: private_groups（仅 KP 可增改删；KP 或本群成员可读）
ALTER TABLE private_groups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "KP or members can view private groups" ON private_groups;
CREATE POLICY "KP or members can view private groups" ON private_groups
  FOR SELECT TO authenticated
  USING (
    public.is_private_group_room_creator(id, auth.uid())
    OR public.is_private_group_member(id, auth.uid())
  );

DROP POLICY IF EXISTS "KP can create private groups" ON private_groups;
CREATE POLICY "KP can create private groups" ON private_groups
  FOR INSERT TO authenticated
  WITH CHECK (public.is_room_creator(room_id, auth.uid()) AND created_by = auth.uid());

DROP POLICY IF EXISTS "KP can update private groups" ON private_groups;
CREATE POLICY "KP can update private groups" ON private_groups
  FOR UPDATE TO authenticated
  USING (public.is_private_group_room_creator(id, auth.uid()));

DROP POLICY IF EXISTS "KP can delete private groups" ON private_groups;
CREATE POLICY "KP can delete private groups" ON private_groups
  FOR DELETE TO authenticated
  USING (public.is_private_group_room_creator(id, auth.uid()));

-- RLS: private_group_members（仅 KP 可增改删；KP 可看全部，本人只能看自己的行）
ALTER TABLE private_group_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "KP or self can view memberships" ON private_group_members;
CREATE POLICY "KP or self can view memberships" ON private_group_members
  FOR SELECT TO authenticated
  USING (
    public.is_private_group_room_creator(group_id, auth.uid())
    OR user_id = auth.uid()
  );

DROP POLICY IF EXISTS "KP can insert memberships" ON private_group_members;
CREATE POLICY "KP can insert memberships" ON private_group_members
  FOR INSERT TO authenticated
  WITH CHECK (public.is_private_group_room_creator(group_id, auth.uid()));

DROP POLICY IF EXISTS "KP can update memberships" ON private_group_members;
CREATE POLICY "KP can update memberships" ON private_group_members
  FOR UPDATE TO authenticated
  USING (public.is_private_group_room_creator(group_id, auth.uid()));

DROP POLICY IF EXISTS "KP can delete memberships" ON private_group_members;
CREATE POLICY "KP can delete memberships" ON private_group_members
  FOR DELETE TO authenticated
  USING (public.is_private_group_room_creator(group_id, auth.uid()));

-- 密聊群 / 成员加入 Realtime 发布（幂等）；PL 仅收到自己所属群的事件（RLS 控制）
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.private_groups;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.private_group_members;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- RLS: dice_logs
ALTER TABLE dice_logs ENABLE ROW LEVEL SECURITY;

-- 读取：房间成员可读；hidden 暗骰行只有 KP（创建者）能读；
-- note 笔记行仅作者本人可读（私有笔记，他人不可见）；
-- whisper 密聊行仅群成员与 KP 可读（群 id 取 payload.group_id）
-- Postgres Changes 同样遵守 RLS，因此暗骰 / 他人笔记 / 外群密聊的 INSERT 不会推送到无权客户端
DROP POLICY IF EXISTS "Room members can read dice logs" ON dice_logs;
CREATE POLICY "Room members can read dice logs" ON dice_logs
  FOR SELECT TO authenticated
  USING (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    AND (msg_type <> 'hidden' OR public.is_room_creator(room_id, auth.uid()))
    AND (msg_type <> 'note' OR user_id = auth.uid())
    AND (
      msg_type <> 'whisper'
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_member(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

-- 写入：房间成员可写（hidden 暗骰行也允许成员写入，用于 PL 掷心理学；读取仍仅 KP）；
-- whisper 密聊：KP 始终可写，PL 必须是该群 can_speak=true 的成员
DROP POLICY IF EXISTS "Room members can insert dice logs" ON dice_logs;
CREATE POLICY "Room members can insert dice logs" ON dice_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    AND (
      msg_type <> 'whisper'
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_speaker(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

-- 更新：作者本人或 KP
DROP POLICY IF EXISTS "Author or KP can update dice logs" ON dice_logs;
CREATE POLICY "Author or KP can update dice logs" ON dice_logs
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid() OR public.is_room_creator(room_id, auth.uid()));

-- 删除：作者本人或 KP（为后续"删除单条日志"预留）；房间发言与密聊记录任何人都不可删除
DROP POLICY IF EXISTS "Author or KP can delete dice logs" ON dice_logs;
CREATE POLICY "Author or KP can delete dice logs" ON dice_logs
  FOR DELETE TO authenticated
  USING (
    msg_type NOT IN ('speech', 'whisper')
    AND (user_id = auth.uid() OR public.is_room_creator(room_id, auth.uid()))
  );

-- 加入 Realtime 发布（幂等：重复执行不报错）
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.dice_logs;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================
-- 13. room_npcs 表（KP 导入房间的 NPC / 怪物实例）
-- ============================================
-- 一行 = 房间内的一个"角色实例"。关联 KP 拥有的角色（characters.data->>'id' 业务 ID）。
-- visible：导入默认 false（不在场）；KP 可设为 true（在场），设为在场后不可移除（需先改回不在场）。
-- NPC 每个房间只能存在一个（应用层校验）；同一种怪物可导入多个实例，
-- 因此不建 (room_id, character_id) 唯一约束。
CREATE TABLE IF NOT EXISTS room_npcs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES rooms(id) ON DELETE CASCADE NOT NULL,
  character_id TEXT NOT NULL,
  visible BOOLEAN NOT NULL DEFAULT false,
  added_at TIMESTAMPTZ DEFAULT NOW()
);

-- 线上旧表迁移：补 visible 列、移除旧版"房间+角色"唯一约束（均幂等）
ALTER TABLE room_npcs ADD COLUMN IF NOT EXISTS visible BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE room_npcs DROP CONSTRAINT IF EXISTS room_npcs_room_id_character_id_key;

CREATE INDEX IF NOT EXISTS idx_room_npcs_room ON room_npcs(room_id);

ALTER TABLE room_npcs REPLICA IDENTITY FULL;

-- 辅助函数：某角色是否对某用户可见
--   KP（房间创建者）：可见该角色的所有实例
--   PL：只能通过 visible = true 的实例看到
CREATE OR REPLACE FUNCTION public.is_room_npc_visible(p_character_id TEXT, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.room_npcs rn
    WHERE rn.character_id = p_character_id
      AND (
        public.is_room_creator(rn.room_id, p_user_id)
        OR (public.is_room_member(rn.room_id, p_user_id) AND rn.visible)
      )
  );
$$;

-- RLS: room_npcs
ALTER TABLE room_npcs ENABLE ROW LEVEL SECURITY;

-- 读取：KP 看到全部实例；PL 只能看到 visible 的实例
DROP POLICY IF EXISTS "Room members can view room npcs" ON room_npcs;
CREATE POLICY "Room members can view room npcs" ON room_npcs
  FOR SELECT TO authenticated
  USING (
    public.is_room_creator(room_id, auth.uid())
    OR (public.is_room_member(room_id, auth.uid()) AND visible)
  );

-- 写入：仅 KP，且只能关联自己拥有的角色
DROP POLICY IF EXISTS "Creator can insert room npcs" ON room_npcs;
CREATE POLICY "Creator can insert room npcs" ON room_npcs
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_room_creator(room_id, auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.characters c
      WHERE c.owner_id = auth.uid() AND c.data->>'id' = character_id
    )
  );

-- 更新：仅 KP（切换 visible）
DROP POLICY IF EXISTS "Creator can update room npcs" ON room_npcs;
CREATE POLICY "Creator can update room npcs" ON room_npcs
  FOR UPDATE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()));

-- 删除：仅 KP，且只能删除 visible = false 的实例（可见角色需先改为不可见）
DROP POLICY IF EXISTS "Creator can delete room npcs" ON room_npcs;
CREATE POLICY "Creator can delete room npcs" ON room_npcs
  FOR DELETE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()) AND NOT visible);

-- characters 追加 SELECT 策略：房间成员可读取自己有权看到的 NPC/怪物实例角色
-- （permissive 策略之间为 OR，与"只能查看自己的角色"并存）
DROP POLICY IF EXISTS "Room members can view imported npc characters" ON characters;
CREATE POLICY "Room members can view imported npc characters" ON characters
  FOR SELECT TO authenticated
  USING (public.is_room_npc_visible(data->>'id', auth.uid()));

-- 加入 Realtime 发布（幂等）
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.room_npcs;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================
-- 14. 房规配置：线上库迁移（rooms / room_members 新列，幂等）
-- ============================================
-- PC 角色卡分区可见性（默认全部可见）、孤注一掷 / 燃烧幸运开关、大成功 / 大失败阈值
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS card_sections JSONB NOT NULL DEFAULT '{"story":true,"possessions":true,"backgrounds":true,"core":true,"skills":true,"weapons":true,"spells":true}';
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS enable_push BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS enable_burn_luck BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS crit_threshold INT NOT NULL DEFAULT 3;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS fumble_threshold INT NOT NULL DEFAULT 98;

-- KP 在房间内揭示给其他 PL 的角色卡分区（只增不减）
ALTER TABLE room_members ADD COLUMN IF NOT EXISTS revealed_sections JSONB NOT NULL DEFAULT '[]';

-- 阈值范围校验（DROP + ADD，幂等；新库建表时的内联约束同名会被重建，结果一致）
ALTER TABLE rooms DROP CONSTRAINT IF EXISTS rooms_crit_threshold_check;
ALTER TABLE rooms ADD CONSTRAINT rooms_crit_threshold_check CHECK (crit_threshold BETWEEN 1 AND 5);
ALTER TABLE rooms DROP CONSTRAINT IF EXISTS rooms_fumble_threshold_check;
ALTER TABLE rooms ADD CONSTRAINT rooms_fumble_threshold_check CHECK (fumble_threshold BETWEEN 96 AND 100);

-- rooms / room_members 加入 Realtime 发布（幂等）：
-- 房间暂停状态与成员记录变更（加入/暂离/揭示）才能实时推送到其他客户端
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.rooms;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.room_members;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 修复 room_members 可见性：同房间 PL 必须能互相看到（此前策略子查询自引用同表导致
-- RLS 无限递归、“同房间成员”条件失效，PL 只能看到 KP 和自己）。
-- 先确保 SECURITY DEFINER 函数存在（绕过 RLS、无递归），再重建策略。本节可独立执行。
CREATE OR REPLACE FUNCTION public.is_room_member(p_room_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.room_members
    WHERE room_id = p_room_id AND user_id = p_user_id
  );
$$;

CREATE OR REPLACE FUNCTION public.is_room_creator(p_room_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.rooms
    WHERE id = p_room_id AND creator_id = p_user_id
  );
$$;

DROP POLICY IF EXISTS "Users can view room members" ON public.room_members;
CREATE POLICY "Users can view room members" ON public.room_members
  FOR SELECT USING (
    public.is_room_creator(room_id, auth.uid()) OR
    public.is_room_member(room_id, auth.uid())
  );

DROP POLICY IF EXISTS "Users can update their own membership" ON public.room_members;
CREATE POLICY "Users can update their own membership" ON public.room_members
  FOR UPDATE USING (
    public.is_room_creator(room_id, auth.uid()) OR
    auth.uid() = user_id
  );

-- 刷新 PostgREST schema 缓存（新列 / RLS 变更后避免“找不到列 / 表”错误）
NOTIFY pgrst, 'reload schema';

-- ============================================
-- 15. 新增房间发言 / 密聊消息类型 msg_type='speech' / 'whisper'（已建库的环境执行本节；幂等）
-- ============================================
-- speech 行对全房间成员可读，但任何人不可删除，故需重建 DELETE 策略。
ALTER TABLE public.dice_logs DROP CONSTRAINT IF EXISTS dice_logs_msg_type_check;
ALTER TABLE public.dice_logs ADD CONSTRAINT dice_logs_msg_type_check
  CHECK (msg_type IN ('check', 'custom', 'damage', 'hidden', 'request', 'note', 'status', 'speech', 'whisper'));

-- 房间发言与密聊记录任何人（含作者本人与 KP）都不可删除：重建 DELETE 策略
DROP POLICY IF EXISTS "Author or KP can delete dice logs" ON public.dice_logs;
CREATE POLICY "Author or KP can delete dice logs" ON public.dice_logs
  FOR DELETE TO authenticated
  USING (
    msg_type NOT IN ('speech', 'whisper')
    AND (user_id = auth.uid() OR public.is_room_creator(room_id, auth.uid()))
  );

NOTIFY pgrst, 'reload schema';

-- ============================================
-- 16. 密聊小群系统（KP 发起；已建库的环境执行本节；幂等）
-- ============================================
-- 表结构
CREATE TABLE IF NOT EXISTS public.private_groups (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE NOT NULL,
  name TEXT NOT NULL,
  created_by UUID REFERENCES auth.users(id) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_private_groups_room ON public.private_groups(room_id);

CREATE TABLE IF NOT EXISTS public.private_group_members (
  group_id UUID REFERENCES public.private_groups(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES auth.users(id) NOT NULL,
  can_speak BOOLEAN NOT NULL DEFAULT true,
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (group_id, user_id)
);

-- SECURITY DEFINER 辅助函数
CREATE OR REPLACE FUNCTION public.is_private_group_member(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.private_group_members WHERE group_id = p_group_id AND user_id = p_user_id);
$$;

CREATE OR REPLACE FUNCTION public.is_private_group_speaker(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.private_group_members WHERE group_id = p_group_id AND user_id = p_user_id AND can_speak = true);
$$;

CREATE OR REPLACE FUNCTION public.is_private_group_room_creator(p_group_id UUID, p_user_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.private_groups g
    JOIN public.rooms r ON r.id = g.room_id
    WHERE g.id = p_group_id AND r.creator_id = p_user_id
  );
$$;

-- private_groups RLS
ALTER TABLE public.private_groups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "KP or members can view private groups" ON public.private_groups;
CREATE POLICY "KP or members can view private groups" ON public.private_groups
  FOR SELECT TO authenticated
  USING (
    public.is_private_group_room_creator(id, auth.uid())
    OR public.is_private_group_member(id, auth.uid())
  );

DROP POLICY IF EXISTS "KP can create private groups" ON public.private_groups;
CREATE POLICY "KP can create private groups" ON public.private_groups
  FOR INSERT TO authenticated
  WITH CHECK (public.is_room_creator(room_id, auth.uid()) AND created_by = auth.uid());

DROP POLICY IF EXISTS "KP can update private groups" ON public.private_groups;
CREATE POLICY "KP can update private groups" ON public.private_groups
  FOR UPDATE TO authenticated
  USING (public.is_private_group_room_creator(id, auth.uid()));

DROP POLICY IF EXISTS "KP can delete private groups" ON public.private_groups;
CREATE POLICY "KP can delete private groups" ON public.private_groups
  FOR DELETE TO authenticated
  USING (public.is_private_group_room_creator(id, auth.uid()));

-- private_group_members RLS
ALTER TABLE public.private_group_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "KP or self can view memberships" ON public.private_group_members;
CREATE POLICY "KP or self can view memberships" ON public.private_group_members
  FOR SELECT TO authenticated
  USING (public.is_private_group_room_creator(group_id, auth.uid()) OR user_id = auth.uid());

DROP POLICY IF EXISTS "KP can insert memberships" ON public.private_group_members;
CREATE POLICY "KP can insert memberships" ON public.private_group_members
  FOR INSERT TO authenticated
  WITH CHECK (public.is_private_group_room_creator(group_id, auth.uid()));

DROP POLICY IF EXISTS "KP can update memberships" ON public.private_group_members;
CREATE POLICY "KP can update memberships" ON public.private_group_members
  FOR UPDATE TO authenticated
  USING (public.is_private_group_room_creator(group_id, auth.uid()));

DROP POLICY IF EXISTS "KP can delete memberships" ON public.private_group_members;
CREATE POLICY "KP can delete memberships" ON public.private_group_members
  FOR DELETE TO authenticated
  USING (public.is_private_group_room_creator(group_id, auth.uid()));

-- dice_logs CHECK 约束：旧库约束可能不含 speech / whisper，替换为完整枚举
ALTER TABLE public.dice_logs DROP CONSTRAINT IF EXISTS dice_logs_msg_type_check;
ALTER TABLE public.dice_logs
  ADD CONSTRAINT dice_logs_msg_type_check
  CHECK (msg_type IN ('check', 'custom', 'damage', 'hidden', 'request', 'note', 'status', 'speech', 'whisper'));

-- dice_logs 读策略：增加 whisper 仅群成员 / KP 可见
DROP POLICY IF EXISTS "Room members can read dice logs" ON public.dice_logs;
CREATE POLICY "Room members can read dice logs" ON public.dice_logs
  FOR SELECT TO authenticated
  USING (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    AND (msg_type <> 'hidden' OR public.is_room_creator(room_id, auth.uid()))
    AND (msg_type <> 'note' OR user_id = auth.uid())
    AND (
      msg_type <> 'whisper'
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_member(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

-- dice_logs 写策略：whisper 仅 KP 或该群 can_speak 成员可写；hidden 暗骰允许成员写入（读取仍仅 KP）
DROP POLICY IF EXISTS "Room members can insert dice logs" ON public.dice_logs;
CREATE POLICY "Room members can insert dice logs" ON public.dice_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    AND (
      msg_type <> 'whisper'
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_speaker(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

-- Realtime 发布（幂等）
DO $$
BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.private_groups;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$
BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.private_group_members;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================
-- 17. 房间背景图库（KP 自定义导入，最多 20 张；已建库的环境执行本节；幂等）
-- ============================================
-- rooms 表：当前使用的背景图与备注（null = 未设置）
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS background_url TEXT;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS background_note TEXT;

-- 图库表
CREATE TABLE IF NOT EXISTS public.room_backgrounds (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE NOT NULL,
  url TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  note TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_room_backgrounds_room ON public.room_backgrounds(room_id);

-- RLS：房内成员可读；仅 KP 可增删改
ALTER TABLE public.room_backgrounds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Room members can read backgrounds" ON public.room_backgrounds;
CREATE POLICY "Room members can read backgrounds" ON public.room_backgrounds
  FOR SELECT TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()));

DROP POLICY IF EXISTS "KP can add backgrounds" ON public.room_backgrounds;
CREATE POLICY "KP can add backgrounds" ON public.room_backgrounds
  FOR INSERT TO authenticated
  WITH CHECK (public.is_room_creator(room_id, auth.uid()) AND created_by = auth.uid());

DROP POLICY IF EXISTS "KP can update backgrounds" ON public.room_backgrounds;
CREATE POLICY "KP can update backgrounds" ON public.room_backgrounds
  FOR UPDATE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()));

DROP POLICY IF EXISTS "KP can delete backgrounds" ON public.room_backgrounds;
CREATE POLICY "KP can delete backgrounds" ON public.room_backgrounds
  FOR DELETE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()));

-- Data API 显式授权（2026-10-30 起 public 新表不再自动授权，必须显式 GRANT）
GRANT SELECT ON public.room_backgrounds TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.room_backgrounds TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.room_backgrounds TO service_role;

-- Storage 桶：背景图（公开读取；登录用户可上传；仅上传者本人可删除）
INSERT INTO storage.buckets (id, name, public)
VALUES ('room-backgrounds', 'room-backgrounds', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Anyone can read room backgrounds" ON storage.objects;
CREATE POLICY "Anyone can read room backgrounds" ON storage.objects
  FOR SELECT USING (bucket_id = 'room-backgrounds');

-- 上传/删除仅限该房间的 KP（路径首段为 room_id）
DROP POLICY IF EXISTS "Authenticated users can upload room backgrounds" ON storage.objects;
CREATE POLICY "KP can upload room backgrounds" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'room-backgrounds'
    AND public.is_room_creator((storage.foldername(name))[1]::uuid, auth.uid())
  );

DROP POLICY IF EXISTS "Owner can delete room backgrounds" ON storage.objects;
CREATE POLICY "KP can delete room backgrounds" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'room-backgrounds'
    AND public.is_room_creator((storage.foldername(name))[1]::uuid, auth.uid())
  );

-- ============================================
-- 18. 密聊群内掷骰 / 检定请求的可见范围
-- ============================================
-- check / custom / request 若 payload 携带 group_id，则与 whisper 同等对待：
-- 仅该群成员与 KP 可读；PL 只能写入自己可发言（can_speak=true）的群。
-- payload->>'group_id' 为 NULL 时维持原来的全房可见 / 全房可写。

DROP POLICY IF EXISTS "Room members can read dice logs" ON dice_logs;
CREATE POLICY "Room members can read dice logs" ON dice_logs
  FOR SELECT TO authenticated
  USING (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    AND (msg_type <> 'hidden' OR public.is_room_creator(room_id, auth.uid()))
    AND (msg_type <> 'note' OR user_id = auth.uid())
    AND (
      (payload->>'group_id') IS NULL
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_member(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

DROP POLICY IF EXISTS "Room members can insert dice logs" ON dice_logs;
CREATE POLICY "Room members can insert dice logs" ON dice_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    (public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid()))
    -- 暗骰 hidden 行允许任意房间成员写入（PL 掷心理学等自动暗骰场景），
    -- 但 SELECT 策略限制只有 KP 能读取 hidden 行，故写入者本人也读不到自己的暗骰结果
    AND (
      (payload->>'group_id') IS NULL
      OR public.is_room_creator(room_id, auth.uid())
      OR public.is_private_group_speaker(CAST(payload->>'group_id' AS UUID), auth.uid())
    )
  );

-- ============================================
-- 19. 战斗轮（仅 KP 可发起；密聊作用域可选）
-- ============================================
-- 设计说明：
--   * 一张表存储整场战斗的实时状态：参战者、行动顺序、当前行动者、轮次与阶段。
--   * turn_order 是参战者 JSON 数组，每个元素形如：
--       { "cid": "...", "name": "...", "kind": "pc|npc|mob|kpc",
--         "character_id": "...", "owner_user_id": "...|null",
--         "avatar": "...", "dex": 60, "hp": 10, "hpMax": 12,
--         "status": "normal|unconscious|dying|dead" }
--   * scope_group_id 为 NULL 表示公屏战斗；非空表示仅在对应密聊群内可见。
--   * 同一房间同一频道同时只允许一场进行中的战斗（部分唯一索引）。
CREATE TABLE IF NOT EXISTS public.combat_sessions (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE NOT NULL,
  scope_group_id UUID REFERENCES public.private_groups(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  round INT NOT NULL DEFAULT 1,
  -- order_confirm：一轮结束，等待 KP 确认下一轮行动顺序
  -- acting：等待当前行动者出手 / 反应 / 伤害
  -- reaction：攻击已命中，等待受击方反应或跳过
  -- damage：反应结算完毕，等待伤害机会方掷伤害
  phase TEXT NOT NULL DEFAULT 'acting' CHECK (phase IN ('order_confirm', 'acting', 'reaction', 'damage')),
  turn_order JSONB NOT NULL DEFAULT '[]'::jsonb,
  current_index INT NOT NULL DEFAULT 0,
  -- 反应/伤害阶段的暂存信息（攻击者、目标、成功等级、武器等）
  pending JSONB,
  created_by UUID REFERENCES auth.users(id) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_combat_sessions_room ON public.combat_sessions(room_id);
CREATE INDEX IF NOT EXISTS idx_combat_sessions_status ON public.combat_sessions(status);

-- 同一房间 + 同一频道（公屏或某个密聊群）只能有一场进行中的战斗
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_combat_scope
  ON public.combat_sessions (room_id, COALESCE(scope_group_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'active';

-- 战斗是否对某用户可见：KP 全部可见；公屏战斗全房可见；密聊战斗仅该群成员与 KP
CREATE OR REPLACE FUNCTION public.is_combat_visible(p_session_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.combat_sessions s
    WHERE s.id = p_session_id
      AND (
        public.is_room_creator(s.room_id, p_user_id)
        OR (s.scope_group_id IS NULL AND public.is_room_member(s.room_id, p_user_id))
        OR (s.scope_group_id IS NOT NULL AND public.is_private_group_member(s.scope_group_id, p_user_id))
      )
  );
$$;

-- RLS：可见范围同 is_combat_visible；仅 KP 可开始 / 结束 / 换轮，参战者可提交反应与伤害结算
ALTER TABLE public.combat_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Combat visible to scope members" ON public.combat_sessions;
CREATE POLICY "Combat visible to scope members" ON public.combat_sessions
  FOR SELECT TO authenticated
  USING (
    public.is_room_creator(room_id, auth.uid())
    OR (scope_group_id IS NULL AND public.is_room_member(room_id, auth.uid()))
    OR (scope_group_id IS NOT NULL AND public.is_private_group_member(scope_group_id, auth.uid()))
  );

DROP POLICY IF EXISTS "KP can start combat" ON public.combat_sessions;
CREATE POLICY "KP can start combat" ON public.combat_sessions
  FOR INSERT TO authenticated
  WITH CHECK (public.is_room_creator(room_id, auth.uid()) AND created_by = auth.uid());

DROP POLICY IF EXISTS "KP can update combat" ON public.combat_sessions;
CREATE POLICY "KP can update combat" ON public.combat_sessions
  FOR UPDATE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()));

-- 参战者（可见范围内）也可更新：受击方客户端需写入 reaction / damage 阶段，
-- 攻击方客户端需推进 current_index 与 turn_order。开战 / 结束 / 换轮仍由触发器限制为仅 KP。
DROP POLICY IF EXISTS "Combat participants can update" ON public.combat_sessions;
CREATE POLICY "Combat participants can update" ON public.combat_sessions
  FOR UPDATE TO authenticated
  USING (
    public.is_room_creator(room_id, auth.uid())
    OR (scope_group_id IS NULL AND public.is_room_member(room_id, auth.uid()))
    OR (scope_group_id IS NOT NULL AND public.is_private_group_member(scope_group_id, auth.uid()))
  );

-- 非 KP 不得改动 status / round / 战斗频道 / 发起人（防止 PL 结束战斗或篡改轮次）
CREATE OR REPLACE FUNCTION public.guard_combat_update()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.is_room_creator(NEW.room_id, auth.uid()) THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.round IS DISTINCT FROM OLD.round
       OR NEW.room_id IS DISTINCT FROM OLD.room_id
       OR NEW.scope_group_id IS DISTINCT FROM OLD.scope_group_id
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'only KP can change combat status / round / scope';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_combat_update ON public.combat_sessions;
CREATE TRIGGER guard_combat_update
  BEFORE UPDATE ON public.combat_sessions
  FOR EACH ROW EXECUTE FUNCTION public.guard_combat_update();

DROP POLICY IF EXISTS "KP can delete combat" ON public.combat_sessions;
CREATE POLICY "KP can delete combat" ON public.combat_sessions
  FOR DELETE TO authenticated
  USING (public.is_room_creator(room_id, auth.uid()));

-- Data API 显式授权（public 新表不再自动授权）
GRANT SELECT ON public.combat_sessions TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.combat_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.combat_sessions TO service_role;

-- 战斗伤害结算：攻击方客户端调用 RPC 自动扣减受击方 HP 并判定濒死 / 死亡
-- 单次伤害 >= 最大 HP 视为当场死亡；否则 HP 归零进入濒死（dying）
CREATE OR REPLACE FUNCTION public.apply_combat_damage(
  p_session_id UUID,
  p_cid TEXT,
  p_amount INT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
  v_hp INT;
  v_max INT;
  v_new INT;
  v_status TEXT;
BEGIN
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'invalid damage amount';
  END IF;

  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions
    WHERE id = p_session_id
    FOR UPDATE;

  IF v_room IS NULL THEN
    RAISE EXCEPTION 'combat session not found';
  END IF;

  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_hp := COALESCE((v_elem->>'hp')::int, 0);
      v_max := COALESCE((v_elem->>'hpMax')::int, 0);
      v_new := v_hp - p_amount;
      IF v_new <= 0 THEN
        -- 单次伤害达到最大 HP → 死亡；否则归零后濒死
        IF v_max > 0 AND p_amount >= v_max THEN
          v_status := 'dead';
        ELSE
          v_status := 'dying';
        END IF;
        v_new := GREATEST(v_new, 0);
      ELSE
        v_status := COALESCE(v_elem->>'status', 'normal');
        -- 脱离濒死后恢复为正常；死亡状态不可被伤害恢复
        IF v_status IN ('dying', 'unconscious') THEN
          v_status := 'normal';
        END IF;
      END IF;
      v_elem := jsonb_set(
        jsonb_set(v_elem, '{hp}', to_jsonb(v_new)),
        '{status}', to_jsonb(v_status)
      );
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions
    SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_combat_damage(UUID, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_combat_damage(UUID, TEXT, INT) TO service_role;

-- Realtime 发布（幂等）：战斗状态变化实时推送，密聊战斗由 RLS 过滤
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.combat_sessions;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================
-- 20. 战斗状态机：重伤 / 昏迷 / 濒死 / 死亡 + 眩晕 / 持续伤害
--    turn_order 元素新增字段：
--      major_wound  BOOLEAN      是否重伤（与昏迷/濒死叠加）
--      need_con     TEXT         待进行的体质检定：'dying' | 'unconscious'
--      effects      JSONB 数组   [{ type:'dot'|'stun', rounds:INT, damage:[{count,sides,bonus}] }]
-- ============================================

-- 20.1 伤害结算（重写：单次伤害≥半血→重伤；≥满血→死亡；归零→濒死/昏迷并挂体质检定）
CREATE OR REPLACE FUNCTION public.apply_combat_damage(
  p_session_id UUID,
  p_cid TEXT,
  p_amount INT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
  v_hp INT;
  v_max INT;
  v_new INT;
  v_status TEXT;
  v_major BOOLEAN;
BEGIN
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'invalid damage amount';
  END IF;

  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions
    WHERE id = p_session_id
    FOR UPDATE;

  IF v_room IS NULL THEN
    RAISE EXCEPTION 'combat session not found';
  END IF;

  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_hp := COALESCE((v_elem->>'hp')::int, 0);
      v_max := COALESCE((v_elem->>'hpMax')::int, 0);
      v_status := COALESCE(v_elem->>'status', 'normal');
      v_major := COALESCE((v_elem->>'major_wound')::boolean, false);
      v_new := v_hp - p_amount;

      IF v_status = 'dead' THEN
        NULL;
      ELSIF v_elem->>'kind' = 'mob' THEN
        -- 怪物：HP 归零即死亡
        IF v_new <= 0 THEN
          v_status := 'dead';
          v_new := 0;
        END IF;
      ELSIF v_max > 0 AND p_amount >= v_max THEN
        -- 单次伤害 ≥ 满血：直接死亡
        v_status := 'dead';
        v_new := 0;
      ELSE
        -- 单次伤害 ≥ 半血：重伤
        IF v_max > 0 AND p_amount * 2 >= v_max THEN
          v_major := true;
        END IF;
        IF v_new <= 0 THEN
          v_new := 0;
          IF v_major THEN
            v_status := 'dying';
            v_elem := jsonb_set(v_elem, '{need_con}', to_jsonb('dying'::text));
          ELSE
            v_status := 'unconscious';
            v_elem := jsonb_set(v_elem, '{need_con}', to_jsonb('unconscious'::text));
          END IF;
        ELSE
          v_status := 'normal';
          v_elem := v_elem - 'need_con';
        END IF;
      END IF;

      v_elem := jsonb_set(
        jsonb_set(
          jsonb_set(v_elem, '{hp}', to_jsonb(v_new)),
          '{status}', to_jsonb(v_status)
        ),
        '{major_wound}', to_jsonb(v_major)
      );
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions
    SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

-- 20.2 治疗 / 回血（恢复后清空重伤、濒死、昏迷与待检定）
CREATE OR REPLACE FUNCTION public.apply_combat_heal(
  p_session_id UUID,
  p_cid TEXT,
  p_amount INT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
  v_hp INT;
  v_max INT;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'invalid heal amount';
  END IF;

  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions WHERE id = p_session_id FOR UPDATE;

  IF v_room IS NULL THEN RAISE EXCEPTION 'combat session not found'; END IF;
  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_hp := COALESCE((v_elem->>'hp')::int, 0);
      v_max := COALESCE((v_elem->>'hpMax')::int, 0);
      v_hp := LEAST(v_max, v_hp + p_amount);
      IF v_hp > 0 AND COALESCE(v_elem->>'status', 'normal') <> 'dead' THEN
        v_elem := jsonb_set(v_elem, '{status}', to_jsonb('normal'::text));
        v_elem := jsonb_set(v_elem, '{major_wound}', to_jsonb(false));
        v_elem := v_elem - 'need_con';
      END IF;
      v_elem := jsonb_set(v_elem, '{hp}', to_jsonb(v_hp));
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

-- 20.3 体质检定结算（濒死维持失败→死亡；昏迷判定成功→恢复）
CREATE OR REPLACE FUNCTION public.resolve_combat_con(
  p_session_id UUID,
  p_cid TEXT,
  p_success BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
  v_kind TEXT;
BEGIN
  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions WHERE id = p_session_id FOR UPDATE;

  IF v_room IS NULL THEN RAISE EXCEPTION 'combat session not found'; END IF;
  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_kind := COALESCE(v_elem->>'need_con', '');
      IF v_kind = 'dying' THEN
        IF p_success THEN
          v_elem := jsonb_set(v_elem, '{status}', to_jsonb('dying'::text));
        ELSE
          v_elem := jsonb_set(v_elem, '{status}', to_jsonb('dead'::text));
        END IF;
      ELSIF v_kind = 'unconscious' THEN
        IF p_success THEN
          v_elem := jsonb_set(v_elem, '{status}', to_jsonb('normal'::text));
        ELSE
          v_elem := jsonb_set(v_elem, '{status}', to_jsonb('unconscious'::text));
        END IF;
      END IF;
      v_elem := v_elem - 'need_con';
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

-- 20.4 附加状态效果（战斗中被命中后挂持续伤害 / 眩晕）
CREATE OR REPLACE FUNCTION public.add_combat_effects(
  p_session_id UUID,
  p_cid TEXT,
  p_effects JSONB
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
BEGIN
  IF p_effects IS NULL OR jsonb_typeof(p_effects) <> 'array' THEN
    RAISE EXCEPTION 'invalid effects';
  END IF;

  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions WHERE id = p_session_id FOR UPDATE;

  IF v_room IS NULL THEN RAISE EXCEPTION 'combat session not found'; END IF;
  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_elem := jsonb_set(
        v_elem,
        '{effects}',
        COALESCE(v_elem->'effects', '[]'::jsonb) || p_effects
      );
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

-- 20.5 KP 手动设定状态（剧情调整）
CREATE OR REPLACE FUNCTION public.set_combat_status(
  p_session_id UUID,
  p_cid TEXT,
  p_status TEXT,
  p_major BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
BEGIN
  IF p_status NOT IN ('normal','unconscious','dying','dead') THEN
    RAISE EXCEPTION 'invalid status';
  END IF;

  SELECT room_id, turn_order INTO v_room, v_order
    FROM public.combat_sessions WHERE id = p_session_id FOR UPDATE;

  IF v_room IS NULL THEN RAISE EXCEPTION 'combat session not found'; END IF;
  IF NOT public.is_room_creator(v_room, auth.uid()) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    IF v_elem->>'cid' = p_cid THEN
      v_elem := jsonb_set(v_elem, '{status}', to_jsonb(p_status));
      v_elem := jsonb_set(v_elem, '{major_wound}', to_jsonb(COALESCE(p_major, false)));
      v_elem := v_elem - 'need_con';
    END IF;
    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

-- 20.6 每轮开始：持续伤害结算 + 效果计时（rounds-1，归零移除）
--   p_damages: [{ "cid": "...", "amount": 12 }, ...]
CREATE OR REPLACE FUNCTION public.tick_combat_effects(
  p_session_id UUID,
  p_damages JSONB
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_scope UUID;
  v_order JSONB;
  v_elem JSONB;
  v_result JSONB := '[]'::jsonb;
  v_effects JSONB;
  v_eff JSONB;
  v_kept JSONB;
  v_hp INT;
  v_max INT;
  v_new INT;
  v_status TEXT;
  v_major BOOLEAN;
  v_dmg INT;
  v_cid TEXT;
  v_dmg_map JSONB := '{}'::jsonb;
BEGIN
  SELECT room_id, scope_group_id, turn_order
    INTO v_room, v_scope, v_order
    FROM public.combat_sessions WHERE id = p_session_id FOR UPDATE;

  IF v_room IS NULL THEN RAISE EXCEPTION 'combat session not found'; END IF;
  IF NOT (
    public.is_room_creator(v_room, auth.uid())
    OR (v_scope IS NULL AND public.is_room_member(v_room, auth.uid()))
    OR (v_scope IS NOT NULL AND public.is_private_group_member(v_scope, auth.uid()))
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;

  IF p_damages IS NOT NULL THEN
    FOR v_eff IN SELECT * FROM jsonb_array_elements(p_damages) LOOP
      v_cid := v_eff->>'cid';
      v_dmg := COALESCE((v_eff->>'amount')::int, 0);
      IF v_cid IS NOT NULL AND v_dmg > 0 THEN
        v_dmg_map := jsonb_set(v_dmg_map, ARRAY[v_cid], to_jsonb(v_dmg));
      END IF;
    END LOOP;
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(v_order) LOOP
    v_cid := v_elem->>'cid';
    v_effects := COALESCE(v_elem->'effects', '[]'::jsonb);
    v_kept := '[]'::jsonb;

    FOR v_eff IN SELECT * FROM jsonb_array_elements(v_effects) LOOP
      IF COALESCE((v_eff->>'rounds')::int, 0) - 1 > 0 THEN
        v_kept := v_kept || jsonb_build_array(
          jsonb_set(v_eff, '{rounds}', to_jsonb((v_eff->>'rounds')::int - 1))
        );
      END IF;
    END LOOP;
    v_elem := jsonb_set(v_elem, '{effects}', v_kept);

    v_dmg := COALESCE((v_dmg_map->>v_cid)::int, 0);
    IF v_dmg > 0 AND COALESCE(v_elem->>'status', 'normal') <> 'dead' THEN
      v_hp := COALESCE((v_elem->>'hp')::int, 0);
      v_max := COALESCE((v_elem->>'hpMax')::int, 0);
      v_status := COALESCE(v_elem->>'status', 'normal');
      v_major := COALESCE((v_elem->>'major_wound')::boolean, false);
      v_new := v_hp - v_dmg;

      IF v_elem->>'kind' = 'mob' THEN
        IF v_new <= 0 THEN v_status := 'dead'; v_new := 0; END IF;
      ELSIF v_max > 0 AND v_dmg * 2 >= v_max THEN
        v_major := true;
      END IF;

      IF v_new <= 0 AND v_status <> 'dead' THEN
        v_new := 0;
        IF v_major THEN
          v_status := 'dying';
          v_elem := jsonb_set(v_elem, '{need_con}', to_jsonb('dying'::text));
        ELSE
          v_status := 'unconscious';
          v_elem := jsonb_set(v_elem, '{need_con}', to_jsonb('unconscious'::text));
        END IF;
      END IF;

      v_elem := jsonb_set(
        jsonb_set(jsonb_set(v_elem, '{hp}', to_jsonb(v_new)), '{status}', to_jsonb(v_status)),
        '{major_wound}', to_jsonb(v_major)
      );
    END IF;

    v_result := v_result || jsonb_build_array(v_elem);
  END LOOP;

  UPDATE public.combat_sessions SET turn_order = v_result, updated_at = NOW()
    WHERE id = p_session_id;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_combat_heal(UUID, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_combat_con(UUID, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.add_combat_effects(UUID, TEXT, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_combat_status(UUID, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tick_combat_effects(UUID, JSONB) TO authenticated;

-- ============================================
-- 21. 房间级角色运行时状态（战斗造成的 HP 等长期保留，不回写角色卡设定）
-- ============================================

CREATE TABLE IF NOT EXISTS public.room_character_states (
  room_id UUID REFERENCES public.rooms(id) ON DELETE CASCADE NOT NULL,
  cid TEXT NOT NULL,                      -- pc:<user_id> / entry:<room_npc id>
  character_id TEXT,                      -- characters.data->>id
  name TEXT,
  hp INT NOT NULL DEFAULT 0,
  hp_max INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'normal',
  major_wound BOOLEAN NOT NULL DEFAULT false,
  effects JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, cid)
);

CREATE INDEX IF NOT EXISTS idx_room_character_states_room ON public.room_character_states(room_id);

ALTER TABLE public.room_character_states ENABLE ROW LEVEL SECURITY;

-- 房间成员（含 KP）可读；写入只走 SECURITY DEFINER 函数或 KP
DROP POLICY IF EXISTS "Room members can view runtime states" ON public.room_character_states;
CREATE POLICY "Room members can view runtime states" ON public.room_character_states
  FOR SELECT USING (
    public.is_room_creator(room_id, auth.uid()) OR public.is_room_member(room_id, auth.uid())
  );

DROP POLICY IF EXISTS "Room creator can write runtime states" ON public.room_character_states;
CREATE POLICY "Room creator can write runtime states" ON public.room_character_states
  FOR ALL USING (public.is_room_creator(room_id, auth.uid()))
  WITH CHECK (public.is_room_creator(room_id, auth.uid()));

GRANT SELECT ON public.room_character_states TO authenticated;

-- 把战斗会话的 turn_order 同步进房间运行时状态表
CREATE OR REPLACE FUNCTION public.sync_room_state_from_combat(p_session_id UUID, p_order JSONB)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_room UUID;
  v_elem JSONB;
BEGIN
  SELECT room_id INTO v_room FROM public.combat_sessions WHERE id = p_session_id;
  IF v_room IS NULL OR p_order IS NULL OR jsonb_typeof(p_order) <> 'array' THEN
    RETURN;
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_order) LOOP
    INSERT INTO public.room_character_states (
      room_id, cid, character_id, name, hp, hp_max, status, major_wound, effects, updated_at
    ) VALUES (
      v_room,
      v_elem->>'cid',
      v_elem->>'character_id',
      v_elem->>'name',
      COALESCE((v_elem->>'hp')::int, 0),
      COALESCE((v_elem->>'hpMax')::int, 0),
      COALESCE(v_elem->>'status', 'normal'),
      COALESCE((v_elem->>'major_wound')::boolean, false),
      COALESCE(v_elem->'effects', '[]'::jsonb),
      NOW()
    )
    ON CONFLICT (room_id, cid) DO UPDATE SET
      character_id = EXCLUDED.character_id,
      name = EXCLUDED.name,
      hp = EXCLUDED.hp,
      hp_max = EXCLUDED.hp_max,
      status = EXCLUDED.status,
      major_wound = EXCLUDED.major_wound,
      effects = EXCLUDED.effects,
      updated_at = NOW();
  END LOOP;
END;
$$;

-- combat_sessions 的 turn_order 每次变更（开战插入 / 扣血 / 治疗 / 状态 / 效果 / 换轮）都同步
CREATE OR REPLACE FUNCTION public.on_combat_session_sync_state()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  PERFORM public.sync_room_state_from_combat(NEW.id, NEW.turn_order);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS combat_sessions_sync_state ON public.combat_sessions;
CREATE TRIGGER combat_sessions_sync_state
  AFTER INSERT OR UPDATE OF turn_order ON public.combat_sessions
  FOR EACH ROW EXECUTE FUNCTION public.on_combat_session_sync_state();

GRANT EXECUTE ON FUNCTION public.sync_room_state_from_combat(UUID, JSONB) TO authenticated;

-- Realtime：运行时状态变化同步到房间内所有端
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.room_character_states;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ============================================
-- 22. 理智检定（San Check）自动扣 San
-- ============================================

ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS san INT;
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS san_max INT;

-- 对指定角色的运行时 SAN 做扣减（clamp 到 0..max）；行不存在时按传入的角色卡数值初始化
CREATE OR REPLACE FUNCTION public.apply_room_san(
  p_room_id UUID,
  p_cid TEXT,
  p_character_id TEXT,
  p_name TEXT,
  p_hp INT,
  p_hp_max INT,
  p_san_base INT,
  p_san_max INT,
  p_delta INT
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_san INT;
  v_max INT;
  v_new INT;
BEGIN
  IF NOT (
    public.is_room_creator(p_room_id, auth.uid()) OR public.is_room_member(p_room_id, auth.uid())
  ) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;
  IF p_delta IS NULL OR p_delta < 0 THEN
    RAISE EXCEPTION 'invalid san delta';
  END IF;

  SELECT COALESCE(san, p_san_base), COALESCE(NULLIF(san_max, 0), p_san_max)
    INTO v_san, v_max
    FROM public.room_character_states
    WHERE room_id = p_room_id AND cid = p_cid;

  IF NOT FOUND THEN
    v_san := p_san_base;
    v_max := p_san_max;
  END IF;

  v_max := COALESCE(NULLIF(v_max, 0), 99);
  v_new := GREATEST(0, LEAST(v_max, COALESCE(v_san, v_max) - p_delta));

  INSERT INTO public.room_character_states (
    room_id, cid, character_id, name, hp, hp_max, san, san_max, updated_at
  ) VALUES (
    p_room_id, p_cid, p_character_id, p_name,
    COALESCE(p_hp, 0), COALESCE(p_hp_max, 0), v_new, v_max, NOW()
  )
  ON CONFLICT (room_id, cid) DO UPDATE SET
    san = v_new,
    san_max = v_max,
    updated_at = NOW();

  RETURN jsonb_build_object('san', v_new, 'san_max', v_max);
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_room_san(UUID, TEXT, TEXT, TEXT, INT, INT, INT, INT, INT) TO authenticated;

-- ============================================
-- 23. KP 手动数值变化（掷骰控制台「数值变化」页签）
-- ============================================

-- 运行时状态表补充 MP / LUCK（HP / SAN 见第 21~22 节）
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS mp INT;
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS mp_max INT;
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS luck INT;
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS luck_max INT;

-- 对指定角色的某项数值做增减（仅 KP / 房间创建者）：
--   * 行不存在时先用角色卡数值（p_bases）初始化，再套用变化量；
--   * HP 的减少沿用战斗伤害的伤情判定：怪物归零即死、单次减少≥满血即死、
--     单次减少≥半血记重伤、归零时重伤→濒死否则昏迷；
--   * HP 恢复至 >0 时清除昏迷 / 濒死 / 重伤（死亡也可被 KP 手动恢复）。
CREATE OR REPLACE FUNCTION public.apply_room_stat(
  p_room_id UUID,
  p_cid TEXT,
  p_character_id TEXT,
  p_name TEXT,
  p_kind TEXT,        -- pc | kpc | npc | mob
  p_stat TEXT,        -- hp | mp | san | luck
  p_delta INT,        -- 变化量：负=减少，正=恢复
  p_bases JSONB       -- 角色卡数值 {hp,hp_max,mp,mp_max,san,san_max,luck,luck_max}
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_row public.room_character_states%ROWTYPE;
  v_cur INT;
  v_max INT;
  v_new INT;
  v_status TEXT;
  v_major BOOLEAN;
BEGIN
  IF NOT public.is_room_creator(p_room_id, auth.uid()) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;
  IF p_stat IS NULL OR p_stat NOT IN ('hp', 'mp', 'san', 'luck') THEN
    RAISE EXCEPTION 'invalid stat';
  END IF;
  IF p_delta IS NULL THEN
    RAISE EXCEPTION 'invalid delta';
  END IF;

  SELECT * INTO v_row
    FROM public.room_character_states
    WHERE room_id = p_room_id AND cid = p_cid
    FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.room_character_states (
      room_id, cid, character_id, name,
      hp, hp_max, mp, mp_max, san, san_max, luck, luck_max
    ) VALUES (
      p_room_id, p_cid, p_character_id, p_name,
      GREATEST(COALESCE((p_bases->>'hp')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'hp_max')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'mp')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'mp_max')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'san')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'san_max')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'luck')::int, 0), 0),
      GREATEST(COALESCE((p_bases->>'luck_max')::int, 0), 0)
    )
    RETURNING * INTO v_row;
  END IF;

  v_status := COALESCE(v_row.status, 'normal');
  v_major := COALESCE(v_row.major_wound, false);

  -- 当前值 / 上限：运行时状态优先，缺失时回落到角色卡数值
  v_cur := CASE p_stat
    WHEN 'hp' THEN COALESCE(v_row.hp, (p_bases->>'hp')::int, 0)
    WHEN 'mp' THEN COALESCE(v_row.mp, (p_bases->>'mp')::int, 0)
    WHEN 'san' THEN COALESCE(v_row.san, (p_bases->>'san')::int, 0)
    ELSE COALESCE(v_row.luck, (p_bases->>'luck')::int, 0)
  END;
  v_max := CASE p_stat
    WHEN 'hp' THEN COALESCE(NULLIF(v_row.hp_max, 0), (p_bases->>'hp_max')::int, 0)
    WHEN 'mp' THEN COALESCE(NULLIF(v_row.mp_max, 0), (p_bases->>'mp_max')::int, 0)
    WHEN 'san' THEN COALESCE(NULLIF(v_row.san_max, 0), (p_bases->>'san_max')::int, 0)
    ELSE COALESCE(NULLIF(v_row.luck_max, 0), (p_bases->>'luck_max')::int, 0)
  END;

  v_max := GREATEST(COALESCE(v_max, 0), 0);
  v_new := GREATEST(0, LEAST(v_max, v_cur + p_delta));

  IF p_stat = 'hp' THEN
    IF p_delta < 0 THEN
      IF p_kind = 'mob' THEN
        -- 怪物：HP 归零即死亡
        IF v_new <= 0 THEN
          v_status := 'dead';
          v_new := 0;
        END IF;
      ELSIF v_status <> 'dead' THEN
        IF v_max > 0 AND ABS(p_delta) >= v_max THEN
          -- 单次减少 ≥ 满血：当场死亡
          v_status := 'dead';
          v_new := 0;
        ELSE
          IF v_max > 0 AND ABS(p_delta) * 2 >= v_max THEN
            v_major := true;   -- 单次减少 ≥ 半血：重伤
          END IF;
          IF v_new <= 0 THEN
            v_status := CASE WHEN v_major THEN 'dying' ELSE 'unconscious' END;
          ELSE
            v_status := 'normal';
          END IF;
        END IF;
      END IF;
    ELSIF v_new > 0 THEN
      v_status := 'normal';
      v_major := false;
    END IF;
  END IF;

  UPDATE public.room_character_states SET
    hp = CASE WHEN p_stat = 'hp' THEN v_new ELSE hp END,
    hp_max = CASE WHEN p_stat = 'hp' THEN v_max ELSE hp_max END,
    mp = CASE WHEN p_stat = 'mp' THEN v_new ELSE mp END,
    mp_max = CASE WHEN p_stat = 'mp' THEN v_max ELSE mp_max END,
    san = CASE WHEN p_stat = 'san' THEN v_new ELSE san END,
    san_max = CASE WHEN p_stat = 'san' THEN v_max ELSE san_max END,
    luck = CASE WHEN p_stat = 'luck' THEN v_new ELSE luck END,
    luck_max = CASE WHEN p_stat = 'luck' THEN v_max ELSE luck_max END,
    character_id = COALESCE(character_id, p_character_id),
    name = COALESCE(name, p_name),
    status = v_status,
    major_wound = v_major,
    updated_at = NOW()
  WHERE room_id = p_room_id AND cid = p_cid
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'hp', v_row.hp, 'hp_max', v_row.hp_max,
    'mp', v_row.mp, 'mp_max', v_row.mp_max,
    'san', v_row.san, 'san_max', v_row.san_max,
    'luck', v_row.luck, 'luck_max', v_row.luck_max,
    'status', v_row.status, 'major_wound', v_row.major_wound,
    'value', v_new, 'max', v_max
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_room_stat(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INT, JSONB) TO authenticated;

-- ============================================
-- 24. KP 临时调整：技能数值增减 + 临时发放武器
-- ============================================
-- 与 HP / SAN 一样只写房间运行时状态，不回写角色卡设定；
-- 展示与掷骰取值时由前端把这两项叠加到角色卡上。

ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS skill_mods JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS extra_weapons JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 技能 / 属性数值临时增减（累加，仅 KP）；效果值不会低于 0
CREATE OR REPLACE FUNCTION public.apply_room_skill_mod(
  p_room_id UUID,
  p_cid TEXT,
  p_character_id TEXT,
  p_name TEXT,
  p_skill TEXT,
  p_base INT,      -- 角色卡上的基准值（用于把效果值钳制在 0 以上）
  p_delta INT      -- 本次变化量：正=提高，负=降低
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_mods JSONB;
  v_mod INT;
BEGIN
  IF NOT public.is_room_creator(p_room_id, auth.uid()) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;
  IF p_skill IS NULL OR btrim(p_skill) = '' THEN
    RAISE EXCEPTION 'invalid skill';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'invalid delta';
  END IF;

  INSERT INTO public.room_character_states (room_id, cid, character_id, name)
  VALUES (p_room_id, p_cid, p_character_id, p_name)
  ON CONFLICT (room_id, cid) DO NOTHING;

  SELECT COALESCE(skill_mods, '{}'::jsonb) INTO v_mods
    FROM public.room_character_states
    WHERE room_id = p_room_id AND cid = p_cid
    FOR UPDATE;

  v_mod := COALESCE((v_mods->>p_skill)::int, 0) + p_delta;
  v_mod := GREATEST(v_mod, -COALESCE(p_base, 0));

  IF v_mod = 0 THEN
    v_mods := v_mods - p_skill;
  ELSE
    v_mods := jsonb_set(v_mods, ARRAY[p_skill], to_jsonb(v_mod), true);
  END IF;

  UPDATE public.room_character_states
    SET skill_mods = v_mods, updated_at = NOW()
    WHERE room_id = p_room_id AND cid = p_cid;

  RETURN jsonb_build_object('skill_mods', v_mods);
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_room_skill_mod(UUID, TEXT, TEXT, TEXT, TEXT, INT, INT) TO authenticated;

-- 临时发放 / 收回武器（仅 KP）；武器对象带 id，收回时按 id 匹配
CREATE OR REPLACE FUNCTION public.apply_room_weapon(
  p_room_id UUID,
  p_cid TEXT,
  p_character_id TEXT,
  p_name TEXT,
  p_action TEXT,      -- add | remove
  p_weapon JSONB      -- add: 完整武器对象（含 id）；remove: {"id": "..."}
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_list JSONB;
  v_id TEXT;
  v_next JSONB := '[]'::jsonb;
BEGIN
  IF NOT public.is_room_creator(p_room_id, auth.uid()) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('add', 'remove') THEN
    RAISE EXCEPTION 'invalid action';
  END IF;

  INSERT INTO public.room_character_states (room_id, cid, character_id, name)
  VALUES (p_room_id, p_cid, p_character_id, p_name)
  ON CONFLICT (room_id, cid) DO NOTHING;

  SELECT COALESCE(extra_weapons, '[]'::jsonb) INTO v_list
    FROM public.room_character_states
    WHERE room_id = p_room_id AND cid = p_cid
    FOR UPDATE;

  v_id := p_weapon->>'id';

  IF p_action = 'add' THEN
    IF v_id IS NULL OR btrim(v_id) = '' OR COALESCE(p_weapon->>'name', '') = '' THEN
      RAISE EXCEPTION 'invalid weapon';
    END IF;
    -- 同 id 的旧项先移除，再追加；最多 12 件临时武器
    SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) INTO v_next
      FROM jsonb_array_elements(v_list) e
      WHERE e->>'id' IS DISTINCT FROM v_id;
    IF jsonb_array_length(v_next) >= 12 THEN
      RAISE EXCEPTION 'temporary weapon limit reached';
    END IF;
    v_next := v_next || jsonb_build_array(p_weapon);
  ELSE
    SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) INTO v_next
      FROM jsonb_array_elements(v_list) e
      WHERE e->>'id' IS DISTINCT FROM v_id;
  END IF;

  UPDATE public.room_character_states
    SET extra_weapons = v_next, updated_at = NOW()
    WHERE room_id = p_room_id AND cid = p_cid;

  RETURN jsonb_build_object('extra_weapons', v_next);
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_room_weapon(UUID, TEXT, TEXT, TEXT, TEXT, JSONB) TO authenticated;

-- ============================================
-- 25. KP 临时发放随身物品（仅 PC / KPC）
-- ============================================
-- 与临时武器一样只写房间运行时状态：房间内的角色卡视图会追加这些物品，
-- 角色管理页的角色卡保持原样。

ALTER TABLE public.room_character_states ADD COLUMN IF NOT EXISTS extra_possessions JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION public.apply_room_item(
  p_room_id UUID,
  p_cid TEXT,
  p_character_id TEXT,
  p_name TEXT,
  p_action TEXT,      -- add | remove
  p_item TEXT         -- 物品名称（纯文本，同名不重复发放）
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_list JSONB;
  v_item TEXT;
  v_next JSONB := '[]'::jsonb;
BEGIN
  IF NOT public.is_room_creator(p_room_id, auth.uid()) THEN
    RAISE EXCEPTION 'permission denied';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('add', 'remove') THEN
    RAISE EXCEPTION 'invalid action';
  END IF;
  v_item := btrim(COALESCE(p_item, ''));
  IF v_item = '' THEN
    RAISE EXCEPTION 'invalid item';
  END IF;

  INSERT INTO public.room_character_states (room_id, cid, character_id, name)
  VALUES (p_room_id, p_cid, p_character_id, p_name)
  ON CONFLICT (room_id, cid) DO NOTHING;

  SELECT COALESCE(extra_possessions, '[]'::jsonb) INTO v_list
    FROM public.room_character_states
    WHERE room_id = p_room_id AND cid = p_cid
    FOR UPDATE;

  IF p_action = 'add' THEN
    -- 同名物品不重复发放；最多 20 件临时物品
    IF v_list ? v_item THEN
      v_next := v_list;
    ELSE
      IF jsonb_array_length(v_list) >= 20 THEN
        RAISE EXCEPTION 'temporary item limit reached';
      END IF;
      v_next := v_list || to_jsonb(v_item);
    END IF;
  ELSE
    SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) INTO v_next
      FROM jsonb_array_elements_text(v_list) e
      WHERE e <> v_item;
  END IF;

  UPDATE public.room_character_states
    SET extra_possessions = v_next, updated_at = NOW()
    WHERE room_id = p_room_id AND cid = p_cid;

  RETURN jsonb_build_object('extra_possessions', v_next);
END;
$$;

GRANT EXECUTE ON FUNCTION public.apply_room_item(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
