import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ExternalLink,
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shuffle,
} from 'lucide-react';
import { apiRequest, formatBytes, formatSpeed, formatUptime } from '../lib/api.js';
import { useI18n } from '../lib/i18n.jsx';
import { openExternalUrl } from '../lib/telegram.js';

// NEP Monitor（1e.lol）风格探针页：状态条 + 实时总流量与 10 分钟曲线 + 汇总卡 +
// 地区筛选 + 可搜索/排序的节点卡片网格。数据仍来自 /api/probe（三网延迟另见 latencyUrl）。
const ALL_GROUP = '__all__';
const ALL_REGION = '__all_region__';
const LATENCY_GOOD_MAX_MS = 100;
const LATENCY_WARN_MAX_MS = 200;
const DAY_MS = 86400 * 1000;
const POLL_MS = 5000;
const HISTORY_MAX = 120; // 5s x 120 = 近 10 分钟
const DEFAULT_LATENCY_URL = 'https://nav.899215.xyz/latency.json';
const DAILY_BASELINE_KEY = 'rosepanel-nep-daily-baseline';

// 国旗 emoji -> 地区中文名（节点 region 字段即国旗）
const REGION_NAMES = {
  '🇺🇸': '美国',
  '🇭🇰': '香港',
  '🇯🇵': '日本',
  '🇰🇷': '韩国',
  '🇸🇬': '新加坡',
  '🇬🇧': '英国',
  '🇩🇪': '德国',
  '🇫🇷': '法国',
  '🇳🇱': '荷兰',
  '🇨🇦': '加拿大',
  '🇦🇺': '澳大利亚',
  '🇹🇼': '台湾',
  '🇷🇺': '俄罗斯',
  '🇮🇳': '印度',
  '🇮🇩': '印尼',
  '🇹🇭': '泰国',
  '🇻🇳': '越南',
  '🇹🇷': '土耳其',
  '🇧🇷': '巴西',
  '🇿🇦': '南非',
  '🇮🇪': '爱尔兰',
  '🇫🇮': '芬兰',
  '🇳🇴': '挪威',
  '🇸🇪': '瑞典',
  '🇨🇭': '瑞士',
  '🇦🇹': '奥地利',
  '🇵🇱': '波兰',
  '🇮🇹': '意大利',
  '🇪🇸': '西班牙',
  '🇵🇹': '葡萄牙',
  '🇲🇽': '墨西哥',
  '🇦🇪': '阿联酋',
  '🇮🇱': '以色列',
  '🇳🇿': '新西兰',
  '🇰🇿': '哈萨克斯坦',
  '🇺🇦': '乌克兰',
  '🇷🇴': '罗马尼亚',
  '🇧🇬': '保加利亚',
  '🇱🇹': '立陶宛',
  '🇱🇻': '拉脱维亚',
  '🇪🇪': '爱沙尼亚',
  '🇲🇩': '摩尔多瓦',
  '🇬🇷': '希腊',
  '🇨🇿': '捷克',
  '🇸🇰': '斯洛伐克',
  '🇭🇺': '匈牙利',
  '🇭🇷': '克罗地亚',
  '🇷🇸': '塞尔维亚',
  '🇮🇸': '冰岛',
};

function regionLabel(flag) {
  if (!flag) return '';
  return REGION_NAMES[flag] || flag;
}

function meterTone(pct) {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return '';
}

function latencyTone(avg, loss = 0) {
  if (avg === null || avg === undefined || (loss >= 100 && avg === 0)) return 'bad';
  if (avg < LATENCY_GOOD_MAX_MS) return 'good';
  if (avg <= LATENCY_WARN_MAX_MS) return 'warn';
  return 'bad';
}

function lossTone(loss = 0) {
  if (loss > 10) return 'bad';
  if (loss === 0) return 'zero';
  return '';
}

function classifyLatencySlot(slot, idx, totalSlots) {
  if (!Array.isArray(slot)) {
    return idx === totalSlots - 1 ? 'partial' : 'empty';
  }
  const [avg, rawLoss] = slot;
  const loss = Number(rawLoss || 0);
  if (loss >= 100 || avg === null || avg === undefined) {
    return 'outage';
  }
  if (loss > 0) {
    if (loss >= 20 || avg > LATENCY_WARN_MAX_MS) return 'bad has-loss';
    return 'warn has-loss';
  }
  if (avg < LATENCY_GOOD_MAX_MS) return 'good';
  if (avg <= LATENCY_WARN_MAX_MS) return 'warn';
  return 'bad';
}

function classifyLossSlot(slot, idx, totalSlots) {
  if (!Array.isArray(slot)) {
    return idx === totalSlots - 1 ? 'partial' : 'empty';
  }
  const loss = Number(slot[1] || 0);
  if (loss >= 100) return 'outage';
  if (loss >= 20) return 'bad';
  if (loss > 0) return 'warn';
  return 'good';
}

