import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Radar, RefreshCw, Search } from 'lucide-react';
import { useI18n } from '../lib/i18n.jsx';
import { openExternalUrl } from '../lib/telegram.js';

// 补货监控 tab：数据直接来自自建 StockPing API（浏览器跨域拉取，CORS *），
// 不经过 Worker 后端。打开即拉取，之后每 60 秒自动刷新；拉取失败保留旧数据。
const API_BASE = 'https://stock.899215.xyz';
const POLL_MS = 60000;
const WATCH_IDS = [
  'dmit:253',
  'dmit:259',
  'dmit:254',
  'dmit:260',
  'zgovps:142',
  'zgovps:143',
  'zgovps:68',
  'zgovps:134',
  'zgovps:136',
];
const HIGHLIGHT_ID = 'zgovps:134';
const CHEAP_MONTHLY_MAX = 5;
const CHEAP_ANNUAL_MAX = 30;
const CHEAP_LIST_MAX = 30;
const CHEAP_SKIP_MERCHANTS = new Set(['dmit', 'zgovps']);

function priceNumbers(product) {
  const pr = product?.price || {};
  const amt = pr.amount;
  const cyc = String(pr.cycle || '').toLowerCase();
  if (amt === null || amt === undefined) return [null, null];
  if (cyc === 'month' || cyc === 'monthly') return [amt, amt * 12];
  if (cyc === 'year' || cyc === 'annual' || cyc === 'annually') return [amt / 12, amt];
  if (cyc === 'quarter' || cyc === 'quarterly') return [amt / 3, amt * 4];
  if (cyc === 'half' || cyc === 'semiannual' || cyc === 'semi-annual') return [amt / 6, amt * 2];
  return [null, null];
}

function isCheap(product) {
  const [monthly, annual] = priceNumbers(product);
  return (monthly !== null && monthly <= CHEAP_MONTHLY_MAX) || (annual !== null && annual <= CHEAP_ANNUAL_MAX);
}

function fmtChecked(iso) {
  if (!iso) return '';
  return `${String(iso).slice(5, 10)} ${String(iso).slice(11, 16)}`;
}

function specTextOf(product) {
  if (!product) return '';
  if (product.spec_text) return product.spec_text;
  const spec = product.spec || {};
  const parts = [];
  if (spec.cpu) parts.push(`${spec.cpu}C`);
  if (typeof spec.ram_mb === 'number') parts.push(spec.ram_mb >= 1024 ? `${spec.ram_mb / 1024}G` : `${spec.ram_mb}M`);
  if (spec.disk_gb) parts.push(`${spec.disk_gb}GB${spec.disk_type ? ` ${spec.disk_type}` : ''}`);
  if (typeof spec.port_mbps === 'number') {
    parts.push(spec.port_mbps >= 1000 ? `${spec.port_mbps / 1000}Gbps` : `${spec.port_mbps}Mbps`);
  }
  if (spec.traffic_unlimited) parts.push('流量不限');
  else if (typeof spec.traffic_gb === 'number') parts.push(spec.traffic_gb >= 1024 ? `${spec.traffic_gb / 1024}TB/月` : `${spec.traffic_gb}GB/月`);
  return parts.join(' ');
}

function StockPill({ product, L }) {
  if (!product) {
    return <span className="pill">—</span>;
  }
  if (product.in_stock) {
    return (
      <span className="pill" style={{ color: 'var(--green)', fontWeight: 700 }}>
        ● {L('有货', 'In stock')}
      </span>
    );
  }
  if (product.status === 'unknown') {
    return <span className="pill">? {L('未知', 'Unknown')}</span>;
  }
  return (
    <span className="pill" style={{ opacity: 0.75 }}>
      ● {L('售罄', 'Sold out')}
    </span>
  );
}

function BuyButton({ product, primary, L }) {
  if (!product?.url) return null;
  return (
    <button
      type="button"
      className={`btn btn-sm ${primary ? 'btn-primary' : 'btn-soft'}`}
      onClick={() => openExternalUrl(product.url)}
    >
      {L('去下单', 'Buy')} <ExternalLink size={12} />
    </button>
  );
}

