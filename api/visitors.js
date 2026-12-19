export default async function handler(req, res) {
  try {
    const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://kxtiqtcxkcwdvljiadfn.supabase.co').replace(/\/+$/, '');
    const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!SERVICE_KEY) return res.status(500).json({ success: false, error: 'SUPABASE_SERVICE_ROLE_KEY is missing' });
    const headers = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };
    const now = Date.now(), nowIso = new Date(now).toISOString(), activeWindow = 2 * 60 * 1000;

    if (req.method === 'GET' && String(req.query?.analytics || '') === '1') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const anonKey = process.env.SUPABASE_ANON_KEY;
      const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
      if (!token || !anonKey || !adminEmail) return res.status(401).json({ success: false, error: 'سجل دخول الإدارة لعرض التحليلات.' });
      const auth = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: anonKey, Authorization: `Bearer ${token}` }, cache: 'no-store' });
      if (!auth.ok) return res.status(401).json({ success: false, error: 'جلسة الإدارة غير صالحة.' });
      const user = await auth.json();
      if (String(user?.email || '').trim().toLowerCase() !== adminEmail) return res.status(403).json({ success: false, error: 'ليس لديك صلاحية عرض التحليلات.' });

      const [vr, or, ar] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/site_visitors?select=visitor_id,first_seen,last_seen,visit_count,first_page,last_page,source&order=last_seen.desc&limit=10000`, { headers, cache: 'no-store' }),
        fetch(`${SUPABASE_URL}/rest/v1/orders?select=visitor_id,created_at,status&visitor_id=not.is.null&limit=10000`, { headers, cache: 'no-store' }),
        fetch(`${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id&last_seen=gte.${encodeURIComponent(new Date(now - activeWindow).toISOString())}`, { headers, cache: 'no-store' })
      ]);
      if (!vr.ok || !or.ok || !ar.ok) {
        console.error('VISITOR ANALYTICS READ ERROR', vr.status, or.status, ar.status);
        return res.status(500).json({ success: false, error: 'تعذر تحميل إحصائيات الزوار.' });
      }
      const [vRows, oRows, aRows] = await Promise.all([vr.json(), or.json(), ar.json()]);
      const rows = Array.isArray(vRows) ? vRows : [], orders = Array.isArray(oRows) ? oRows : [];
      const buyerIds = new Set(orders.map(x => String(x.visitor_id || '')).filter(Boolean));
      const buyers = buyerIds.size, totalVisitors = rows.length;
      return res.status(200).json({
        success: true,
        stats: {
          activeVisitors: Array.isArray(aRows) ? aRows.length : 0,
          totalVisitors,
          pageViews: rows.reduce((n, x) => n + Math.max(0, Number(x.visit_count) || 0), 0),
          buyers,
          orders: orders.length,
          visitorsWithoutOrder: Math.max(0, totalVisitors - buyers),
          conversionRate: totalVisitors ? Number((buyers / totalVisitors * 100).toFixed(1)) : 0
        },
        visitors: rows.slice(0, 100).map(x => ({ ...x, converted: buyerIds.has(String(x.visitor_id || '')) })),
        limited: rows.length >= 10000 || orders.length >= 10000
      });
    }

    if (req.method === 'POST') {
      const body = req.body || {}, visitorId = String(body.visitorId || '').trim().slice(0, 120);
      if (!visitorId) return res.status(400).json({ success: false, error: 'visitorId is required' });
      const active = await fetch(`${SUPABASE_URL}/rest/v1/active_visitors`, {
        method: 'POST', headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ visitor_id: visitorId, last_seen: nowIso })
      });
      if (!active.ok) return res.status(active.status).json({ success: false, error: (await active.text()) || 'Failed to update visitor' });

      try {
        if (body.pageView === true) {
          const existingResponse = await fetch(`${SUPABASE_URL}/rest/v1/site_visitors?visitor_id=eq.${encodeURIComponent(visitorId)}&select=visit_count,source&limit=1`, { headers, cache: 'no-store' });
          if (!existingResponse.ok) throw new Error('تعذر قراءة سجل الزائر');
          const existingRows = await existingResponse.json(), existing = Array.isArray(existingRows) ? existingRows[0] : null;
          const page = String(body.pageUrl || '/').slice(0, 300);
          let referrer = '';
          try { referrer = new URL(String(body.referrer || '')).hostname.slice(0, 150); } catch (_) {}
          const payload = {
            visitor_id: visitorId, last_seen: nowIso,
            visit_count: Math.max(0, Number(existing?.visit_count) || 0) + 1,
            last_page: page, updated_at: nowIso
          };
          if (!existing) Object.assign(payload, { first_seen: nowIso, first_page: page, source: referrer });
          else if (referrer && !existing.source) payload.source = referrer;
          const tracked = await fetch(`${SUPABASE_URL}/rest/v1/site_visitors`, {
            method: 'POST', headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(payload)
          });
          if (!tracked.ok) throw new Error(await tracked.text());
        } else {
          await fetch(`${SUPABASE_URL}/rest/v1/site_visitors?visitor_id=eq.${encodeURIComponent(visitorId)}`, {
            method: 'PATCH', headers: { ...headers, Prefer: 'return=minimal' },
            body: JSON.stringify({ last_seen: nowIso, updated_at: nowIso })
          });
        }
      } catch (trackingError) {
        console.error('VISITOR ANALYTICS TRACK ERROR:', trackingError);
      }

      await fetch(`${SUPABASE_URL}/rest/v1/active_visitors?last_seen=lt.${encodeURIComponent(new Date(now - activeWindow).toISOString())}`, { method: 'DELETE', headers });
      const countResponse = await fetch(`${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id`, { headers, cache: 'no-store' });
      const current = await countResponse.json();
      return res.status(200).json({ success: true, count: Array.isArray(current) ? current.length : 0 });
    }
    if (req.method === 'GET') {
      const cutoff = new Date(now - activeWindow).toISOString();
      const response = await fetch(`${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id&last_seen=gte.${encodeURIComponent(cutoff)}`, { headers, cache: 'no-store' });
      const current = await response.json();
      return res.status(200).json({ success: true, count: Array.isArray(current) ? current.length : 0 });
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  } catch (error) {
    console.error('VISITORS API ERROR:', error);
    return res.status(500).json({ success: false, error: error?.message || 'حدث خطأ في عداد الزوار' });
  }
}
