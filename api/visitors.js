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

      function egyptBoundary(dateText) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateText || ''));
        if (!match) throw new Error('صيغة التاريخ غير صحيحة.');
        const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        let guess = target;
        for (let i = 0; i < 3; i++) {
          const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(guess));
          const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
          const localAsUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), Number(values.hour), Number(values.minute), Number(values.second));
          guess = target - (localAsUtc - guess);
        }
        return new Date(guess).toISOString();
      }
      function cairoDay(iso) {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso));
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return values.year + '-' + values.month + '-' + values.day;
      }
      const today = cairoDay(nowIso);
      const defaultFrom = cairoDay(new Date(new Date(egyptBoundary(today)).getTime() - 6 * 86400000).toISOString());
      const from = String(req.query?.from || defaultFrom), to = String(req.query?.to || today);
      let startIso, endIso;
      try {
        startIso = egyptBoundary(from);
        const [y,m,d] = to.split('-').map(Number);
        endIso = egyptBoundary(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10));
        if (startIso >= endIso || endIso > new Date(now + 86400000).toISOString()) throw new Error('نطاق التاريخ غير صالح.');
      } catch (dateError) {
        return res.status(400).json({ success: false, error: dateError.message || 'نطاق التاريخ غير صالح.' });
      }
      const [er, vr, ar] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/analytics_events?select=event_key,event_type,visitor_id,created_at,page_path&created_at=gte.${encodeURIComponent(startIso)}&created_at=lt.${encodeURIComponent(endIso)}&order=created_at.asc&limit=10000`, { headers, cache: 'no-store' }),
        fetch(`${SUPABASE_URL}/rest/v1/site_visitors?select=visitor_id,first_seen,last_seen,visit_count,first_page,last_page,source&last_seen=gte.${encodeURIComponent(startIso)}&last_seen=lt.${encodeURIComponent(endIso)}&order=last_seen.desc&limit=10000`, { headers, cache: 'no-store' }),
        fetch(`${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id&last_seen=gte.${encodeURIComponent(new Date(now - activeWindow).toISOString())}&limit=10000`, { headers, cache: 'no-store' })
      ]);
      if (!er.ok || !vr.ok || !ar.ok) {
        console.error('VISITOR ANALYTICS READ ERROR', er.status, vr.status, ar.status);
        return res.status(500).json({ success: false, error: 'تعذر تحميل إحصائيات الزوار.' });
      }
      const [eventRows, visitorRows, activeRows] = await Promise.all([er.json(), vr.json(), ar.json()]);
      const events = Array.isArray(eventRows) ? eventRows : [];
      const purchaseEvents = events.filter(row => row.event_type === 'purchase');
      const buyers = new Set(purchaseEvents.map(row => String(row.visitor_id || '')).filter(Boolean));
      const visitorIds = new Set(events.filter(row => row.event_type === 'page_view').map(row => String(row.visitor_id || '')).filter(Boolean));
      const cartEvents = events.filter(row => row.event_type === 'add_to_cart');
      const removeCartEvents = events.filter(row => row.event_type === 'remove_from_cart');
      const cartVisitors = new Set(cartEvents.map(row => String(row.visitor_id || '')).filter(Boolean));
      const cartActivityByVisitor = new Map();
      for (const event of events) {
        if (!event.visitor_id || !['add_to_cart', 'remove_from_cart'].includes(event.event_type)) continue;
        const visitorId = String(event.visitor_id);
        cartActivityByVisitor.set(visitorId, (cartActivityByVisitor.get(visitorId) || 0) + (event.event_type === 'add_to_cart' ? 1 : -1));
      }
      const visitorsWithItemsInCart = new Set(Array.from(cartActivityByVisitor).filter(([, net]) => net > 0).map(([visitorId]) => visitorId));
      const cartBuyers = new Set(Array.from(buyers).filter(visitorId => visitorsWithItemsInCart.has(visitorId)));
      const netAddToCart = cartEvents.length - removeCartEvents.length;
      const dailyMap = new Map();
      const dailyVisitorSets = new Map();
      const cursor = new Date(startIso);
      while (cursor < new Date(endIso)) {
        const day = cairoDay(cursor.toISOString());
        dailyMap.set(day, { date: day, visitors: 0, addToCart: 0, removeFromCart: 0, netAddToCart: 0, purchases: 0 });
        dailyVisitorSets.set(day, new Set());
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      for (const event of events) {
        const day = dailyMap.get(cairoDay(event.created_at));
        if (!day) continue;
        if (event.event_type === 'page_view' && event.visitor_id) dailyVisitorSets.get(cairoDay(event.created_at))?.add(String(event.visitor_id));
        if (event.event_type === 'add_to_cart') day.addToCart += 1;
        if (event.event_type === 'remove_from_cart') day.removeFromCart += 1;
      }
      for (const day of dailyMap.values()) day.netAddToCart = day.addToCart - day.removeFromCart;
      for (const [day, visitorSet] of dailyVisitorSets) dailyMap.get(day).visitors = visitorSet.size;
      for (const purchase of purchaseEvents) {
        const day = dailyMap.get(cairoDay(purchase.created_at));
        if (day) day.purchases += 1;
      }
      const totalVisitors = visitorIds.size, purchaseCount = purchaseEvents.length;
      return res.status(200).json({
        success: true, range: { from, to, timezone: 'Africa/Cairo' },
        stats: {
          activeVisitors: Array.isArray(activeRows) ? activeRows.length : 0,
          totalVisitors,
          pageViews: events.filter(row => row.event_type === 'page_view').length,
          addToCart: cartEvents.length,
          removeFromCart: removeCartEvents.length,
          netAddToCart,
          cartVisitors: cartVisitors.size,
          buyers: buyers.size,
          purchases: purchaseCount,
          visitorsWithoutOrder: Math.max(0, totalVisitors - buyers.size),
          visitorToCartRate: totalVisitors ? Number((cartVisitors.size / totalVisitors * 100).toFixed(1)) : 0,
          cartToPurchaseRate: cartVisitors.size ? Number((cartBuyers.size / cartVisitors.size * 100).toFixed(1)) : 0,
          conversionRate: totalVisitors ? Number((buyers.size / totalVisitors * 100).toFixed(1)) : 0
        },
        daily: Array.from(dailyMap.values()),
        visitors: (Array.isArray(visitorRows) ? visitorRows : []).slice(0, 100).map(row => ({ ...row, converted: buyers.has(String(row.visitor_id || '')) })),
        limited: events.length >= 10000 || (Array.isArray(visitorRows) && visitorRows.length >= 10000)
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

      const eventType = String(body.eventType || '').trim();
      if (['page_view', 'add_to_cart', 'remove_from_cart'].includes(eventType)) {
        const eventKey = String(body.eventKey || '').trim().slice(0, 180);
        if (eventKey) {
          const eventResponse = await fetch(`${SUPABASE_URL}/rest/v1/analytics_events?on_conflict=event_key`, {
            method: 'POST',
            headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=minimal' },
            body: JSON.stringify({ event_key: eventKey, event_type: eventType, visitor_id: visitorId, page_path: String(body.pageUrl || '').slice(0, 300) || null })
          });
          if (!eventResponse.ok) console.error('ANALYTICS EVENT INSERT ERROR:', eventResponse.status, await eventResponse.text());
        }
      }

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
