/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, createRouter } from '@songloft/plugin-sdk';

const router = createRouter();

const PLUGIN_ID = 'dueros-private-bridge';

const STORAGE_KEYS = {
  PAT: 'dueros_pat_info',
  CONFIG: 'dueros_config',
  LOGS: 'dueros_debug_logs',
  QUEUES: 'dueros_play_queues',
  APP_ID: 'dueros_application_id',
};

const DEFAULT_KEYWORDS = {
  song: '歌曲',
  playlist: '歌单',
  artist: '歌手',
};

interface PatInfo {
  id: string;
  name: string;
  prefix: string;
  token: string;
  created_at: string;
  last_used_at?: string | null;
  revoked_at?: string | null;
}

interface PluginConfig {
  publicBaseUrl: string;
  songKeywords: string;
  playlistKeywords: string;
  artistKeywords: string;
}

interface SongItem {
  id: number;
  title: string;
  artist?: string;
  type?: string;
  duration?: number; // 单位：秒
}

interface QueueSong {
  id: number;
  title: string;
  artist?: string;
  type?: string;
  duration?: number; // 单位：秒
  token: string;
}

interface DeviceQueue {
  label: string;
  baseUrl: string;
  songs: QueueSong[];
  currentIndex: number;
  lastOffsetMs: number;
  retriedCurrent: boolean;
  failCount: number;
  updatedAt: number;
}

interface DebugLogItem {
  requestId: string;
  time: string;
  deviceId: string;
  reqType: string;
  rawQuery: string;
  intentName: string;
  slotValue: string;
  reqToken: string;
  offsetMs: number;
  playerActivity: string;
  playerToken: string;
  errorType: string;
  errorMessage: string;
  pluginAction: string;
  steps: string[];
  audioUrl: string;
  speechText: string;
  requestBody: unknown;
  responseBody: unknown;
}

const externalHandlers: Record<string, string> = {};

async function loadApplicationId(): Promise<string> {
  const id = (await songloft.storage.get(STORAGE_KEYS.APP_ID)) as string | null;
  return String(id || '').trim();
}

async function saveApplicationId(appId: string): Promise<void> {
  const trimmed = appId.trim();
  if (!trimmed) return;
  const existing = await loadApplicationId();
  if (existing !== trimmed) {
    await songloft.storage.set(STORAGE_KEYS.APP_ID, trimmed);
  }
}

function parseKeywordList(raw: string | undefined, fallback: string): string[] {
  const list = String(raw || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return [fallback];
  return Array.from(new Set(list));
}

function buildDynamicWelcome(config: PluginConfig): string {
  const songKw = parseKeywordList(config.songKeywords, DEFAULT_KEYWORDS.song)[0];
  const playlistKw = parseKeywordList(config.playlistKeywords, DEFAULT_KEYWORDS.playlist)[0];
  const artistKw = parseKeywordList(config.artistKeywords, DEFAULT_KEYWORDS.artist)[0];

  const tips = [
    `请直接说${songKw}加歌名`,
    `请直接说${playlistKw}加歌单名称`,
    `请直接说${artistKw}加歌手名字`,
  ];
  const pick = tips[Math.floor(Math.random() * tips.length)];
  return `成功连接Song Loft。${pick}`;
}

function buildDynamicReprompt(config: PluginConfig): string {
  const songKw = parseKeywordList(config.songKeywords, DEFAULT_KEYWORDS.song)[0];
  const playlistKw = parseKeywordList(config.playlistKeywords, DEFAULT_KEYWORDS.playlist)[0];
  const artistKw = parseKeywordList(config.artistKeywords, DEFAULT_KEYWORDS.artist)[0];
  return `想听什么？可以直接说${songKw}加歌名、${playlistKw}加歌单名称或${artistKw}加歌手名字。`;
}

function buildExpectResponse(config?: PluginConfig): Array<{ type: 'PlainText'; text: string }> | undefined {
  if (!config) return undefined;
  const words = [
    ...parseKeywordList(config.songKeywords, DEFAULT_KEYWORDS.song),
    ...parseKeywordList(config.playlistKeywords, DEFAULT_KEYWORDS.playlist),
    ...parseKeywordList(config.artistKeywords, DEFAULT_KEYWORDS.artist),
  ];
  const unique = Array.from(new Set(words)).filter(Boolean);
  if (unique.length === 0) return undefined;
  return unique.map((text) => ({ type: 'PlainText' as const, text }));
}

function buildPlayerInfo(song?: Pick<QueueSong, 'title' | 'artist' | 'duration'>) {
  return undefined;
}

function getSlotValue(slots: any, name: string): string {
  if (!slots) return '';
  if (Array.isArray(slots)) {
    const found = slots.find((s) => s?.name === name);
    return found?.value !== undefined ? String(found.value).trim() : '';
  }
  const slot = slots[name];
  if (slot && typeof slot === 'object') {
    return slot.value !== undefined ? String(slot.value).trim() : '';
  }
  return slot !== undefined ? String(slot).trim() : '';
}

function parseDurationToMs(raw: string): number | null {
  if (!raw) return null;
  let str = raw.trim();

  // 兼容百度将时间槽位封装为 JSON 字符串的情况
  if (str.startsWith('{')) {
    try {
      const obj = JSON.parse(str);
      if (typeof obj.seconds === 'number') return obj.seconds * 1000;
      if (typeof obj.time_delta === 'number') return obj.time_delta * 1000;
      if (typeof obj.value === 'string' || typeof obj.value === 'number') {
        str = String(obj.value).trim();
      }
    } catch {
      // 忽略解析失败，继续按文本解析
    }
  }

  // 纯数字默认按秒处理
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    return Math.round(Number(str) * 1000);
  }

  // ISO-8601 时长，如 PT1M30S / PT45S
  const iso = str.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (iso && (iso[1] || iso[2] || iso[3])) {
    const h = Number(iso[1] || 0);
    const m = Number(iso[2] || 0);
    const s = Number(iso[3] || 0);
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }

  // HH:MM:SS 或 MM:SS
  const colon = str.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
  if (colon) {
    if (colon[3] !== undefined) {
      return (Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3])) * 1000;
    }
    return (Number(colon[1]) * 60 + Number(colon[2])) * 1000;
  }

  // 中文数字时长，如 1分30秒 / 2分钟 / 30秒
  let totalSec = 0;
  let matchedCn = false;
  const hMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:小时|时)/);
  const mMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:分钟|分)/);
  const sMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:秒钟|秒)/);
  if (hMatch) {
    totalSec += Number(hMatch[1]) * 3600;
    matchedCn = true;
  }
  if (mMatch) {
    totalSec += Number(mMatch[1]) * 60;
    matchedCn = true;
  }
  if (sMatch) {
    totalSec += Number(sMatch[1]);
    matchedCn = true;
  }
  if (matchedCn) {
    return Math.round(totalSec * 1000);
  }

  return null;
}

function parsePercentRatio(raw: string): number | null {
  if (!raw) return null;
  const str = raw.trim();
  const m = str.match(/(\d+(?:\.\d+)?)\s*%?/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  if (str.includes('%') || val > 1) {
    return Math.min(1, val / 100);
  }
  return Math.min(1, val);
}

function formatClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

async function getAuthHeader(req: HTTPRequest): Promise<string> {
  const headers = req.headers || {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization') {
      return String(headers[key]);
    }
  }
  const token = await songloft.plugin.getToken();
  return `Bearer ${token}`;
}