function formatSlotTimeLabel(ms, tzOffsetHours = 8) {
  const safeOffset = Number.isFinite(Number(tzOffsetHours)) ? Number(tzOffsetHours) : 8;
  const d = new Date(ms + safeOffset * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatExpiryDate(ms, tzOffsetHours = 8) {
  const safeOffset = Number.isFinite(Number(tzOffsetHours)) ? Number(tzOffsetHours) : 8;
  const d = new Date(ms + safeOffset * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatMoneyAmount(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return '0';
  return n.toFixed(2).replace(/\.?0+$/, '') || '0';
}

function formatCompactBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0B';
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const numStr = idx === 0 || val >= 100 ? String(Math.round(val)) : val.toFixed(1).replace(/\.0$/, '');
  return `${numStr}${units[idx]}`;
}

function computeBillingInfo(billing, tzOffsetHours = 8, nowMs = Date.now()) {
  if (!billing || typeof billing !== 'object') return null;

  const isFree = Boolean(billing.isFree);
  const isLongTerm = Boolean(billing.isLongTerm);
  const autoRenewal = Boolean(billing.autoRenewal);
  const price = Number.isFinite(Number(billing.price)) && Number(billing.price) > 0 ? Number(billing.price) : null;
  const billingCycle =
    Number.isFinite(Number(billing.billingCycle)) && Number(billing.billingCycle) > 0
      ? Math.round(Number(billing.billingCycle))
      : null;
  const currency = String(billing.currency || '$').slice(0, 4) || '$';

  let effectiveExpMs = null;
  let remainingDays = null;
  let expired = false;

  if (!isLongTerm && billing.expiredAt) {
    const parsed = Date.parse(billing.expiredAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      let targetMs = parsed;
      // Komari often leaves `expired_at` unadvanced when `auto_renewal` is enabled: roll forward by whole cycles
      if (autoRenewal && billingCycle && targetMs <= nowMs) {
        const cycleMs = billingCycle * DAY_MS;
        const periods = Math.floor((nowMs - targetMs) / cycleMs) + 1;
        targetMs += periods * cycleMs;
      }
      effectiveExpMs = targetMs;
      if (targetMs <= nowMs) {
        expired = true;
        remainingDays = 0;
      } else {
        remainingDays = Math.max(1, Math.ceil((targetMs - nowMs) / DAY_MS));
      }
    }
  }

  let remainingValue = null;
  if (!isFree && !isLongTerm && price !== null && billingCycle && remainingDays && remainingDays > 0) {
    // 残值不超过单期价格（到期日距今超过一个周期时按整期算）
    remainingValue = Number(Math.min(price, price * (remainingDays / billingCycle)).toFixed(2));
  }

  if (!isFree && !isLongTerm && price === null && effectiveExpMs === null) return null;

  return {
    isFree,
    isLongTerm,
    autoRenewal,
    price,
    billingCycle,
    currency,
    effectiveExpMs,
    expiryDateText: effectiveExpMs ? formatExpiryDate(effectiveExpMs, tzOffsetHours) : '',
    remainingDays,
    remainingValue,
    expired,
  };
}

function formatLatencyMs(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
  return `${Math.round(Number(val))} ms`;
}

function formatAvgLatency(line) {
  if (!line || line.avg === null || line.avg === undefined || (line.loss >= 100 && line.avg === 0)) {
    return '—';
  }
  return `${Math.round(Number(line.avg))} ms`;
}

function pickBestLatencyLine(latency) {
  if (!Array.isArray(latency) || latency.length === 0) return null;
  let best = null;
  for (const line of latency) {
    if (!line || line.avg === null || line.avg === undefined) continue;
    if (line.loss >= 100 && line.avg === 0) continue;
    if (!best || line.avg < best.avg) {
      best = line;
    }
  }
  return best;
}

// 取某节点的三网延迟：优先按名字查 latency.json 的 nodes 映射；
// 兼容旧格式（单节点文件只有 host/lines），只有一个节点时用整份数据。
function ispLinesForNode(latencyData, node, nodeCount) {
  const byNode = latencyData?.byNode;
  if (!byNode || typeof byNode !== 'object') return { lines: [], updatedAt: '' };
  if (byNode[node.name]) return byNode[node.name];
  if (nodeCount === 1) {
    const only = Object.values(byNode)[0];
    if (only) return only;
  }
  return { lines: [], updatedAt: '' };
}

// 今日流量基线：本机 localStorage 存当日首次采样的累计流量，今日 = 当前累计 - 基线
function readDailyBaseline(totalUp, totalDown) {
  try {
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const raw = localStorage.getItem(DAILY_BASELINE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.date === today && Number.isFinite(parsed.up) && Number.isFinite(parsed.down)) {
        // agent 重启会导致累计清零：当前累计小于基线时重置基线
        if (totalUp >= parsed.up && totalDown >= parsed.down) {
          return { date: today, up: parsed.up, down: parsed.down };
        }
      }
    }
    const next = { date: today, up: totalUp, down: totalDown };
    localStorage.setItem(DAILY_BASELINE_KEY, JSON.stringify(next));
    return next;
  } catch {
    return { date: '', up: totalUp, down: totalDown };
  }
}

export default function ProbeTab({
  probeConfig,
  timezoneOffsetHours = 8,
  isAdmin,
  canShuffleWallpaper = false,
  onShuffleWallpaper = null,
  onOpenSettings,
  onToast,
}) {
  const { lang, L } = useI18n();
  const [probe, setProbe] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [selectedRegion, setSelectedRegion] = useState(ALL_REGION);
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchText, setSearchText] = useState('');
  const [sortKey, setSortKey] = useState('default');
  const [viewMode, setViewMode] = useState('card');
  const [expandedId, setExpandedId] = useState(null);
  const [activeSlotKey, setActiveSlotKey] = useState('');
  const [latencyData, setLatencyData] = useState(null);
  // 手动改名（仅面板显示）：本地 state 为准，保存后直接更新，不等 bootstrap 刷新
  const [nodeNames, setNodeNames] = useState(() => probeConfig?.nodeNames || {});
  const [editingUuid, setEditingUuid] = useState(null);
  const [draftName, setDraftName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const namesSyncedRef = useRef(false);
  const displayName = (node) => nodeNames[node.uuid] || nodeNames[node.name] || node.name;
  useEffect(() => {
    if (namesSyncedRef.current) return;
    const next = probeConfig?.nodeNames;
    if (next && typeof next === 'object') {
      setNodeNames(next);
      namesSyncedRef.current = true;
    }
  }, [probeConfig?.nodeNames]);

  const saveNodeName = async (node) => {
    const next = String(draftName || '').trim().slice(0, 32);
    const updated = { ...nodeNames };
    if (next && next !== node.name) updated[node.uuid] = next;
    else delete updated[node.uuid];
    setSavingName(true);
    try {
      const res = await apiRequest('/api/admin/probe/names', { method: 'PUT', body: { names: updated } });
      setNodeNames(res?.nodeNames || updated);
      setEditingUuid(null);
      onToast(L('已改名', 'Renamed'));
    } catch (err) {
      onToast(err?.message || L('改名失败，请稍后重试', 'Rename failed, please try again later'));
    } finally {
      setSavingName(false);
    }
  };
  const [fxRate, setFxRate] = useState(null);
  const historyRef = useRef([]);
  const [, setHistoryTick] = useState(0);
  const pollingRef = useRef(false);
  const baselineRef = useRef(null);

  useEffect(() => {
    if (!activeSlotKey) return undefined;
    const onOutside = () => setActiveSlotKey('');
    document.addEventListener('click', onOutside);
    return () => document.removeEventListener('click', onOutside);
  }, [activeSlotKey]);

  const loadProbe = async (force = false, silent = false) => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      if (force) setRefreshing(true);
      else if (!silent) setLoading(true);
      setLoadError('');
      const res = await apiRequest(`/api/probe${force ? '?force=1' : ''}`);
      setProbe(res);
      const totalDown = Number(res?.summary?.totalNetDown || 0);
      const totalUp = Number(res?.summary?.totalNetUp || 0);
      const now = Date.now();
      const next = [...historyRef.current, { t: now, down: totalDown, up: totalUp }];
      historyRef.current = next.length > HISTORY_MAX ? next.slice(next.length - HISTORY_MAX) : next;
      setHistoryTick((v) => v + 1);
      // 今日流量基线（累计值按天切分）
      const cumUp = (res?.nodes || []).reduce((s, n) => s + Number(n.totalUp || 0), 0);
      const cumDown = (res?.nodes || []).reduce((s, n) => s + Number(n.totalDown || 0), 0);
      if (!baselineRef.current) baselineRef.current = readDailyBaseline(cumUp, cumDown);
    } catch (err) {
      const msg = err?.message || L('探针接口请求失败，请稍后重试', 'Failed to fetch probe status, please retry');
      setLoadError(msg);
      if (!silent) onToast(msg);
    } finally {
      pollingRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadProbe(false, false);
    const timer = setInterval(() => loadProbe(false, true), POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeConfig?.configured, probeConfig?.demoMode, probeConfig?.publicUrl, probeConfig?.provider]);

  // 三网延迟：节点上的探测脚本每 5 分钟写 latency.json，面板每 60 秒拉一次
  // 文件有两种格式都兼容：新格式 { updatedAt, nodes: { "<节点名>": { lines, updatedAt } } }，
  // 旧格式 { host, lines, updatedAt }（单节点时期）
  const latencyUrl = (probeConfig?.latencyUrl || '').trim() || DEFAULT_LATENCY_URL;
  useEffect(() => {
    let stopped = false;
    const fetchLatency = async () => {
      try {
        const res = await fetch(latencyUrl, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (stopped) return;
        const byNode = {};
        if (data?.nodes && typeof data.nodes === 'object') {
          for (const [name, entry] of Object.entries(data.nodes)) {
            if (Array.isArray(entry?.lines) && entry.lines.length > 0) {
              byNode[name] = { lines: entry.lines, updatedAt: entry.updatedAt || data.updatedAt || '' };
            }
          }
        } else if (Array.isArray(data?.lines) && data.lines.length > 0) {
          byNode[String(data.host || '')] = { lines: data.lines, updatedAt: data.updatedAt || '' };
        }
        if (Object.keys(byNode).length > 0) {
          setLatencyData({ byNode, updatedAt: data.updatedAt || '' });
        }
      } catch {
        // 延迟数据缺失时卡片直接不显示三网延迟，不报错
      }
    };
    fetchLatency();
    const timer = setInterval(fetchLatency, 60000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [latencyUrl]);

  // 汇率：美元兑人民币，用于汇总月均支出换算展示
  useEffect(() => {
    let stopped = false;
    const fetchFx = async () => {
      try {
        const res = await fetch('https://open.er-api.com/v6/latest/USD');
        if (!res.ok) return;
        const data = await res.json();
        const rate = Number(data?.rates?.CNY);
        if (!stopped && Number.isFinite(rate) && rate > 0) {
          setFxRate({ rate, date: String(data?.time_last_update_utc || '').slice(5, 16) });
        }
      } catch {
        // 取不到汇率时不显示汇率行
      }
    };
    fetchFx();
    const timer = setInterval(fetchFx, 3600 * 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  const nodes = probe?.nodes || [];
  const summary = probe?.summary || {
    total: 0,
    online: 0,
    offline: 0,
    avgCpu: 0,
    ramUsage: 0,
    totalNetUp: 0,
    totalNetDown: 0,
  };

  // 账单汇总：月均支出 / 剩余价值 / 最近到期（仅当节点带 billing 时出现）
  const billingSummary = useMemo(() => {
    const monthly = {};
    const remaining = {};
    let nearest = null;
    let hasBilling = false;
    nodes.forEach((n) => {
      const info = computeBillingInfo(n.billing, timezoneOffsetHours);
      if (!info) return;
      hasBilling = true;
      if (!info.isFree && !info.isLongTerm && info.price !== null && info.billingCycle) {
        const m = (info.price * 30) / info.billingCycle;
        monthly[info.currency] = (monthly[info.currency] || 0) + m;
      }
      if (info.remainingValue !== null && info.remainingValue !== undefined) {
        remaining[info.currency] = (remaining[info.currency] || 0) + info.remainingValue;
      }
      if (info.remainingDays !== null && info.remainingDays !== undefined && !info.expired) {
        if (!nearest || info.remainingDays < nearest.days) {
          nearest = { days: info.remainingDays, name: displayName(n), dateText: info.expiryDateText };
        }
      }
    });
    return { monthly, remaining, nearest, hasBilling };
  }, [nodes, timezoneOffsetHours, nodeNames]);

  const topCpuNode = useMemo(() => {
    let best = null;
    nodes.forEach((n) => {
      if (!n.online) return;
      if (!best || Number(n.cpuUsage || 0) > Number(best.cpuUsage || 0)) best = n;
    });
    return best;
  }, [nodes]);

  const totalCumUp = useMemo(() => nodes.reduce((s, n) => s + Number(n.totalUp || 0), 0), [nodes]);
  const totalCumDown = useMemo(() => nodes.reduce((s, n) => s + Number(n.totalDown || 0), 0), [nodes]);
  const baseline = baselineRef.current;
  const todayUp = baseline ? Math.max(0, totalCumUp - baseline.up) : 0;
  const todayDown = baseline ? Math.max(0, totalCumDown - baseline.down) : 0;

  const regions = useMemo(() => {
    const map = new Map();
    nodes.forEach((n) => {
      const key = n.region || '';
      map.set(key, (map.get(key) || 0) + 1);
    });
    return Array.from(map.entries()).map(([flag, count]) => ({ flag, count }));
  }, [nodes]);

  useEffect(() => {
    if (selectedRegion !== ALL_REGION && !regions.some((r) => r.flag === selectedRegion)) {
      setSelectedRegion(ALL_REGION);
    }
  }, [regions, selectedRegion]);

  const billingByNode = useMemo(() => {
    const map = new Map();
    nodes.forEach((n) => map.set(n.uuid, computeBillingInfo(n.billing, timezoneOffsetHours)));
    return map;
  }, [nodes, timezoneOffsetHours]);

  const expiringCount = useMemo(
    () =>
      nodes.filter((n) => {
        const info = billingByNode.get(n.uuid);
        return info && info.remainingDays !== null && info.remainingDays <= 7 && !info.expired;
      }).length,
    [nodes, billingByNode]
  );

  const filteredNodes = useMemo(() => {
    let list = nodes;
    if (selectedRegion !== ALL_REGION) list = list.filter((n) => (n.region || '') === selectedRegion);
    if (statusFilter === 'online') list = list.filter((n) => n.online);
    if (statusFilter === 'offline') list = list.filter((n) => !n.online);
    if (statusFilter === 'expiring') {
      list = list.filter((n) => {
        const info = billingByNode.get(n.uuid);
        return info && info.remainingDays !== null && info.remainingDays <= 7 && !info.expired;
      });
    }
    const q = searchText.trim().toLowerCase();
    if (q) list = list.filter((n) => `${n.name || ''} ${displayName(n)}`.toLowerCase().includes(q));
    const sorted = [...list];
    if (sortKey === 'cpu') sorted.sort((a, b) => Number(b.cpuUsage || 0) - Number(a.cpuUsage || 0));
    else if (sortKey === 'ram') sorted.sort((a, b) => Number(b.ramUsage || 0) - Number(a.ramUsage || 0));
    else if (sortKey === 'net') {
      sorted.sort((a, b) => Number(b.netDown || 0) + Number(b.netUp || 0) - (Number(a.netDown || 0) + Number(a.netUp || 0)));
    } else if (sortKey === 'expiry') {
      const daysOf = (n) => {
        const info = billingByNode.get(n.uuid);
        return info && info.remainingDays !== null ? info.remainingDays : Number.POSITIVE_INFINITY;
      };
      sorted.sort((a, b) => daysOf(a) - daysOf(b));
    } else {
      sorted.sort((a, b) => Number(b.online) - Number(a.online) || displayName(a).localeCompare(displayName(b)));
    }
    return sorted;
  }, [nodes, selectedRegion, statusFilter, searchText, sortKey, billingByNode, nodeNames]);

  const filledSegments =
    summary.total > 0 ? Math.round((summary.online / summary.total) * 10) : 0;

  const formatMoneyLine = (obj) => {
    const parts = Object.entries(obj).map(([cur, val]) => {
      const label = cur === '$' ? 'US$' : cur === '¥' ? '¥' : cur;
      return `${label}${formatMoneyAmount(val)}`;
    });
    return parts.join(' + ') || '—';
  };

  if (loading) {
    return (
      <div className="card empty-state">
        <RefreshCw size={22} className="spin" color="var(--accent)" />
        <div style={{ marginTop: 10 }}>{L('正在拉取探针节点状态…', 'Fetching server nodes…')}</div>
      </div>
    );
  }

  if (loadError && !probe) {
    return (
      <div className="card empty-state">
        <div style={{ fontSize: 28, marginBottom: 8 }}>⚠️</div>
        <div style={{ fontWeight: 700, color: 'var(--text)', fontSize: 15 }}>
          {L('探针状态拉取失败', 'Failed to Load Probe Status')}
        </div>
        <div style={{ marginTop: 6, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
          {loadError}
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 14 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={refreshing}
            onClick={() => loadProbe(true)}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {L('点击重试', 'Retry')}
          </button>
          {isAdmin && (
            <button type="button" className="btn btn-soft btn-sm" onClick={() => onOpenSettings('probe')}>
              {L('检查探针配置', 'Check Probe Settings')}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!probe?.configured) {
    return (
      <div className="card empty-state">
        <div style={{ fontSize: 30, marginBottom: 8 }}>📡</div>
        <div style={{ fontWeight: 700, color: 'var(--text)', fontSize: 15 }}>
          {L('尚未配置节点探针', 'Server Probe Not Configured')}
        </div>
        <div style={{ marginTop: 6, lineHeight: 1.5 }}>
          {L(
            '支持 Komari、哪吒探针 (v1/v0)、NodeGet (NodeSeek 探针)，以及极简 / CF 等通用 JSON 探针。',
            'Supports Komari, Nezha (v1/v0), NodeGet (NodeSeek), and generic JSON probes.'
          )}
        </div>
        {isAdmin && (
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 14 }}>
            <button className="btn btn-primary btn-sm" onClick={() => onOpenSettings('probe')}>
              <Settings size={14} /> {L('立即配置探针', 'Configure Probe')}
            </button>
          </div>
        )}
      </div>
    );
  }

  // 近 10 分钟流量曲线（SVG 双线：下行蓝 / 上行橙）
  const history = historyRef.current;
  const chartMax = Math.max(1, ...history.map((p) => Math.max(p.down, p.up)));
  const chartPoints = (key) =>
    history
      .map((p, i) => {
        const x = history.length <= 1 ? 0 : (i / (history.length - 1)) * 600;
        const y = 87 - (Number(p[key] || 0) / chartMax) * 84;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  const chartArea = (key) => {
    const pts = chartPoints(key);
    if (!pts) return '';
    return `0,90 ${pts} 600,90`;
  };

  return (
    <>
      {/* 状态条：在线数 + CPU 最高节点 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          fontSize: 13,
          color: 'var(--text-secondary)',
          marginBottom: 10,
        }}
      >
        <span style={{ fontWeight: 700, color: 'var(--text)' }}>
          <span style={{ color: summary.offline > 0 ? 'var(--red)' : 'var(--green)' }}>●</span>{' '}
          {summary.online} / {summary.total} {L('台在线', 'nodes online')}
          {summary.offline > 0 && (
            <span style={{ color: 'var(--red)', marginLeft: 6 }}>
              · {summary.offline} {L('台离线', 'offline')}
            </span>
          )}
        </span>
        {topCpuNode && (
          <span>
            {L('CPU 最高', 'Top CPU')} {displayName(topCpuNode)} {Number(topCpuNode.cpuUsage || 0).toFixed(1)}%
          </span>
        )}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {canShuffleWallpaper && onShuffleWallpaper && (
            <button
              type="button"
              className="icon-btn"
              title={L('随机换一张壁纸', 'Shuffle wallpaper')}
              aria-label={L('随机换一张壁纸', 'Shuffle wallpaper')}
              onClick={() => onShuffleWallpaper()}
            >
              <Shuffle size={14} />
            </button>
          )}
          <button
            className="icon-btn accent"
            title={L('刷新探针', 'Refresh probe')}
            disabled={refreshing}
            onClick={() => loadProbe(true)}
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          </button>
        </span>
      </div>

      {/* Hero：实时总流量 + 近 10 分钟曲线 */}
      <div className="card probe-hero-card" style={{ padding: 16 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              <ArrowDown size={11} /> {L('实时下行', 'Down now')}
            </div>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em', color: '#3b82f6' }}>
              {formatSpeed(summary.totalNetDown)}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              {L('累计', 'Total')} {formatBytes(totalCumDown)}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              <ArrowUp size={11} /> {L('实时上行', 'Up now')}
            </div>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em', color: '#f97316' }}>
              {formatSpeed(summary.totalNetUp)}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              {L('累计', 'Total')} {formatBytes(totalCumUp)}
            </div>
          </div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="pill">{L('平均 CPU', 'Avg CPU')} {summary.avgCpu}%</span>
            <span className="pill">{L('内存', 'RAM')} {summary.ramUsage}%</span>
            <button
              className="btn btn-soft btn-sm"
              onClick={() => openExternalUrl(`${window.location.origin}/?tab=probe&v=${Date.now()}`)}
            >
              {L('完整探针', 'Full Dashboard')} <ExternalLink size={12} />
            </button>
          </div>
        </div>

        <div style={{ marginTop: 12 }}>
          <svg
            viewBox="0 0 600 90"
            preserveAspectRatio="none"
            style={{ width: '100%', height: 72, display: 'block' }}
            aria-label={L('近 10 分钟流量', 'Last 10 min traffic')}
          >
            <polygon points={chartArea('down')} fill="#3b82f6" opacity="0.12" />
            <polygon points={chartArea('up')} fill="#f97316" opacity="0.12" />
            <polyline
              points={chartPoints('down')}
              fill="none"
              stroke="#3b82f6"
              strokeWidth="1.8"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            <polyline
              points={chartPoints('up')}
              fill="none"
              stroke="#f97316"
              strokeWidth="1.8"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </svg>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 11,
              color: 'var(--text-muted)',
              marginTop: 4,
            }}
          >
            <span>
              <span style={{ color: '#3b82f6' }}>— {L('下行', 'Down')}</span>
              {' · '}
              <span style={{ color: '#f97316' }}>— {L('上行', 'Up')}</span>
            </span>
            <span>{L('近 10 分钟', 'Last 10 min')}</span>
          </div>
        </div>

        {probe.demo && (
          <div
            style={{
              marginTop: 10,
              fontSize: 12,
              color: 'var(--amber)',
              background: 'var(--amber-soft)',
              padding: '7px 11px',
              borderRadius: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span>{L('当前为演示节点数据', 'Showing demo node data')}</span>
            {isAdmin && (
              <button
                className="btn btn-sm"
                style={{ background: 'transparent', color: 'var(--amber)', padding: '2px 6px' }}
                onClick={() => onOpenSettings('probe')}
              >
                {L('去配置真实地址 →', 'Set Live URL →')}
              </button>
            )}
          </div>
        )}

        {probe.error && (
          <div
            style={{
              marginTop: 10,
              fontSize: 12,
              color: 'var(--red)',
              background: 'var(--red-soft)',
              padding: '8px 12px',
              borderRadius: 12,
            }}
          >
            ⚠️ {probe.error}
          </div>
        )}
      </div>

      {/* 汇总卡：今日/累计流量、月均支出、剩余价值、最近到期 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
          gap: 8,
          marginTop: 10,
        }}
      >
        <div className="card" style={{ padding: '10px 12px' }}>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{L('今日流量', 'Today')}</div>
          <div style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
            ↓{formatBytes(todayDown)} · ↑{formatBytes(todayUp)}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
            {L('累计', 'Total')} ↓{formatBytes(totalCumDown)} · ↑{formatBytes(totalCumUp)}
          </div>
        </div>
        {billingSummary.hasBilling && (
          <>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{L('月均支出', 'Monthly cost')}</div>
              <div style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                {formatMoneyLine(billingSummary.monthly)}
                <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}> /{L('月', 'mo')}</span>
              </div>
              {fxRate && (
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                  1 USD = ¥{fxRate.rate.toFixed(4)}
                  {fxRate.date ? ` · ${fxRate.date}` : ''}
                </div>
              )}
            </div>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{L('剩余价值', 'Remaining value')}</div>
              <div style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                {formatMoneyLine(billingSummary.remaining)}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                {L('按剩余天数折算', 'Prorated by days left')}
              </div>
            </div>
            <div className="card" style={{ padding: '10px 12px' }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{L('最近到期', 'Next expiry')}</div>
              <div style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                {billingSummary.nearest
                  ? `${billingSummary.nearest.name} · ${billingSummary.nearest.days}${L('天后', 'd left')}`
                  : '—'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                {billingSummary.nearest?.dateText || ''}
              </div>
            </div>
          </>
        )}
      </div>

      {/* 地区筛选 */}
      {regions.length > 0 && (
        <div className="chip-row" style={{ marginTop: 12 }}>
          <button
            className={`chip ${selectedRegion === ALL_REGION ? 'active' : ''}`}
            onClick={() => setSelectedRegion(ALL_REGION)}
          >
            {L('全部', 'All')} {summary.total}
          </button>
          {regions.map((r) => (
            <button
              key={r.flag || 'unknown'}
              className={`chip ${selectedRegion === r.flag ? 'active' : ''}`}
              onClick={() => setSelectedRegion(r.flag)}
            >
              {r.flag ? `${r.flag} ${regionLabel(r.flag)}` : L('未知地区', 'Unknown')} {r.count}
            </button>
          ))}
        </div>
      )}

      {/* 节点列表头：状态筛选 + 搜索 + 排序 + 视图切换 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          marginTop: 12,
          marginBottom: 8,
        }}
      >
        <div style={{ fontSize: 15, fontWeight: 800 }}>
          {L('节点', 'Nodes')} {filteredNodes.length}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            className={`chip ${statusFilter === 'all' ? 'active' : ''}`}
            onClick={() => setStatusFilter('all')}
          >
            {L('全部', 'All')}
          </button>
          {summary.offline > 0 && (
            <button
              className={`chip ${statusFilter === 'offline' ? 'active' : ''}`}
              onClick={() => setStatusFilter('offline')}
            >
              {L('离线', 'Offline')} {summary.offline}
            </button>
          )}
          {expiringCount > 0 && (
            <button
              className={`chip ${statusFilter === 'expiring' ? 'active' : ''}`}
              onClick={() => setStatusFilter('expiring')}
            >
              {L('即将到期', 'Expiring')} {expiringCount}
            </button>
          )}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: '4px 8px',
              background: 'var(--card)',
            }}
          >
            <Search size={13} color="var(--text-muted)" />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder={L('搜索节点', 'Search nodes')}
              style={{
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--text)',
                fontSize: 13,
                width: 84,
              }}
            />
          </div>
          <select
            value={sortKey}
            onChange={(e) => setSortKey(e.target.value)}
            style={{
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: '5px 6px',
              background: 'var(--card)',
              color: 'var(--text)',
              fontSize: 13,
            }}
          >
            <option value="default">{L('默认排序', 'Default')}</option>
            <option value="cpu">{L('CPU 高 → 低', 'CPU high → low')}</option>
            <option value="ram">{L('内存高 → 低', 'RAM high → low')}</option>
            <option value="net">{L('流量高 → 低', 'Traffic high → low')}</option>
            <option value="expiry">{L('到期最近', 'Expiring soon')}</option>
          </select>
          <button
            type="button"
            className="icon-btn"
            title={viewMode === 'card' ? L('切换列表视图', 'List view') : L('切换卡片视图', 'Card view')}
            onClick={() => setViewMode((v) => (v === 'card' ? 'list' : 'card'))}
          >
            {viewMode === 'card' ? <List size={15} /> : <LayoutGrid size={15} />}
          </button>
        </div>
      </div>

      {/* 节点列表 */}
      {filteredNodes.length === 0 ? (
        <div className="card empty-state">
          <Server size={24} style={{ opacity: 0.5 }} />
          <div style={{ marginTop: 8 }}>{L('暂无可展示的节点数据', 'No nodes available')}</div>
        </div>
      ) : viewMode === 'list' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {filteredNodes.map((node) => {
            const billingInfo = billingByNode.get(node.uuid);
            const { lines: ispLines } = ispLinesForNode(latencyData, node, nodes.length);
            const bestIsp = pickBestLatencyLine(ispLines);
            return (
              <div
                className="card"
                key={node.uuid}
                style={{
                  padding: '10px 12px',
                  cursor: 'pointer',
                  border: node.online ? undefined : '1px solid var(--red)',
                }}
                onClick={() => setExpandedId(expandedId === node.uuid ? null : node.uuid)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 17 }}>{node.region || '🖥️'}</span>
                  <span style={{ fontWeight: 700, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {displayName(node)}
                  </span>
                  <span
                    style={{
                      color: node.online ? 'var(--green)' : 'var(--red)',
                      fontWeight: 600,
                      fontSize: 12,
                      flexShrink: 0,
                    }}
                  >
                    ● {node.online ? L('在线', 'Online') : L('离线', 'Offline')}
                  </span>
                  <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}>
                    CPU {node.online ? `${node.cpuUsage}%` : '—'} · {L('内存', 'RAM')} {node.online ? `${node.ramUsage}%` : '—'}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}>
                    ↓ {node.online ? formatSpeed(node.netDown) : '—'} · ↑ {node.online ? formatSpeed(node.netUp) : '—'}
                  </span>
                  {bestIsp && (
                    <span className={`latency-summary-pill ${latencyTone(bestIsp.avg, bestIsp.loss)}`}>
                      📶 {bestIsp.avg} ms
                    </span>
                  )}
                </div>
                {billingInfo && billingInfo.remainingDays !== null && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                    {billingInfo.isLongTerm
                      ? L('长期', 'Long-term')
                      : billingInfo.expired
                        ? L('已到期', 'Expired')
                        : L(`剩 ${billingInfo.remainingDays} 天`, `${billingInfo.remainingDays}d left`)}
                    {billingInfo.remainingValue !== null &&
                      ` · ${L('残值', 'Val')} ${billingInfo.currency}${formatMoneyAmount(billingInfo.remainingValue)}`}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="probe-node-grid">
        {filteredNodes.map((node) => {
          const isOpen = expandedId === node.uuid;
          const latencyLines = Array.isArray(node.latency) ? node.latency : [];
          const bestLatency = pickBestLatencyLine(latencyLines);
          const billingInfo = billingByNode.get(node.uuid);
          const { lines: ispLines, updatedAt: ispUpdatedAt } = ispLinesForNode(latencyData, node, nodes.length);
          return (
            <div
              className="card"
              key={node.uuid}
              style={{
                cursor: 'pointer',
                padding: 14,
                border: node.online ? undefined : '1px solid var(--red)',
              }}
              onClick={() => setExpandedId(isOpen ? null : node.uuid)}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <div className="row-icon-box" style={{ fontSize: 19 }}>
                    {node.region || '🖥️'}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div className="row-title" style={{ fontSize: 15 }}>
                      {isAdmin && editingUuid === node.uuid ? (
                        <span onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}>
                          <input
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') saveNodeName(node);
                              if (e.key === 'Escape') setEditingUuid(null);
                            }}
                            maxLength={32}
                            placeholder={node.name}
                            autoFocus
                            style={{ minWidth: 0, flex: 1, fontSize: 14, padding: '2px 6px', borderRadius: 6, border: '1px solid var(--text-muted)', background: 'transparent', color: 'inherit' }}
                          />
                          <button onClick={(e) => { e.stopPropagation(); saveNodeName(node); }} disabled={savingName} style={{ flexShrink: 0, cursor: 'pointer', background: 'none', border: 'none', padding: 0 }} title={L('保存', 'Save')}>✓</button>
                          <button onClick={(e) => { e.stopPropagation(); setEditingUuid(null); }} style={{ flexShrink: 0, cursor: 'pointer', background: 'none', border: 'none', padding: 0 }} title={L('取消', 'Cancel')}>✕</button>
                        </span>
                      ) : (
                        <span
                          style={{
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {displayName(node)}
                          {isAdmin && (
                            <button
                              onClick={(e) => { e.stopPropagation(); setEditingUuid(node.uuid); setDraftName(displayName(node)); }}
                              style={{ marginLeft: 6, cursor: 'pointer', background: 'none', border: 'none', padding: 0, fontSize: 12, opacity: 0.6 }}
                              title={L('改名', 'Rename')}
                            >
                              ✏️
                            </button>
                          )}
                        </span>
                      )}
                    </div>
                    <div className="row-desc" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span style={{ color: node.online ? 'var(--green)' : 'var(--red)', fontWeight: 600, flexShrink: 0 }}>
                        ● {node.online ? L('在线', 'Online') : L('离线', 'Offline')}
                      </span>
                      {node.online && <span style={{ flexShrink: 0 }}>· {formatUptime(node.uptime, lang)}</span>}
                      {billingInfo && billingInfo.remainingDays !== null && !billingInfo.isLongTerm && (
                        <span style={{ flexShrink: 0 }}>
                          ·{' '}
                          {billingInfo.expired
                            ? L('已到期', 'Expired')
                            : L(`剩 ${billingInfo.remainingDays} 天`, `${billingInfo.remainingDays}d left`)}
                        </span>
                      )}
                      {node.os && (
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          · {node.os}
                          {node.virtualization ? ` ${node.virtualization}` : ''}
                          {node.arch ? ` · ${node.arch}` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {bestLatency && (
                    <span
                      className={`latency-summary-pill ${latencyTone(bestLatency.avg, bestLatency.loss)}`}
                      title={L(
                        `最低平均延迟：${bestLatency.name} ${bestLatency.avg} ms`,
                        `Lowest avg latency: ${bestLatency.name} ${bestLatency.avg} ms`
                      )}
                    >
                      📶 {bestLatency.avg} ms
                    </span>
                  )}
                  <ChevronDown
                    size={16}
                    color="var(--text-muted)"
                    style={{
                      flexShrink: 0,
                      transform: isOpen ? 'rotate(180deg)' : 'none',
                      transition: 'transform 0.16s ease',
                    }}
                  />
                </div>
              </div>

              {billingInfo && (
                <div className="probe-billing-strip">
                  {billingInfo.isFree && (
                    <span className="probe-billing-pill free">{L('免费', 'Free')}</span>
                  )}
                  {billingInfo.isLongTerm ? (
                    <span className="probe-billing-pill">{L('长期', 'Long-term')}</span>
                  ) : billingInfo.expired ? (
                    <span className="probe-billing-pill danger">{L('已到期', 'Expired')}</span>
                  ) : billingInfo.remainingDays !== null ? (
                    <span
                      className={`probe-billing-pill ${billingInfo.remainingDays <= 7 ? 'warn' : ''}`}
                    >
                      {L(`剩 ${billingInfo.remainingDays} 天`, `${billingInfo.remainingDays}d left`)}
                    </span>
                  ) : null}
                  {billingInfo.remainingValue !== null && (
                    <span className="probe-billing-pill value">
                      {L(
                        `残值 ${billingInfo.currency}${formatMoneyAmount(billingInfo.remainingValue)}`,
                        `Val ${billingInfo.currency}${formatMoneyAmount(billingInfo.remainingValue)}`
                      )}
                    </span>
                  )}
                  {!billingInfo.isFree && billingInfo.remainingValue === null && billingInfo.price !== null && (
                    <span className="probe-billing-pill">
                      {billingInfo.currency}
                      {formatMoneyAmount(billingInfo.price)}
                      {billingInfo.billingCycle ? `/${billingInfo.billingCycle}d` : ''}
                    </span>
                  )}
                  {billingInfo.autoRenewal && !billingInfo.isLongTerm && (
                    <span
                      className="probe-billing-pill renew"
                      title={L('已开启自动续费', 'Auto-renewal enabled')}
                    >
                      🔁 {L('自动续费', 'Auto')}
                    </span>
                  )}
                </div>
              )}

              <div className="metric-grid">
                <div
                  className="metric-box"
                  title={L(
                    `${node.cpuName || (node.cpuCores ? `${node.cpuCores} 核` : 'CPU')} · 负载 ${Number(node.load1 || 0).toFixed(2)} / ${Number(node.load5 || 0).toFixed(2)} / ${Number(node.load15 || 0).toFixed(2)}`,
                    `${node.cpuName || (node.cpuCores ? `${node.cpuCores} Cores` : 'CPU')} · Load ${Number(node.load1 || 0).toFixed(2)} / ${Number(node.load5 || 0).toFixed(2)} / ${Number(node.load15 || 0).toFixed(2)}`
                  )}
                >
                  <div className="metric-top">
                    <span>CPU</span>
                    <span className="metric-val">{node.online ? `${node.cpuUsage}%` : '—'}</span>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${meterTone(node.cpuUsage)}`}
                      style={{ width: `${node.online ? node.cpuUsage : 0}%` }}
                    />
                  </div>
                  <div className="metric-sub">
                    {node.cpuCores > 0 ? `${node.cpuCores}C · ` : ''}
                    L {Number(node.load1 || 0).toFixed(2)}
                    {Number(node.load5 || 0) > 0 || Number(node.load15 || 0) > 0
                      ? ` / ${Number(node.load5 || 0).toFixed(2)} / ${Number(node.load15 || 0).toFixed(2)}`
                      : ''}
                  </div>
                </div>

                <div
                  className="metric-box"
                  title={
                    node.ramTotal > 0
                      ? `${formatBytes(node.ramUsed)} / ${formatBytes(node.ramTotal)}`
                      : undefined
                  }
                >
                  <div className="metric-top">
                    <span>{L('内存', 'RAM')}</span>
                    <span className="metric-val">{node.online ? `${node.ramUsage}%` : '—'}</span>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${meterTone(node.ramUsage)}`}
                      style={{ width: `${node.online ? node.ramUsage : 0}%` }}
                    />
                  </div>
                  <div className="metric-sub">
                    {node.online && node.ramTotal > 0
                      ? `${formatCompactBytes(node.ramUsed)} / ${formatCompactBytes(node.ramTotal)}`
                      : '—'}
                  </div>
                </div>

                <div
                  className="metric-box"
                  title={
                    node.diskTotal > 0
                      ? `${formatBytes(node.diskUsed)} / ${formatBytes(node.diskTotal)}`
                      : undefined
                  }
                >
                  <div className="metric-top">
                    <span>{L('硬盘', 'Disk')}</span>
                    <span className="metric-val">{node.online ? `${node.diskUsage}%` : '—'}</span>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${meterTone(node.diskUsage)}`}
                      style={{ width: `${node.online ? node.diskUsage : 0}%` }}
                    />
                  </div>
                  <div className="metric-sub">
                    {node.online && node.diskTotal > 0
                      ? `${formatCompactBytes(node.diskUsed)} / ${formatCompactBytes(node.diskTotal)}`
                      : '—'}
                  </div>
                </div>
              </div>

              {/* 三网延迟（节点每 5 分钟实测河南电信/联通/移动） */}
              {ispLines.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: 'var(--text-secondary)',
                      marginBottom: 6,
                    }}
                  >
                    {L('河南三网延迟', 'Henan ISP latency')}
                    {ispUpdatedAt && (
                      <span style={{ fontWeight: 400, color: 'var(--text-muted)', marginLeft: 6 }}>
                        {formatSlotTimeLabel(Date.parse(ispUpdatedAt), timezoneOffsetHours)}
                        {L(' 更新', ' updated')}
                      </span>
                    )}
                  </div>
                  {ispLines.map((line) => {
                    const avg = Number(line.avg);
                    const loss = Number(line.loss || 0);
                    const valid = Number.isFinite(avg) && !(loss >= 100);
                    const widthPct = valid ? Math.min(100, Math.max(2, (avg / 300) * 100)) : 0;
                    return (
                      <div key={line.name} style={{ marginBottom: 6 }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: 12,
                            color: 'var(--text-secondary)',
                            marginBottom: 3,
                          }}
                        >
                          <span>{line.name}</span>
                          <span>
                            <span className={`latency-ms ${latencyTone(valid ? avg : null, loss)}`}>
                              {valid ? `${Math.round(avg)} ms` : '—'}
                            </span>
                            <span className={`latency-loss ${lossTone(loss)}`} style={{ marginLeft: 8 }}>
                              {L(`丢包 ${loss}%`, `Loss ${loss}%`)}
                            </span>
                          </span>
                        </div>
                        <div className="progress-track">
                          <div
                            className={`progress-fill ${valid ? latencyTone(avg, loss) : 'bad'}`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {latencyLines.length > 0 && (
                <div className="latency-list">
                  {latencyLines.map((line, idx) => {
                    const noValidSample = line.loss >= 100 && (line.avg === 0 || line.avg === null);
                    const minLabel = noValidSample ? '—' : formatLatencyMs(line.min);
                    const maxLabel = noValidSample ? '—' : formatLatencyMs(line.max);
                    const latestLabel = noValidSample ? '—' : formatLatencyMs(line.latest);
                    const detailText = L(
                      `最低 ${minLabel} / 最高 ${maxLabel} / 最近 ${latestLabel}`,
                      `Min ${minLabel} / Max ${maxLabel} / Last ${latestLabel}`
                    );
                    const slots = Array.isArray(line.slots) && line.slots.length > 0 ? line.slots : null;
                    const slotStart = Number(line.slotStart || 0);
                    const slotMs = Number(line.slotMs || 300000);
                    const lineKeyPrefix = `${node.uuid}:${idx}:`;
                    const selectedSlotIdx =
                      slots && activeSlotKey.startsWith(lineKeyPrefix)
                        ? Number(activeSlotKey.slice(lineKeyPrefix.length))
                        : -1;
                    const selectedSlot =
                      slots && selectedSlotIdx >= 0 && selectedSlotIdx < slots.length
                        ? slots[selectedSlotIdx]
                        : null;
                    const hasAnyLossSlot =
                      slots && slots.some((s) => Array.isArray(s) && Number(s[1] || 0) > 0);
                    return (
                      <div className="latency-row" key={`${line.name}-${idx}`} title={detailText}>
                        <div className="latency-row-main">
                          <span className="latency-line-name">📶 {line.name}</span>
                          <div className="latency-line-metrics">
                            <span className={`latency-ms ${latencyTone(line.avg, line.loss)}`}>
                              {formatAvgLatency(line)}
                            </span>
                            <span className={`latency-loss ${lossTone(line.loss)}`}>
                              {L(`丢包 ${line.loss}%`, `Loss ${line.loss}%`)}
                            </span>
                          </div>
                        </div>
                        {slots && (
                          <div
                            className="latency-heatmap-strip"
                            role="group"
                            aria-label={L(`${line.name} 最近 1 小时延迟趋势`, `${line.name} 1h latency trend`)}
                          >
                            {slots.map((slot, sIdx) => {
                              const cls = classifyLatencySlot(slot, sIdx, slots.length);
                              const key = `${lineKeyPrefix}${sIdx}`;
                              const isSelected = activeSlotKey === key;
                              return (
                                <button
                                  type="button"
                                  key={sIdx}
                                  className={`latency-slot ${cls} ${isSelected ? 'selected' : ''}`}
                                  aria-pressed={isSelected}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveSlotKey((prev) => (prev === key ? '' : key));
                                  }}
                                />
                              );
                            })}
                          </div>
                        )}
                        {slots && selectedSlotIdx >= 0 && (
                          <div className="latency-slot-caption" onClick={(e) => e.stopPropagation()}>
                            {slotStart > 0 && (
                              <span>
                                {formatSlotTimeLabel(slotStart + selectedSlotIdx * slotMs, timezoneOffsetHours)}–
                                {formatSlotTimeLabel(slotStart + (selectedSlotIdx + 1) * slotMs, timezoneOffsetHours)}
                              </span>
                            )}
                            {!Array.isArray(selectedSlot) ? (
                              <span>
                                ·{' '}
                                {selectedSlotIdx === slots.length - 1
                                  ? L('当前时段采样中', 'Sampling in progress')
                                  : L('该时段无采样', 'No sample')}
                              </span>
                            ) : Number(selectedSlot[1] || 0) >= 100 || selectedSlot[0] === null ? (
                              <span className="bad">
                                · {L('全部超时 · 丢包 100%', 'Outage · 100% loss')}
                              </span>
                            ) : (
                              <>
                                <span>· {selectedSlot[0]} ms</span>
                                {Number(selectedSlot[1] || 0) > 0 && (
                                  <span className="bad">
                                    · {L(`丢包 ${selectedSlot[1]}%`, `Loss ${selectedSlot[1]}%`)}
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                        )}
                        {isOpen && slots && (line.loss > 0 || hasAnyLossSlot) && (
                          <div className="latency-loss-strip-wrap">
                            <span className="latency-loss-strip-label">{L('丢包', 'Loss')}</span>
                            <div className="latency-heatmap-strip compact">
                              {slots.map((slot, sIdx) => (
                                <span
                                  key={sIdx}
                                  className={`latency-slot ${classifyLossSlot(slot, sIdx, slots.length)}`}
                                />
                              ))}
                            </div>
                          </div>
                        )}
                        {isOpen && (
                          <div className="latency-row-detail">
                            {L(
                              `最低 ${minLabel} · 最高 ${maxLabel} · 最近 ${latestLabel}`,
                              `Min ${minLabel} · Max ${maxLabel} · Last ${latestLabel}`
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginTop: 10,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                }}
              >
                <span>
                  ↑ {node.online ? formatSpeed(node.netUp) : '—'} · ↓ {node.online ? formatSpeed(node.netDown) : '—'}
                </span>
                <span style={{ color: 'var(--text-muted)' }}>
                  {L('总计', 'Total')} ↑{formatBytes(node.totalUp)} / ↓{formatBytes(node.totalDown)}
                </span>
              </div>

              {isOpen && (
                <div
                  style={{
                    marginTop: 12,
                    paddingTop: 10,
                    borderTop: '1px solid var(--border)',
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: 8,
                  }}
                >
                  <div>{L('处理器：', 'CPU: ')}{node.cpuName || `${node.cpuCores || '?'} Cores`}</div>
                  <div>{L('架构：', 'Arch: ')}{node.arch || L('未知', 'Unknown')} {node.virtualization ? `(${node.virtualization})` : ''}</div>
                  <div>{L('内存：', 'RAM: ')}{formatBytes(node.ramUsed)} / {formatBytes(node.ramTotal)}</div>
                  <div>{L('硬盘：', 'Disk: ')}{formatBytes(node.diskUsed)} / {formatBytes(node.diskTotal)}</div>
                  <div>Load1/5/15: {node.load1} / {node.load5 ?? 0} / {node.load15 ?? 0}</div>
                  <div>
                    {L('标签：', 'Tags: ')}{node.tags?.length ? node.tags.join(' · ') : L('无', 'None')}
                  </div>
                  {billingInfo && (billingInfo.price !== null || billingInfo.isFree) && (
                    <div>
                      {L('续费：', 'Plan: ')}
                      {billingInfo.isFree
                        ? L('免费', 'Free')
                        : `${billingInfo.currency}${formatMoneyAmount(billingInfo.price)}${
                            billingInfo.billingCycle ? ` / ${billingInfo.billingCycle}${L('天', 'd')}` : ''
                          }`}
                    </div>
                  )}
                  {billingInfo && (billingInfo.isLongTerm || billingInfo.expiryDateText) && (
                    <div>
                      {L('到期：', 'Expires: ')}
                      {billingInfo.isLongTerm ? L('长期', 'Long-term') : billingInfo.expiryDateText}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
        </div>
      )}
    </>
  );
}