export default function MonitorTab({ onToast }) {
  const { L } = useI18n();
  const [merchants, setMerchants] = useState(null);
  const [watched, setWatched] = useState({});
  const [cheap, setCheap] = useState(null);
  const [cheapLoading, setCheapLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [countdown, setCountdown] = useState(60);
  const [merchantsOpen, setMerchantsOpen] = useState(false);
  const [cheapOpen, setCheapOpen] = useState(false);
  const [merchantQuery, setMerchantQuery] = useState('');
  const loadingRef = useRef(false);
  const nextRefreshRef = useRef(0);

  const fetchJson = async (path) => {
    const res = await fetch(`${API_BASE}${path}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const loadAll = useCallback(
    async (silent = false) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      try {
        if (!silent) setLoading(true);
        else setRefreshing(true);
        setLoadError('');
        const [merchantsRes, ...watchedRes] = await Promise.all([
          fetchJson('/v1/merchants'),
          ...WATCH_IDS.map((id) =>
            fetchJson(`/v1/products/${encodeURIComponent(id)}`).catch(() => null)
          ),
        ]);
        const list = Array.isArray(merchantsRes?.merchants) ? merchantsRes.merchants : [];
        setMerchants({
          list,
          totalProducts: list.reduce((s, m) => s + Number(m.products || 0), 0),
          totalInStock: list.reduce((s, m) => s + Number(m.in_stock || 0), 0),
          updatedAt: list.reduce((latest, m) => (m.last_checked > latest ? m.last_checked : latest), ''),
        });
        const fresh = {};
        watchedRes.forEach((p, i) => {
          if (p && p.id) fresh[p.id] = p;
          else if (!p) fresh[WATCH_IDS[i]] = null;
        });
        setWatched((prev) => {
          const next = { ...prev };
          for (const [id, p] of Object.entries(fresh)) {
            if (p) next[id] = p;
          }
          return next;
        });
      } catch (err) {
        const msg = err?.message || L('补货数据拉取失败，请稍后重试', 'Failed to fetch restock data, please retry');
        setLoadError(msg);
        if (!silent) onToast?.(msg);
      } finally {
        loadingRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [L, onToast]
  );

  useEffect(() => {
    loadAll(false);
    nextRefreshRef.current = Date.now() + POLL_MS;
    const tick = setInterval(() => {
      const remain = Math.max(0, Math.ceil((nextRefreshRef.current - Date.now()) / 1000));
      setCountdown(remain);
      if (remain <= 0) {
        nextRefreshRef.current = Date.now() + POLL_MS;
        loadAll(true);
      }
    }, 1000);
    return () => clearInterval(tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRefresh = () => {
    nextRefreshRef.current = Date.now() + POLL_MS;
    setCountdown(60);
    loadAll(true);
  };

  const loadCheap = async () => {
    if (cheap || cheapLoading) return;
    setCheapLoading(true);
    try {
      const data = await fetchJson('/v1/products?in_stock=1');
      const list = (Array.isArray(data?.products) ? data.products : [])
        .filter((p) => !CHEAP_SKIP_MERCHANTS.has(p.merchant) && isCheap(p))
        .sort((a, b) => (priceNumbers(a)[0] ?? 1e9) - (priceNumbers(b)[0] ?? 1e9))
        .slice(0, CHEAP_LIST_MAX);
      setCheap(list);
    } catch (err) {
      onToast?.(err?.message || L('便宜货拉取失败', 'Failed to fetch cheap plans'));
    } finally {
      setCheapLoading(false);
    }
  };

  const toggleCheap = () => {
    const next = !cheapOpen;
    setCheapOpen(next);
    if (next) loadCheap();
  };

  const watchedList = WATCH_IDS.map((id) => watched[id]).filter(Boolean);
  const watchedInStock = watchedList.filter((p) => p.in_stock).length;
  const highlight = watched[HIGHLIGHT_ID] || null;
  const merchantList = (merchants?.list || [])
    .filter((m) => {
      const q = merchantQuery.trim().toLowerCase();
      if (!q) return true;
      return `${m.name || ''} ${m.id || ''}`.toLowerCase().includes(q);
    })
    .sort((a, b) => Number(b.in_stock || 0) - Number(a.in_stock || 0) || String(a.name || '').localeCompare(String(b.name || '')));
  const hasData = Boolean(merchants) || watchedList.length > 0;

  if (loading && !hasData) {
    return (
      <div className="card empty-state">
        <RefreshCw size={22} className="spin" color="var(--accent)" />
        <div style={{ marginTop: 10 }}>{L('正在拉取补货数据…', 'Fetching restock data…')}</div>
      </div>
    );
  }

  if (loadError && !hasData) {
    return (
      <div className="card empty-state">
        <div style={{ fontSize: 28, marginBottom: 8 }}>⚠️</div>
        <div style={{ fontWeight: 700, color: 'var(--text)', fontSize: 15 }}>
          {L('补货数据拉取失败', 'Failed to Load Restock Data')}
        </div>
        <div style={{ marginTop: 6, lineHeight: 1.5, color: 'var(--text-secondary)' }}>{loadError}</div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 14 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={refreshing} onClick={handleRefresh}>
            <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {L('点击重试', 'Retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* 状态条：重点有货数 + 商家/产品总数 + 倒计时刷新 */}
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
          <span style={{ color: watchedInStock > 0 ? 'var(--green)' : 'var(--text-muted)' }}>●</span>{' '}
          {watchedInStock} / {WATCH_IDS.length} {L('款重点有货', 'watched in stock')}
        </span>
        <span>
          {merchants?.list?.length || 0} {L('家商家', 'merchants')} · {merchants?.totalProducts || 0}{' '}
          {L('款产品', 'products')} · {merchants?.totalInStock || 0} {L('在售', 'in stock')}
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
          {merchants?.updatedAt && (
            <span>
              {L('更新于', 'Updated')} {fmtChecked(merchants.updatedAt)}
            </span>
          )}
          <span>
            {countdown}
            {L('秒后刷新', 's to refresh')}
          </span>
          <button
            className="icon-btn accent"
            title={L('立即刷新', 'Refresh now')}
            disabled={refreshing}
            onClick={handleRefresh}
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          </button>
        </span>
      </div>

      {loadError && hasData && (
        <div
          style={{
            marginBottom: 10,
            fontSize: 12,
            color: 'var(--red)',
            background: 'var(--red-soft)',
            padding: '8px 12px',
            borderRadius: 12,
          }}
        >
          ⚠️ {L('刷新失败，显示的是旧数据', 'Refresh failed, showing cached data')} · {loadError}
        </div>
      )}

      {/* LA 特价 Starter 高亮卡 */}
      {highlight && (
        <div
          className="card"
          style={{
            padding: 14,
            marginBottom: 10,
            border: '1px solid var(--amber)',
            background: 'var(--amber-soft)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 15, fontWeight: 800 }}>
              ⭐ {L('重点等补货', 'Waiting for restock')}
            </span>
            <StockPill product={highlight} L={L} />
            <span style={{ marginLeft: 'auto' }}>
              <BuyButton product={highlight} primary={highlight.in_stock} L={L} />
            </span>
          </div>
          <div style={{ fontSize: 16, fontWeight: 800, marginTop: 8 }}>
            {highlight.merchant_name || 'ZgoCloud'} · {highlight.name}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
            {highlight.price?.text || ''} · {specTextOf(highlight)}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
            {highlight.in_stock
              ? L('已补货，尽快下单', 'Back in stock — order soon')
              : L('售罄中，补货会第一时间推送到 Telegram', 'Sold out — restock alerts go to Telegram')}
            {highlight.last_checked ? ` · ${L('检测于', 'Checked')} ${fmtChecked(highlight.last_checked)}` : ''}
          </div>
        </div>
      )}

      {/* 9 款重点列表 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <div style={{ fontSize: 15, fontWeight: 800 }}>
          <Radar size={15} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          {L('重点盯梢', 'Watched plans')} {watchedList.length}
        </div>
      </div>
      {watchedList.length === 0 ? (
        <div className="card empty-state">
          <div style={{ marginTop: 8 }}>{L('暂无重点产品数据', 'No watched products yet')}</div>
        </div>
      ) : (
        <div className="probe-node-grid">
          {watchedList.map((p) => (
            <div
              className="card"
              key={p.id}
              style={{ padding: 14, border: p.in_stock ? '1px solid var(--green)' : undefined }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 800, fontSize: 14, flex: 1, minWidth: 0 }}>
                  {p.merchant_name || p.merchant} · {p.name}
                </span>
                <StockPill product={p} L={L} />
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 6 }}>
                {p.price?.text || ''} · {specTextOf(p)}
              </div>
              {p.line && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{p.line}</div>
              )}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginTop: 10,
                }}
              >
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {p.last_checked ? `${L('检测于', 'Checked')} ${fmtChecked(p.last_checked)}` : ''}
                </span>
                <BuyButton product={p} primary={p.in_stock} L={L} />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 便宜货（其他商家，点开才拉取） */}
      <div
        className="card"
        style={{ padding: '10px 12px', marginTop: 12, cursor: 'pointer' }}
        onClick={toggleCheap}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontWeight: 800, fontSize: 14 }}>
            💰 {L('便宜货', 'Cheap plans')}（≤ $5/{L('月', 'mo')} {L('或', 'or')} ≤ $30/{L('年', 'yr')}）
          </span>
          {cheap && <span className="pill">{cheap.length}</span>}
          <ChevronDown
            size={16}
            color="var(--text-muted)"
            style={{
              marginLeft: 'auto',
              transform: cheapOpen ? 'rotate(180deg)' : 'none',
              transition: 'transform 0.16s ease',
            }}
          />
        </div>
        {cheapOpen && (
          <div style={{ marginTop: 10 }} onClick={(e) => e.stopPropagation()}>
            {cheapLoading && (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                <RefreshCw size={13} className="spin" /> {L('正在拉取…', 'Loading…')}
              </div>
            )}
            {!cheapLoading && cheap && cheap.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                {L('当前没有符合条件的便宜货在售', 'No cheap plans in stock right now')}
              </div>
            )}
            {!cheapLoading &&
              cheap &&
              cheap.map((p) => (
                <div
                  key={p.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '8px 0',
                    borderTop: '1px solid var(--border)',
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {p.merchant_name || p.merchant} · {p.name}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {p.price?.text || ''} · {specTextOf(p)}
                    </div>
                  </div>
                  <BuyButton product={p} primary={false} L={L} />
                </div>
              ))}
            {!cheapLoading && cheap && cheap.length > 0 && (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
                {L('仅展示最便宜的前 30 款', 'Showing the 30 cheapest')}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 40 家商家概览 */}
      <div className="card" style={{ padding: '10px 12px', marginTop: 12 }}>
        <div
          style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
          onClick={() => setMerchantsOpen((v) => !v)}
        >
          <span style={{ fontWeight: 800, fontSize: 14 }}>
            🏪 {L('商家概览', 'Merchants')} {merchants?.list?.length || 0}
          </span>
          <ChevronDown
            size={16}
            color="var(--text-muted)"
            style={{
              marginLeft: 'auto',
              transform: merchantsOpen ? 'rotate(180deg)' : 'none',
              transition: 'transform 0.16s ease',
            }}
          />
        </div>
        {merchantsOpen && (
          <div style={{ marginTop: 8 }} onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: '4px 8px',
                background: 'var(--card)',
                marginBottom: 6,
              }}
            >
              <Search size={13} color="var(--text-muted)" />
              <input
                value={merchantQuery}
                onChange={(e) => setMerchantQuery(e.target.value)}
                placeholder={L('搜索商家', 'Search merchants')}
                style={{
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--text)',
                  fontSize: 13,
                  width: '100%',
                }}
              />
            </div>
            {merchantList.map((m) => (
              <div
                key={m.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '7px 0',
                  borderTop: '1px solid var(--border)',
                  opacity: m.online === false ? 0.55 : 1,
                }}
              >
                <span
                  style={{
                    color: m.online === false ? 'var(--red)' : 'var(--green)',
                    fontSize: 12,
                    flexShrink: 0,
                  }}
                >
                  ●
                </span>
                <span style={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {m.name || m.id}
                </span>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}>
                  {L('在售', 'In stock')} {m.in_stock || 0} / {L('共', '')}
                  {m.products || 0}
                </span>
              </div>
            ))}
            {merchantList.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '8px 0' }}>
                {L('没有匹配的商家', 'No matching merchants')}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