async function loadConfig(): Promise<PluginConfig> {
  const cfg = (await songloft.storage.get(STORAGE_KEYS.CONFIG)) as Partial<PluginConfig> | null;
  return {
    publicBaseUrl: (cfg?.publicBaseUrl || '').trim().replace(/\/+$/, ''),
    songKeywords: (cfg?.songKeywords || '').trim() || DEFAULT_KEYWORDS.song,
    playlistKeywords: (cfg?.playlistKeywords || '').trim() || DEFAULT_KEYWORDS.playlist,
    artistKeywords: (cfg?.artistKeywords || '').trim() || DEFAULT_KEYWORDS.artist,
  };
}

async function loadLogs(): Promise<DebugLogItem[]> {
  const logs = (await songloft.storage.get(STORAGE_KEYS.LOGS)) as DebugLogItem[] | null;
  return Array.isArray(logs) ? logs : [];
}

async function appendLog(item: DebugLogItem): Promise<void> {
  const logs = await loadLogs();
  logs.unshift(item);
  if (logs.length > 50) logs.length = 50;
  await songloft.storage.set(STORAGE_KEYS.LOGS, logs);
}

async function loadAllQueues(): Promise<Record<string, DeviceQueue>> {
  const data = (await songloft.storage.get(STORAGE_KEYS.QUEUES)) as Record<string, DeviceQueue> | null;
  return data && typeof data === 'object' ? data : {};
}

async function getDeviceQueue(deviceId: string): Promise<DeviceQueue | null> {
  const all = await loadAllQueues();
  return all[deviceId] || null;
}

async function saveDeviceQueue(deviceId: string, queue: DeviceQueue): Promise<void> {
  const all = await loadAllQueues();
  all[deviceId] = queue;
  await songloft.storage.set(STORAGE_KEYS.QUEUES, all);
}

async function clearDeviceQueue(deviceId: string): Promise<void> {
  const all = await loadAllQueues();
  delete all[deviceId];
  await songloft.storage.set(STORAGE_KEYS.QUEUES, all);
}

async function resolvePublicBaseUrl(req: HTTPRequest, config: PluginConfig): Promise<string> {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }

  const headers = req.headers || {};
  const getHeader = (name: string): string => {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === name) return String(headers[k]).split(',')[0].trim();
    }
    return '';
  };

  const host = getHeader('x-forwarded-host') || getHeader('host');
  if (host) {
    const proto = getHeader('x-forwarded-proto') || 'https';
    return `${proto}://${host}`.replace(/\/+$/, '');
  }

  return (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
}

// 严格按前端配置的口令做长词优先前缀匹配，不做猜测性截断
function parseCommand(
  original: string,
  slotValue: string,
  config: PluginConfig,
): {
  action: 'playlist' | 'artist' | 'song';
  keyword: string;
  matchedByKeyword: boolean;
} {
  const taggedKeywords: Array<{ action: 'playlist' | 'artist' | 'song'; kw: string }> = [
    ...parseKeywordList(config.playlistKeywords, DEFAULT_KEYWORDS.playlist).map((kw) => ({
      action: 'playlist' as const,
      kw,
    })),
    ...parseKeywordList(config.artistKeywords, DEFAULT_KEYWORDS.artist).map((kw) => ({
      action: 'artist' as const,
      kw,
    })),
    ...parseKeywordList(config.songKeywords, DEFAULT_KEYWORDS.song).map((kw) => ({
      action: 'song' as const,
      kw,
    })),
  ].sort((a, b) => b.kw.length - a.kw.length);

  for (const { action, kw } of taggedKeywords) {
    if (original.startsWith(kw)) {
      return { action, keyword: original.slice(kw.length).trim(), matchedByKeyword: true };
    }
    if (slotValue.startsWith(kw)) {
      return { action, keyword: slotValue.slice(kw.length).trim(), matchedByKeyword: true };
    }
  }

  // 兼容一句话直达（如“让桥接器歌单伍佰”，slotValue 为“伍佰”）
  if (slotValue) {
    for (const { action, kw } of taggedKeywords) {
      if (original.includes(kw + slotValue)) {
        return { action, keyword: slotValue, matchedByKeyword: true };
      }
    }
  }

  return {
    action: 'song',
    keyword: (slotValue || original).trim(),
    matchedByKeyword: false,
  };
}

function normalizeSongs(rawList: any[]): SongItem[] {
  return rawList
    .map((s) => ({
      id: Number(s.id ?? s.song_id),
      title: String(s.title || s.name || '未知歌曲'),
      artist: s.artist ? String(s.artist) : '',
      type: s.type ? String(s.type) : 'unknown',
      duration: Number(s.duration) > 0 ? Number(s.duration) : undefined,
    }))
    .filter((s) => Number.isFinite(s.id) && s.id > 0);
}

function sortLocalFirst(songs: SongItem[]): SongItem[] {
  return [...songs].sort((a, b) => {
    const aLocal = a.type === 'local' ? 0 : 1;
    const bLocal = b.type === 'local' ? 0 : 1;
    return aLocal - bLocal;
  });
}

async function searchSongsByKeyword(keyword: string, token: string): Promise<SongItem[]> {
  const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
  const url = `${hostUrl}/api/v1/songs?limit=300&offset=0&type=local,remote&keyword=${encodeURIComponent(keyword)}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`搜索歌曲失败 (${resp.status})`);
  }
  const data = (await resp.json()) as any;
  const raw: any[] = Array.isArray(data) ? data : data?.songs || data?.data || [];
  return sortLocalFirst(normalizeSongs(raw));
}

async function searchSongsByArtist(artist: string, token: string): Promise<SongItem[]> {
  const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
  const url = `${hostUrl}/api/v1/songs?limit=300&offset=0&type=local,remote&exclude_playlist_labels=hidden,audiobook&artist=${encodeURIComponent(artist)}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    throw new Error(`搜索歌手失败 (${resp.status})`);
  }
  const data = (await resp.json()) as any;
  const raw: any[] = Array.isArray(data) ? data : data?.songs || data?.data || [];
  const exactList = normalizeSongs(raw);
  if (exactList.length > 0) {
    return sortLocalFirst(exactList);
  }

  // 精确 artist 参数无结果时（如库中歌手名为“伍佰 & China Blue”），降级按关键词查并筛选歌手字段
  const fallbackList = await searchSongsByKeyword(artist, token);
  const kw = artist.toLowerCase();
  const filtered = fallbackList.filter((s) => (s.artist || '').toLowerCase().includes(kw));
  return sortLocalFirst(filtered);
}

async function searchPlaylistSongs(
  keyword: string,
  token: string,
): Promise<{ playlistName: string; songs: SongItem[] } | null> {
  const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${token}` };

  const listUrl = `${hostUrl}/api/v1/playlists?limit=20&offset=0&keyword=${encodeURIComponent(keyword)}`;
  const listResp = await fetch(listUrl, { method: 'GET', headers });
  if (!listResp.ok) {
    throw new Error(`获取歌单列表失败 (${listResp.status})`);
  }

  const listData = (await listResp.json()) as any;
  const playlists: Array<{ id: number | string; name?: string; title?: string }> = Array.isArray(listData)
    ? listData
    : listData?.playlists || listData?.data || listData?.items || [];

  if (playlists.length === 0) return null;

  const kw = keyword.toLowerCase();
  const matched =
    playlists.find((p) => (p.name || p.title || '').toLowerCase() === kw) ||
    playlists.find((p) => (p.name || p.title || '').toLowerCase().includes(kw)) ||
    playlists[0];

  const playlistName = matched.name || matched.title || keyword;

  const songsResp = await fetch(`${hostUrl}/api/v1/playlists/${matched.id}/songs?limit=300`, {
    method: 'GET',
    headers,
  });
  if (!songsResp.ok) {
    throw new Error(`获取歌单歌曲失败 (${songsResp.status})`);
  }

  const songsData = (await songsResp.json()) as any;
  const rawSongs: any[] = Array.isArray(songsData)
    ? songsData
    : songsData?.songs || songsData?.tracks || songsData?.data || [];

  return { playlistName, songs: normalizeSongs(rawSongs) };
}

function makeAudioUrl(baseUrl: string, songId: number, token: string): string {
  return `${baseUrl}/api/v1/songs/${songId}/play?access_token=${token}`;
}

async function revokePat(hostUrl: string, authHeader: string, id: string): Promise<void> {
  const resp = await fetch(`${hostUrl}/api/v1/auth/personal-tokens/${id}`, {
    method: 'DELETE',
    headers: { Authorization: authHeader },
  });
  if (!resp.ok && resp.status !== 204 && resp.status !== 404) {
    const errText = await resp.text();
    songloft.log.warn(`撤销旧 Token (${id}) 失败 (${resp.status}): ${errText}`);
  }
}

async function ensureValidPat(authHeader: string, forceRenew = false): Promise<{
  pat: PatInfo;
  status: 'valid' | 'created' | 'renewed';
}> {
  const hostUrl = await songloft.plugin.getHostUrl();
  const saved = (await songloft.storage.get(STORAGE_KEYS.PAT)) as PatInfo | null;

  let matched: Partial<PatInfo> | undefined;
  if (saved?.id) {
    const listResp = await fetch(`${hostUrl}/api/v1/auth/personal-tokens?limit=100&offset=0`, {
      method: 'GET',
      headers: { Authorization: authHeader },
    });
    if (listResp.ok) {
      const data = (await listResp.json()) as { tokens?: Array<Partial<PatInfo>> };
      matched = (data.tokens || []).find((t) => t.id === saved.id);
    }
  }

  const isSavedValid = Boolean(saved?.token && matched && matched.revoked_at === null);

  if (!forceRenew && isSavedValid) {
    const updated: PatInfo = {
      ...saved!,
      last_used_at: matched!.last_used_at ?? null,
      revoked_at: null,
    };
    await songloft.storage.set(STORAGE_KEYS.PAT, updated);
    return { pat: updated, status: 'valid' };
  }

  if (forceRenew && isSavedValid && saved?.id) {
    await revokePat(hostUrl, authHeader, saved.id);
  }

  const createResp = await fetch(`${hostUrl}/api/v1/auth/personal-tokens`, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: PLUGIN_ID }),
  });

  if (!createResp.ok) {
    const errText = await createResp.text();
    throw new Error(`创建永久 Token 失败 (${createResp.status}): ${errText}`);
  }

  const created = (await createResp.json()) as PatInfo;
  await songloft.storage.set(STORAGE_KEYS.PAT, created);
  return { pat: created, status: saved ? 'renewed' : 'created' };
}

async function ensurePluginKeepAlive(authHeader: string): Promise<void> {
  try {
    const hostUrl = (await songloft.plugin.getHostUrl()).replace(/\/+$/, '');
    const endpoint = `${hostUrl}/api/v1/settings/plugin-keep-alive`;

    const getResp = await fetch(endpoint, {
      method: 'GET',
      headers: { Authorization: authHeader },
    });
    if (!getResp.ok) {
      songloft.log.warn(`检查 plugin-keep-alive 失败 (${getResp.status})`);
      return;
    }

    const data = (await getResp.json()) as { plugins?: unknown };
    if (!Array.isArray(data?.plugins)) {
      songloft.log.warn('plugin-keep-alive 返回格式异常，跳过自动写入以防覆盖');
      return;
    }

    const currentPlugins = data.plugins.map((p) => String(p).trim()).filter(Boolean);
    if (currentPlugins.includes(PLUGIN_ID)) {
      return;
    }

    const nextPlugins = [...currentPlugins, PLUGIN_ID];
    const putResp = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ plugins: nextPlugins }),
    });

    if (putResp.ok) {
      songloft.log.info(`已自动将 ${PLUGIN_ID} 加入常驻运行列表`);
    } else {
      const errText = await putResp.text();
      songloft.log.warn(`自动添加 plugin-keep-alive 失败 (${putResp.status}): ${errText}`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    songloft.log.warn(`静默检查常驻运行异常: ${msg}`);
  }
}

// === DuerOS 官方规范响应构造器 ===

function buildDuerPayload(
  text: string,
  options?: {
    audioUrl?: string;
    streamToken?: string;
    offsetMs?: number;
    repromptText?: string;
    song?: Pick<QueueSong, 'title' | 'artist' | 'duration'>;
    config?: PluginConfig;
    sessionAttrs?: Record<string, unknown>;
  },
) {
  const audioUrl = options?.audioUrl;
  const isPlayingAudio = Boolean(audioUrl);
  const offsetMs = options?.offsetMs ?? 0;
  const repromptText = options?.repromptText || '想听什么歌？请直接说歌曲加歌名。';
  const expectResponse = !isPlayingAudio ? buildExpectResponse(options?.config) : undefined;

  const response: Record<string, unknown> = {
    directives: [],
    outputSpeech: { type: 'PlainText', text },
    card: { type: 'txt', content: text },
    shouldEndSession: false,
    expectSpeech: !isPlayingAudio,
    needDetermine: false,
    fallBack: false,
  };

  if (!isPlayingAudio) {
    response.reprompt = {
      outputSpeech: { type: 'PlainText', text: repromptText },
    };
  } else {
    const playerInfo = buildPlayerInfo(options?.song);
    const audioItem: Record<string, unknown> = {
      stream: {
        url: audioUrl,
        streamFormat: 'AUDIO_MP3',
        token: options?.streamToken || String(Date.now()),
        offsetInMilliSeconds: Math.max(0, Math.floor(offsetMs)),
      },
    };
    if (playerInfo) {
      audioItem.playerInfo = playerInfo;
    }
    response.directives = [
      {
        type: 'AudioPlayer.Play',
        playBehavior: 'REPLACE_ALL',
        audioItem,
      },
    ];
  }

  return {
    version: '2.0',
    context: expectResponse ? { expectResponse } : {},
    session: { attributes: options?.sessionAttrs || {} },
    response,
  };
}

function buildSilentReplacePayload(
  audioUrl: string,
  streamToken: string,
  offsetMs = 0,
  song?: Pick<QueueSong, 'title' | 'artist' | 'duration'>,
  sessionAttrs: Record<string, unknown> = {},
) {
  const playerInfo = buildPlayerInfo(song);
  const audioItem: Record<string, unknown> = {
    stream: {
      url: audioUrl,
      streamFormat: 'AUDIO_MP3',
      token: streamToken,
      offsetInMilliSeconds: Math.max(0, Math.floor(offsetMs)),
    },
  };
  if (playerInfo) {
    audioItem.playerInfo = playerInfo;
  }

  return {
    version: '2.0',
    context: {},
    session: { attributes: sessionAttrs },
    response: {
      shouldEndSession: false,
      expectSpeech: false,
      needDetermine: false,
      fallBack: false,
      directives: [
        {
          type: 'AudioPlayer.Play',
          playBehavior: 'REPLACE_ALL',
          audioItem,
        },
      ],
    },
  };
}

function buildEnqueuePayload(
  audioUrl: string,
  token: string,
  expectedPreviousToken: string,
  song?: Pick<QueueSong, 'title' | 'artist' | 'duration'>,
  sessionAttrs: Record<string, unknown> = {},
) {
  const playerInfo = buildPlayerInfo(song);
  const audioItem: Record<string, unknown> = {
    stream: {
      url: audioUrl,
      streamFormat: 'AUDIO_MP3',
      token,
      expectedPreviousToken,
      offsetInMilliSeconds: 0,
    },
  };
  if (playerInfo) {
    audioItem.playerInfo = playerInfo;
  }

  return {
    version: '2.0',
    context: {},
    session: { attributes: sessionAttrs },
    response: {
      shouldEndSession: false,
      expectSpeech: false,
      needDetermine: false,
      fallBack: false,
      directives: [
        {
          type: 'AudioPlayer.Play',
          playBehavior: 'ENQUEUE',
          audioItem,
        },
      ],
    },
  };
}

function buildStopPayload(
  endSession = false,
  options?: {
    text?: string;
    expectSpeech?: boolean;
    repromptText?: string;
    config?: PluginConfig;
    sessionAttrs?: Record<string, unknown>;
  },
) {
  const expectSpeech = Boolean(!endSession && options?.expectSpeech);
  const expectResponse = expectSpeech ? buildExpectResponse(options?.config) : undefined;
  const response: Record<string, unknown> = {
    shouldEndSession: endSession,
    expectSpeech,
    needDetermine: false,
    fallBack: false,
    directives: [{ type: 'AudioPlayer.Stop' }],
  };

  if (options?.text) {
    response.outputSpeech = { type: 'PlainText', text: options.text };
    response.card = { type: 'txt', content: options.text };
  }

  if (expectSpeech) {
    response.reprompt = {
      outputSpeech: {
        type: 'PlainText',
        text: options?.repromptText || '想听什么歌？请直接说歌曲加歌名。',
      },
    };
  }

  return {
    version: '2.0',
    context: expectResponse ? { expectResponse } : {},
    session: { attributes: endSession ? {} : options?.sessionAttrs || {} },
    response,
  };
}

function buildEventAckPayload(sessionAttrs: Record<string, unknown> = {}, endSession = false) {
  return {
    version: '2.0',
    context: {},
    session: { attributes: endSession ? {} : sessionAttrs },
    response: {
      directives: [],
      shouldEndSession: endSession,
      expectSpeech: false,
      needDetermine: false,
      fallBack: false,
    },
  };
}

// === 前端管理 API ===

router.get('/api/status', async (req) => {
  try {
    const authHeader = await getAuthHeader(req);
    const { pat, status } = await ensureValidPat(authHeader, false);
    await ensurePluginKeepAlive(authHeader);
    const config = await loadConfig();
    const applicationId = await loadApplicationId();
    return jsonResponse({ ok: true, status, pat, config, applicationId });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    songloft.log.error(`status error: ${msg}`);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: msg }),
    };
  }
});

router.post('/api/token/renew', async (req) => {
  try {
    const authHeader = await getAuthHeader(req);
    const { pat, status } = await ensureValidPat(authHeader, true);
    return jsonResponse({ ok: true, status, pat });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: msg }),
    };
  }
});

router.post('/api/config', async (req) => {
  const existing = await loadConfig();
  const body = req.body ? (JSON.parse(String(req.body)) as Partial<PluginConfig>) : {};
  const config: PluginConfig = {
    publicBaseUrl:
      body.publicBaseUrl !== undefined
        ? String(body.publicBaseUrl).trim().replace(/\/+$/, '')
        : existing.publicBaseUrl,
    songKeywords:
      body.songKeywords !== undefined
        ? String(body.songKeywords).trim() || DEFAULT_KEYWORDS.song
        : existing.songKeywords,
    playlistKeywords:
      body.playlistKeywords !== undefined
        ? String(body.playlistKeywords).trim() || DEFAULT_KEYWORDS.playlist
        : existing.playlistKeywords,
    artistKeywords:
      body.artistKeywords !== undefined
        ? String(body.artistKeywords).trim() || DEFAULT_KEYWORDS.artist
        : existing.artistKeywords,
  };
  await songloft.storage.set(STORAGE_KEYS.CONFIG, config);
  return jsonResponse({ ok: true, config });
});

router.get('/api/logs', async () => {
  const logs = await loadLogs();
  const queues = await loadAllQueues();
  const applicationId = await loadApplicationId();
  return jsonResponse({ ok: true, logs, queues, applicationId });
});

router.post('/api/logs/clear', async () => {
  await songloft.storage.set(STORAGE_KEYS.LOGS, []);
  return jsonResponse({ ok: true });
});

router.post('/api/queues/clear', async () => {
  await songloft.storage.set(STORAGE_KEYS.QUEUES, {});
  return jsonResponse({ ok: true });
});

// === 百度小度云端 Webhook ===

router.post('/webhook', async (req) => {
  let payload: Record<string, any> = {};
  try {
    payload = req.body ? JSON.parse(String(req.body)) : {};
  } catch {
    payload = { raw: String(req.body || '') };
  }

  const rawSessionAttrs = payload?.session?.attributes;
  const sessionAttrs: Record<string, unknown> =
    rawSessionAttrs && typeof rawSessionAttrs === 'object' && !Array.isArray(rawSessionAttrs)
      ? { ...rawSessionAttrs }
      : {};

  const requestId: string = String(
    payload?.request?.requestId || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
  );
  const userId: string = payload?.context?.System?.user?.userId || '';
  const deviceId: string = payload?.context?.System?.device?.deviceId || userId || 'default';
  const reqType: string = payload?.request?.type || 'Unknown';
  const original: string = String(payload?.request?.query?.original || '').trim();
  const reqToken: string = String(payload?.request?.token || '');
  const contextAudio = payload?.context?.AudioPlayer || {};
  const playerActivity: string = String(contextAudio.playActivity || '');
  const playerToken: string = String(contextAudio.token || '');
  const offsetMs: number = Number(
    payload?.request?.offsetInMilliSeconds ??
      payload?.request?.offsetInMilliSecond ??
      contextAudio.offsetInMilliSeconds ??
      contextAudio.offsetInMilliSecond ??
      0,
  );

  const errObj = payload?.request?.error || {};
  let errorType: string = String(errObj.type || payload?.request?.reason || '');
  let errorMessage: string = String(errObj.message || '');

  const intent = payload?.request?.intents?.[0];
  const intentName: string = intent?.name || '';
  const slotValue: string = getSlotValue(intent?.slots, 'sys.wildcard-slot');

  let pluginAction = '默认兜底回复';
  const steps: string[] = [];
  let sentAudioUrl = '';
  let sentSpeechText = '';
  let respPayload: Record<string, unknown> = buildDuerPayload('我没太听懂，请再说一次想听的歌。', {
    sessionAttrs,
  });

  try {
    const applicationId: string = String(
      payload?.context?.System?.application?.applicationId || '',
    ).trim();
    if (applicationId) {
      await saveApplicationId(applicationId);
    }
    const config = await loadConfig();
    const repromptText = buildDynamicReprompt(config);
    const pat = (await songloft.storage.get(STORAGE_KEYS.PAT)) as PatInfo | null;
    const token = pat?.token || (await songloft.plugin.getToken());

    if (reqType === 'AudioPlayer.PlaybackStarted') {
      const queue = await getDeviceQueue(deviceId);
      if (reqToken) {
        sessionAttrs.token = reqToken;
        sessionAttrs.offsetInMilliSeconds = offsetMs > 0 ? offsetMs : 0;
      }
      if (queue && reqToken) {
        const idx = queue.songs.findIndex((s) => s.token === reqToken);
        if (idx >= 0) {
          const cur = queue.songs[idx];
          queue.currentIndex = idx;
          queue.lastOffsetMs = offsetMs > 0 ? offsetMs : 0;
          queue.retriedCurrent = false;
          queue.failCount = 0;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
          pluginAction = `成功起播 [${idx + 1}/${queue.songs.length}] ${cur.title}`;
          steps.push(`音箱确认开始播放 #${idx + 1}《${cur.title}》(songId: ${cur.id})`);
          steps.push('已重置重试/失败计数，并保持会话');
        } else {
          pluginAction = `起播成功 (token: ${reqToken})`;
          steps.push(`收到起播回调 token=${reqToken}，不在当前队列列表中`);
        }
      } else {
        pluginAction = `起播成功 (token: ${reqToken})`;
      }
      respPayload = buildEventAckPayload(sessionAttrs, false);
    } else if (reqType === 'AudioPlayer.PlaybackStopped') {
      const queue = await getDeviceQueue(deviceId);
      if (reqToken) {
        sessionAttrs.token = reqToken;
      }
      if (queue) {
        if (offsetMs > 0) {
          queue.lastOffsetMs = offsetMs;
        }
        sessionAttrs.offsetInMilliSeconds = queue.lastOffsetMs;
        queue.updatedAt = Date.now();
        await saveDeviceQueue(deviceId, queue);
        pluginAction = `记录暂停断点 (${Math.floor(queue.lastOffsetMs / 1000)}秒，保持会话)`;
        steps.push(`播放器已暂停/停止，当前保留断点 ${queue.lastOffsetMs}ms（本次上报 ${offsetMs}ms）`);
      } else {
        pluginAction = '播放器停止 (无活动队列)';
      }
      respPayload = buildEventAckPayload(sessionAttrs, false);
    } else if (reqType === 'AudioPlayer.PlaybackNearlyFinished') {
      const queue = await getDeviceQueue(deviceId);
      if (queue && reqToken) {
        const idx = queue.songs.findIndex((s) => s.token === reqToken);
        const nextSong = idx >= 0 ? queue.songs[idx + 1] : undefined;
        if (nextSong) {
          const baseUrl = queue.baseUrl || (await resolvePublicBaseUrl(req, config));
          sentAudioUrl = makeAudioUrl(baseUrl, nextSong.id, token);
          respPayload = buildEnqueuePayload(sentAudioUrl, nextSong.token, reqToken, nextSong, sessionAttrs);
          pluginAction = `无缝预加载下一首 [${idx + 2}/${queue.songs.length}] ${nextSong.title}`;
          steps.push(
            `当前 #${idx + 1} 即将播完，下发 ENQUEUE 预加载 #${idx + 2}《${nextSong.title}》(id: ${nextSong.id})`,
          );
        } else {
          pluginAction = '即将播完 (已是队列最后一首，不追加)';
          steps.push('当前已是队列末尾，等待 PlaybackFinished 播报结束提示');
          respPayload = buildEventAckPayload(sessionAttrs, false);
        }
      } else {
        pluginAction = '即将播完 (无匹配队列)';
        respPayload = buildEventAckPayload(sessionAttrs, false);
      }
    } else if (reqType === 'AudioPlayer.PlaybackFinished') {
      const queue = await getDeviceQueue(deviceId);
      if (queue && reqToken) {
        const idx = queue.songs.findIndex((s) => s.token === reqToken);
        const isLast = idx >= 0 && idx === queue.songs.length - 1;
        if (isLast) {
          await clearDeviceQueue(deviceId);
          sentSpeechText = `${queue.label}已全部播放完毕，还想听什么？`;
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
          pluginAction = '队列全部播完，下发结束提示语';
          steps.push(`最后一首 #${idx + 1} 播放完毕，已清空设备队列并播报提示`);
        } else {
          pluginAction = `单曲播完 [#${idx + 1}]，切向已预加载的下一首`;
          respPayload = buildEventAckPayload(sessionAttrs, false);
        }
      } else {
        pluginAction = '单曲自然播完';
        respPayload = buildEventAckPayload(sessionAttrs, false);
      }
    } else if (reqType === 'AudioPlayer.PlaybackFailed') {
      const baseUrl = await resolvePublicBaseUrl(req, config);
      const queue = await getDeviceQueue(deviceId);
      let handled = false;
      steps.push(`音箱上报播放失败 token=${reqToken}, 错误类型=${errorType}`);

      if (queue) {
        const idx = reqToken ? queue.songs.findIndex((s) => s.token === reqToken) : queue.currentIndex;
        const curIdx = idx >= 0 ? idx : queue.currentIndex;
        const curSong = queue.songs[curIdx];

        // L1：原地重试 1 次（应对冷盘唤醒或网络抖动）
        if (curSong && !queue.retriedCurrent) {
          queue.retriedCurrent = true;
          const retryToken = `${curSong.token}_r1`;
          curSong.token = retryToken;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
          sentAudioUrl = makeAudioUrl(baseUrl, curSong.id, token);
          respPayload = buildSilentReplacePayload(sentAudioUrl, retryToken, 0, curSong, sessionAttrs);
          pluginAction = `[容错L1-原地重试] 重新拉取《${curSong.title}》(id:${curSong.id})`;
          steps.push(`首次失败，执行原地重试 (新token: ${retryToken})`);
          handled = true;
        } else if (queue.failCount < 3 && queue.songs[curIdx + 1]) {
          // L2：自动跳过坏歌切至下一首（最多连续跳 3 首）
          const nextSong = queue.songs[curIdx + 1];
          queue.currentIndex = curIdx + 1;
          queue.retriedCurrent = false;
          queue.failCount += 1;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
          sentAudioUrl = makeAudioUrl(baseUrl, nextSong.id, token);
          respPayload = buildSilentReplacePayload(sentAudioUrl, nextSong.token, 0, nextSong, sessionAttrs);
          pluginAction = `[容错L2-跳下一首] 跳过失败曲，切至 #${curIdx + 2}《${nextSong.title}》(连跳:${queue.failCount}/3)`;
          steps.push(
            `重试后仍失败，自动跳过《${curSong?.title}》，切换至 #${curIdx + 2}《${nextSong.title}》(id:${nextSong.id})`,
          );
          handled = true;
        } else {
          steps.push(`队列已无下一首或连续失败达上限(failCount=${queue.failCount})`);
        }
      } else {
        steps.push('当前设备无活动播放队列');
      }

      if (!handled) {
        pluginAction = '播放失败且已达容错上限，停止续播';
        steps.push('未继续下发音频，避免死循环');
        respPayload = buildEventAckPayload(sessionAttrs, false);
      }
    } else if (reqType === 'SessionEndedRequest') {
      pluginAction = `对话窗口结束 (原因: ${errorType || '未知'})`;
      steps.push(`百度通知对话 Session 结束，reason=${errorType || 'NONE'}`);
      respPayload = buildEventAckPayload({}, true);
    } else if (reqType.startsWith('AudioPlayer.')) {
      pluginAction = `忽略播放器事件 (${reqType})`;
      respPayload = buildEventAckPayload(sessionAttrs, false);
    } else if (reqType === 'LaunchRequest') {
      sentSpeechText = buildDynamicWelcome(config);
      pluginAction = '技能唤醒成功，开麦等待点歌';
      steps.push('收到 LaunchRequest，随机生成动态口令欢迎语并开启收音窗口');
      respPayload = buildDuerPayload(sentSpeechText, {
        repromptText,
        config,
        sessionAttrs,
      });
    } else if (reqType === 'IntentRequest') {
      const isPauseByText = /(暂停|先停一下|停一下)/.test(original);
      const isExitByText = /(退出|关闭|再见|拜拜)/.test(original);
      const isPause =
        intentName === 'ai.dueros.common.pause_intent' ||
        intentName === 'ai.dueros.music.pause' ||
        (intentName === 'ai.dueros.common.stop_intent' && isPauseByText);
      const isExit =
        !isPause &&
        (intentName === 'ai.dueros.common.cancel_intent' ||
          ((intentName === 'ai.dueros.common.stop_intent' ||
            intentName === 'ai.dueros.music.stop') &&
            isExitByText));
      const isStop =
        !isPause &&
        !isExit &&
        (intentName === 'ai.dueros.common.stop_intent' ||
          intentName === 'ai.dueros.music.stop');
      const isContinue =
        intentName === 'ai.dueros.common.continue_intent' ||
        intentName === 'ai.dueros.music.continue';
      const isNext =
        intentName === 'ai.dueros.common.next_intent' ||
        intentName === 'ai.dueros.music.next';
      const isPrev =
        intentName === 'ai.dueros.common.previous_intent' ||
        intentName === 'ai.dueros.music.previous';
      const isRepeat = intentName === 'ai.dueros.music.repeat';
      const isFavorite = intentName === 'ai.dueros.music.favorite';
      const hasSeekSlots = Boolean(
        getSlotValue(intent?.slots, 'time') ||
          getSlotValue(intent?.slots, 'percent') ||
          getSlotValue(intent?.slots, 'action'),
      );
      const isSeek =
        intentName === 'ai.dueros.music.set_move' ||
        intentName === 'ai.dueros.music.set_move_to' ||
        intentName === 'ai.dueros.music.seek' ||
        intentName === 'ai.dueros.music.seek_to' ||
        (intentName.startsWith('ai.dueros.music.') && hasSeekSlots);

      if (isExit) {
        const queue = await getDeviceQueue(deviceId);
        if (queue && offsetMs > 0) {
          queue.lastOffsetMs = offsetMs;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
        }
        sentSpeechText = '已退出Song Loft';
        pluginAction = '执行退出指令 (AudioPlayer.Stop，播报并结束会话)';
        steps.push(`命中退出 (${intentName} / 原话: ${original})，记录断点 ${offsetMs}ms，播报退出提示并结束会话`);
        respPayload = buildStopPayload(true, { text: sentSpeechText });
      } else if (isStop) {
        const queue = await getDeviceQueue(deviceId);
        if (queue && offsetMs > 0) {
          queue.lastOffsetMs = offsetMs;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
        }
        sentSpeechText = '已停止播放，还想听什么？';
        pluginAction = '停止播放并留在个人应用 (开麦等待下次点歌)';
        steps.push(`命中停止 (${intentName} / 原话: ${original})，记录断点 ${offsetMs}ms，停播并保持开麦留在技能内`);
        respPayload = buildStopPayload(false, {
          text: sentSpeechText,
          expectSpeech: true,
          repromptText,
          config,
          sessionAttrs,
        });
      } else if (isPause) {
        const queue = await getDeviceQueue(deviceId);
        if (queue && offsetMs > 0) {
          queue.lastOffsetMs = offsetMs;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
        }
        if (offsetMs > 0) {
          sessionAttrs.offsetInMilliSeconds = offsetMs;
        }
        pluginAction = `执行暂停播放 (断点: ${Math.floor(offsetMs / 1000)}秒，保持会话)`;
        steps.push(`命中暂停 (${intentName} / 原话: ${original})，记录偏移量 ${offsetMs}ms 并下发 AudioPlayer.Stop`);
        respPayload = buildStopPayload(false, { sessionAttrs });
      } else if (isContinue) {
        const queue = await getDeviceQueue(deviceId);
        const curSong = queue?.songs[queue.currentIndex];
        if (queue && curSong) {
          const baseUrl = queue.baseUrl || (await resolvePublicBaseUrl(req, config));
          const resumeMs = queue.lastOffsetMs || offsetMs || Number(sessionAttrs.offsetInMilliSeconds || 0);
          sentAudioUrl = makeAudioUrl(baseUrl, curSong.id, token);
          sentSpeechText = `继续播放${curSong.title}`;
          pluginAction = `断点续播《${curSong.title}》(从 ${formatClock(resumeMs)} 起)`;
          steps.push(
            `命中继续意图 ${intentName}，恢复 #${queue.currentIndex + 1}《${curSong.title}》，offset=${resumeMs}ms`,
          );
          respPayload = buildDuerPayload(sentSpeechText, {
            audioUrl: sentAudioUrl,
            streamToken: curSong.token,
            offsetMs: resumeMs,
            song: curSong,
            sessionAttrs,
          });
        } else {
          sentSpeechText = '当前没有暂停的歌曲，想听什么？';
          pluginAction = '请求继续播放，但无暂停队列';
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        }
      } else if (isNext || isPrev) {
        const action = isNext ? 'next' : 'prev';
        const baseUrl = await resolvePublicBaseUrl(req, config);
        const queue = await getDeviceQueue(deviceId);
        steps.push(`命中切歌意图 ${intentName} -> ${action}`);

        if (!queue || queue.songs.length === 0) {
          sentSpeechText = '当前没有正在播放的列表，请先点一首歌。';
          pluginAction = `语音切歌 (${action}) 失败：无队列`;
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        } else {
          const targetIdx = action === 'next' ? queue.currentIndex + 1 : queue.currentIndex - 1;
          if (targetIdx < 0) {
            sentSpeechText = '已经是第一首歌了。';
            pluginAction = '切上一首：已在队首';
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else if (targetIdx >= queue.songs.length) {
            await clearDeviceQueue(deviceId);
            sentSpeechText = `${queue.label}已全部播放完毕，还想听什么？`;
            pluginAction = '切下一首：已达队尾';
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else {
            const target = queue.songs[targetIdx];
            queue.currentIndex = targetIdx;
            queue.lastOffsetMs = 0;
            queue.retriedCurrent = false;
            queue.failCount = 0;
            queue.updatedAt = Date.now();
            await saveDeviceQueue(deviceId, queue);
            sentAudioUrl = makeAudioUrl(baseUrl, target.id, token);
            sentSpeechText = `正在为你播放${target.title}`;
            pluginAction = `手动切歌至 [${targetIdx + 1}/${queue.songs.length}]《${target.title}》`;
            steps.push(`切换至 #${targetIdx + 1}《${target.title}》(id:${target.id})`);
            respPayload = buildDuerPayload(sentSpeechText, {
              audioUrl: sentAudioUrl,
              streamToken: target.token,
              song: target,
              sessionAttrs,
            });
          }
        }
      } else if (isRepeat) {
        const queue = await getDeviceQueue(deviceId);
        const curSong = queue?.songs[queue.currentIndex];
        if (queue && curSong) {
          const baseUrl = queue.baseUrl || (await resolvePublicBaseUrl(req, config));
          const newToken = `rep_${Date.now()}_${curSong.id}`;
          curSong.token = newToken;
          queue.lastOffsetMs = 0;
          queue.retriedCurrent = false;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
          sentAudioUrl = makeAudioUrl(baseUrl, curSong.id, token);
          sentSpeechText = `重新为你播放${curSong.title}`;
          pluginAction = `重新播放当前曲目《${curSong.title}》`;
          steps.push(`命中重播意图 ${intentName}，从 0ms 重新播放《${curSong.title}》(新token: ${newToken})`);
          respPayload = buildDuerPayload(sentSpeechText, {
            audioUrl: sentAudioUrl,
            streamToken: newToken,
            offsetMs: 0,
            song: curSong,
            sessionAttrs,
          });
        } else {
          sentSpeechText = '当前没有正在播放的歌曲，想听什么？';
          pluginAction = '请求重新播放，但无活动队列';
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        }
      } else if (isSeek) {
        const queue = await getDeviceQueue(deviceId);
        const curSong = queue?.songs[queue.currentIndex];
        const rawAction = getSlotValue(intent?.slots, 'action').toUpperCase();
        const rawTime = getSlotValue(intent?.slots, 'time');
        const rawPercent = getSlotValue(intent?.slots, 'percent');
        steps.push(`命中进度调节意图 ${intentName}，原始槽位: ${JSON.stringify(intent?.slots || {})}`);

        if (!queue || !curSong) {
          sentSpeechText = '当前没有正在播放的歌曲。';
          pluginAction = '进度调节失败：无活动队列';
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        } else {
          const baseUrl = queue.baseUrl || (await resolvePublicBaseUrl(req, config));
          const curOffset = offsetMs > 0 ? offsetMs : queue.lastOffsetMs || 0;
          const totalMs = curSong.duration && curSong.duration > 0 ? curSong.duration * 1000 : 0;
          const parsedTimeMs = parseDurationToMs(rawTime);
          const parsedRatio = parsePercentRatio(rawPercent);

          let targetMs = curOffset;
          const isAbsoluteByText = /(快进到|跳到|跳转到|播到|定位到)/.test(original);
          const isRelativeIntent = intentName === 'ai.dueros.music.set_move' && !isAbsoluteByText && parsedRatio === null;

          if (parsedRatio !== null && totalMs > 0) {
            targetMs = Math.floor(totalMs * parsedRatio);
            steps.push(`按百分比 ${rawPercent} 定位，总时长 ${totalMs}ms -> 目标 ${targetMs}ms`);
          } else if (isRelativeIntent) {
            const deltaMs = parsedTimeMs ?? 15000;
            const isRewind = rawAction === 'REWIND' || /(后退|倒退|退回|回退|往前退)/.test(original);
            targetMs = isRewind ? Math.max(0, curOffset - deltaMs) : curOffset + deltaMs;
            steps.push(
              `相对调节 ${isRewind ? '后退' : '快进'} ${deltaMs}ms：当前 ${curOffset}ms -> 目标 ${targetMs}ms`,
            );
          } else if (parsedTimeMs !== null) {
            targetMs = parsedTimeMs;
            steps.push(`绝对定位至 ${targetMs}ms`);
          } else {
            const isRewind = rawAction === 'REWIND' || /(后退|倒退|退回|回退)/.test(original);
            targetMs = isRewind ? Math.max(0, curOffset - 15000) : curOffset + 15000;
            steps.push(`未解析出明确时长，默认${isRewind ? '后退' : '快进'}15秒 -> 目标 ${targetMs}ms`);
          }

          if (totalMs > 3000 && targetMs > totalMs - 3000) {
            targetMs = totalMs - 3000;
          }
          targetMs = Math.max(0, Math.floor(targetMs));

          const seekToken = `sk_${Date.now()}_${curSong.id}`;
          curSong.token = seekToken;
          queue.lastOffsetMs = targetMs;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);

          sentAudioUrl = makeAudioUrl(baseUrl, curSong.id, token);
          pluginAction = `进度跳转《${curSong.title}》至 ${formatClock(targetMs)}`;
          respPayload = buildSilentReplacePayload(sentAudioUrl, seekToken, targetMs, curSong, sessionAttrs);
        }
      } else if (isFavorite) {
        const queue = await getDeviceQueue(deviceId);
        const curSong = queue?.songs[queue.currentIndex];
        sentSpeechText = '收藏功能待开发。';
        pluginAction = '触发收藏意图（功能待开发）';
        steps.push(`命中收藏意图 ${intentName}，原始槽位: ${JSON.stringify(intent?.slots || {})}`);

        // 若音箱当前正在播放歌曲，播报提示后自动从断点无缝接回播放
        if (queue && curSong && (playerActivity === 'PLAYING' || offsetMs > 0)) {
          const baseUrl = queue.baseUrl || (await resolvePublicBaseUrl(req, config));
          const resumeMs = offsetMs > 0 ? offsetMs : queue.lastOffsetMs || 0;
          const resumeToken = `fav_${Date.now()}_${curSong.id}`;
          curSong.token = resumeToken;
          queue.lastOffsetMs = resumeMs;
          queue.updatedAt = Date.now();
          await saveDeviceQueue(deviceId, queue);
          sentAudioUrl = makeAudioUrl(baseUrl, curSong.id, token);
          steps.push(`播报提示后自动续播《${curSong.title}》(offset=${resumeMs}ms)`);
          respPayload = buildDuerPayload(sentSpeechText, {
            audioUrl: sentAudioUrl,
            streamToken: resumeToken,
            offsetMs: resumeMs,
            song: curSong,
            sessionAttrs,
          });
        } else {
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        }
      } else if (externalHandlers[intentName]) {
        pluginAction = `转发给外部插件 (${externalHandlers[intentName]})`;
        const resp = await songloft.comm.call(
          externalHandlers[intentName],
          'dueros-intent',
          { intent, original, slotValue, payload },
          5000,
        );
        if (resp?.success && resp.data) {
          const { text, audioUrl, songId } = resp.data as { text?: string; audioUrl?: string; songId?: number };
          sentSpeechText = text || '已执行';
          sentAudioUrl = audioUrl || '';
          respPayload = buildDuerPayload(sentSpeechText, {
            audioUrl,
            streamToken: songId ? String(songId) : undefined,
            repromptText,
            config,
            sessionAttrs,
          });
        }
      } else if (
        intentName === 'play_song' ||
        intentName === 'ai.dueros.common.unknown_intent'
      ) {
        const { action, keyword, matchedByKeyword } = parseCommand(original, slotValue, config);
        const baseUrl = await resolvePublicBaseUrl(req, config);
        steps.push(
          `解析口令: original="${original}", slot="${slotValue}" -> action=${action}, keyword="${keyword}", matchedByKeyword=${matchedByKeyword}`,
        );

        // 兜底话术意图仅在明确命中前端口令时才放行，避免把闲聊/杂音当歌名搜索
        if (intentName === 'ai.dueros.common.unknown_intent' && !matchedByKeyword) {
          sentSpeechText = `我没听懂。${repromptText}`;
          pluginAction = '兜底话术未命中口令，拦截防误搜';
          steps.push('收到 unknown_intent 且原话未以已配置口令开头，返回提示语');
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        } else if (!keyword) {
          sentSpeechText = '我没听清想听什么，请再说一次。';
          pluginAction = '未提取到有效关键词，追问用户';
          respPayload = buildDuerPayload(sentSpeechText, {
            repromptText,
            config,
            sessionAttrs,
          });
        } else if (action === 'playlist') {
          const result = await searchPlaylistSongs(keyword, token);
          if (!result) {
            sentSpeechText = `没有找到名为${keyword}的歌单，请换一个试试。`;
            pluginAction = `未找到歌单「${keyword}」`;
            steps.push(`查询 /api/v1/playlists?keyword=${keyword} 未匹配到歌单`);
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else if (result.songs.length === 0) {
            sentSpeechText = `歌单${result.playlistName}里还没有歌曲。`;
            pluginAction = `歌单「${result.playlistName}」为空`;
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else {
            const batchId = Date.now();
            const queueSongs: QueueSong[] = result.songs.map((s, idx) => ({
              id: s.id,
              title: s.title,
              artist: s.artist,
              type: s.type,
              duration: s.duration,
              token: `pl_${batchId}_${idx}_${s.id}`,
            }));
            await saveDeviceQueue(deviceId, {
              label: `歌单${result.playlistName}`,
              baseUrl,
              songs: queueSongs,
              currentIndex: 0,
              lastOffsetMs: 0,
              retriedCurrent: false,
              failCount: 0,
              updatedAt: batchId,
            });
            const first = queueSongs[0];
            sentAudioUrl = makeAudioUrl(baseUrl, first.id, token);
            sentSpeechText = `正在为你播放歌单${result.playlistName}，共${queueSongs.length}首，第一首${first.title}`;
            pluginAction = `歌单连播「${result.playlistName}」共${queueSongs.length}首 -> 首播《${first.title}》`;
            steps.push(`命中歌单「${result.playlistName}」，载入 ${queueSongs.length} 首歌，首播 id=${first.id}`);
            respPayload = buildDuerPayload(sentSpeechText, {
              audioUrl: sentAudioUrl,
              streamToken: first.token,
              song: first,
              sessionAttrs,
            });
          }
        } else if (action === 'artist') {
          const songs = await searchSongsByArtist(keyword, token);
          if (songs.length === 0) {
            sentSpeechText = `曲库里没有找到歌手${keyword}的歌曲，请换一位试试。`;
            pluginAction = `歌手搜索「${keyword}」无结果`;
            steps.push(`查询 /api/v1/songs?artist=${keyword} 返回 0 条记录`);
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else {
            const localCount = songs.filter((s) => s.type === 'local').length;
            const batchId = Date.now();
            const queueSongs: QueueSong[] = songs.map((s, idx) => ({
              id: s.id,
              title: s.title,
              artist: s.artist,
              type: s.type,
              duration: s.duration,
              token: `ar_${batchId}_${idx}_${s.id}`,
            }));
            await saveDeviceQueue(deviceId, {
              label: `歌手${keyword}`,
              baseUrl,
              songs: queueSongs,
              currentIndex: 0,
              lastOffsetMs: 0,
              retriedCurrent: false,
              failCount: 0,
              updatedAt: batchId,
            });
            const first = queueSongs[0];
            sentAudioUrl = makeAudioUrl(baseUrl, first.id, token);
            sentSpeechText = `找到歌手${keyword}的${queueSongs.length}首歌曲，正在为你播放${first.title}`;
            pluginAction = `歌手连播「${keyword}」共${queueSongs.length}首 -> 首播《${first.title}》(id:${first.id})`;
            steps.push(
              `歌手 "${keyword}" 命中 ${queueSongs.length} 首 (本地:${localCount}, 远程:${queueSongs.length - localCount})`,
            );
            steps.push(
              `队列前3首: ${queueSongs
                .slice(0, 3)
                .map((s, i) => `#${i + 1} ${s.title}(id:${s.id},${s.type})`)
                .join(' | ')}`,
            );
            respPayload = buildDuerPayload(sentSpeechText, {
              audioUrl: sentAudioUrl,
              streamToken: first.token,
              song: first,
              sessionAttrs,
            });
          }
        } else {
          const songs = await searchSongsByKeyword(keyword, token);
          if (songs.length === 0) {
            sentSpeechText = `曲库里没有找到${keyword}，请换一首试试。`;
            pluginAction = `曲库搜索「${keyword}」无结果`;
            steps.push(`查询 /api/v1/songs?keyword=${keyword} 返回 0 条记录`);
            respPayload = buildDuerPayload(sentSpeechText, {
              repromptText,
              config,
              sessionAttrs,
            });
          } else {
            const localCount = songs.filter((s) => s.type === 'local').length;
            const batchId = Date.now();
            const queueSongs: QueueSong[] = songs.map((s, idx) => ({
              id: s.id,
              title: s.title,
              artist: s.artist,
              type: s.type,
              duration: s.duration,
              token: `sg_${batchId}_${idx}_${s.id}`,
            }));
            await saveDeviceQueue(deviceId, {
              label: `${keyword}的歌曲`,
              baseUrl,
              songs: queueSongs,
              currentIndex: 0,
              lastOffsetMs: 0,
              retriedCurrent: false,
              failCount: 0,
              updatedAt: batchId,
            });
            const first = queueSongs[0];
            sentAudioUrl = makeAudioUrl(baseUrl, first.id, token);
            sentSpeechText =
              queueSongs.length > 1
                ? `找到${queueSongs.length}首相关歌曲，正在为你播放${first.title}`
                : `正在为你播放${first.title}`;
            pluginAction = `搜歌「${keyword}」命中${queueSongs.length}首 -> 首播《${first.title}》(id:${first.id})`;
            steps.push(
              `搜索 "${keyword}" 共 ${queueSongs.length} 首 (本地:${localCount}, 远程:${queueSongs.length - localCount})`,
            );
            steps.push(
              `队列前3首: ${queueSongs
                .slice(0, 3)
                .map((s, i) => `#${i + 1} ${s.title}(id:${s.id},${s.type})`)
                .join(' | ')}`,
            );
            respPayload = buildDuerPayload(sentSpeechText, {
              audioUrl: sentAudioUrl,
              streamToken: first.token,
              song: first,
              sessionAttrs,
            });
          }
        }
      } else {
        sentSpeechText = `暂时不支持这个指令。${repromptText}`;
        pluginAction = `未处理的意图: ${intentName}`;
        steps.push(`收到未绑定的意图 ${intentName}，返回提示并保持开麦`);
        respPayload = buildDuerPayload(sentSpeechText, {
          repromptText,
          config,
          sessionAttrs,
        });
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error && e.stack ? `\n${e.stack}` : '';
    songloft.log.error(`webhook error: ${msg}`);
    errorType = errorType || 'PLUGIN_RUNTIME_ERROR';
    errorMessage = `${msg}${stack}`;
    pluginAction = '插件内部执行异常 (已捕获防退)';
    steps.push(`捕获异常: ${msg}`);
    sentSpeechText = '刚才查询出错了，请再说一次。';
    respPayload = buildDuerPayload(sentSpeechText, { sessionAttrs });
  }

  await appendLog({
    requestId,
    time: new Date().toLocaleString(),
    deviceId,
    reqType,
    rawQuery: original,
    intentName,
    slotValue,
    reqToken,
    offsetMs,
    playerActivity,
    playerToken,
    errorType,
    errorMessage,
    pluginAction,
    steps,
    audioUrl: sentAudioUrl,
    speechText: sentSpeechText,
    requestBody: payload,
    responseBody: respPayload,
  });

  return jsonResponse(respPayload);
});

async function onInit(): Promise<void> {
  try {
    songloft.comm.onMessage('register-intent', (payload: unknown, from: string) => {
      const intentName = (payload as { intentName?: string })?.intentName;
      if (intentName) {
        externalHandlers[intentName] = from;
        return { ok: true };
      }
      return { ok: false, error: 'missing intentName' };
    });
  } catch {
    // 未声明 inter-plugin 权限时静默跳过
  }
  songloft.log.info('小度音箱桥接器 initialized');
}

async function onDeinit(): Promise<void> {
  songloft.log.info('小度音箱桥接器 deinitialized');
}

async function onHTTPRequest(req: HTTPRequest): Promise<HTTPResponse> {
  if (String((req as { method?: string }).method || '').toUpperCase() === 'HEAD') {
    return { statusCode: 204, headers: {}, body: '' };
  }
  return await router.handle(req);
}

globalThis.onInit = onInit;
globalThis.onDeinit = onDeinit;
globalThis.onHTTPRequest = onHTTPRequest;