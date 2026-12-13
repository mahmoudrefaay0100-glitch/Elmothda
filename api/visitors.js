export default async function handler(req, res) {
    try {
        const SUPABASE_URL =
            process.env.SUPABASE_URL ||
            'https://kxtiqtcxkcwdvljiadfn.supabase.co';

        const action = String(req.query?.action || req.body?.action || '').trim();

        // This public-key configuration endpoint does not need database access.
        // Return it before checking the service-role key so Preview can reach it.
        if (req.method === 'GET' && action === 'push-config') {
            return res.status(200).json({
                success: true,
                publicKey: process.env.VAPID_PUBLIC_KEY || ''
            });
        }

        const SUPABASE_SERVICE_ROLE_KEY =
            process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!SUPABASE_SERVICE_ROLE_KEY) {
            return res.status(500).json({
                success: false,
                error: 'SUPABASE_SERVICE_ROLE_KEY is missing'
            });
        }

        const now = Date.now();

        const adminToken = String(
            req.headers?.authorization || ''
        ).replace(/^Bearer\\s+/i, '').trim();

        async function requireAdmin() {
            const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
            const anonKey = process.env.SUPABASE_ANON_KEY || '';
            if (!adminToken || !adminEmail || !anonKey) return false;
            const auth = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
                headers: {
                    apikey: anonKey,
                    Authorization: `Bearer ${adminToken}`
                },
                cache: 'no-store'
            });
            if (!auth.ok) return false;
            const user = await auth.json();
            return Boolean(user?.id) &&
                String(user.email || '').trim().toLowerCase() === adminEmail;
        }

        const dbHeaders = {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'Content-Type': 'application/json'
        };

        if (req.method === 'POST' && action === 'subscribe') {
            if (!(await requireAdmin())) {
                return res.status(403).json({
                    success: false,
                    error: 'يجب تسجيل الدخول بحساب الإدارة لتفعيل الإشعارات.'
                });
            }

            const subscription = req.body?.subscription;
            if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
                return res.status(400).json({
                    success: false,
                    error: 'بيانات اشتراك الإشعارات غير مكتملة.'
                });
            }

            const saved = await fetch(
                `${SUPABASE_URL}/rest/v1/push_subscriptions?on_conflict=endpoint`,
                {
                    method: 'POST',
                    headers: { ...dbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
                    body: JSON.stringify({
                        endpoint: subscription.endpoint,
                        subscription,
                        device_label: String(req.body?.deviceLabel || 'Admin device').slice(0, 100),
                        last_seen: new Date().toISOString()
                    })
                }
            );

            if (!saved.ok) {
                throw new Error('تعذر حفظ اشتراك هذا الجهاز.');
            }

            return res.status(200).json({ success: true });
        }

        if (req.method === 'POST' && action === 'event') {
            const origin = String(req.headers?.origin || '');
            const allowedOrigins = new Set([
                'https://elmothdafurniture.com',
                'https://www.elmothdafurniture.com'
            ]);
            if (!allowedOrigins.has(origin)) {
                return res.status(403).json({
                    success: false,
                    error: 'مصدر الطلب غير مسموح.'
                });
            }

            const type = String(req.body?.eventType || '');
            if (!['visit', 'cart'].includes(type)) {
                return res.status(400).json({ success: false, error: 'نوع الحدث غير مدعوم.' });
            }

            const sessionId = String(req.body?.sessionId || '');
            if (!/^[a-zA-Z0-9-]{16,80}$/.test(sessionId)) {
                return res.status(400).json({ success: false, error: 'معرّف الجلسة غير صالح.' });
            }

            const bucket = type === 'visit'
                ? 'session'
                : String(req.body?.productId || 'product').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) +
                  '-' + Math.floor(now / (10 * 60 * 1000));

            const eventKey = `${type}:${sessionId}:${bucket}`;
            const claim = await fetch(
                `${SUPABASE_URL}/rest/v1/push_events`,
                {
                    method: 'POST',
                    headers: { ...dbHeaders, Prefer: 'resolution=ignore-duplicates,return=representation' },
                    body: JSON.stringify({
                        event_key: eventKey,
                        event_type: type
                    })
                }
            );

            if (!claim.ok) {
                throw new Error('تعذر تسجيل حدث الإشعار.');
            }

            const claimed = await claim.json();
            if (!Array.isArray(claimed) || !claimed.length) {
                return res.status(200).json({ success: true, duplicate: true });
            }

            const { sendPushNotification } = await import('../lib/push.js');
            const title = type === 'visit'
                ? 'زائر جديد على الموقع'
                : 'إضافة منتج إلى السلة';
            const body = type === 'visit'
                ? 'يوجد زائر جديد يتصفح متجر المتحدة.'
                : `تمت إضافة منتج إلى السلة: ${String(req.body?.productTitle || 'منتج').slice(0, 70)}`;

            try {
                await sendPushNotification({
                    title,
                    body,
                    url: '/',
                    tag: eventKey
                });
            } catch (pushError) {
                console.error('PUBLIC EVENT PUSH ERROR:', pushError);
            }

            return res.status(200).json({ success: true });
        }


        // مدة اعتبار الزائر نشطًا: 2 دقيقة
        const activeWindow = 2 * 60 * 1000;

        // ------------------------------------------------
        // POST = تسجيل/تحديث زائر
        // ------------------------------------------------
        if (req.method === 'POST') {

            const visitorId =
                req.body?.visitorId;

            if (!visitorId) {
                return res.status(400).json({
                    success: false,
                    error: 'visitorId is required'
                });
            }

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/active_visitors`,
                    {
                        method: 'POST',

                        headers: {
                            apikey:
                                SUPABASE_SERVICE_ROLE_KEY,

                            Authorization:
                                `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,

                            'Content-Type':
                                'application/json',

                            Prefer:
                                'resolution=merge-duplicates,return=minimal'
                        },

                        body: JSON.stringify({
                            visitor_id:
                                visitorId,

                            last_seen:
                                new Date(now).toISOString()
                        })
                    }
                );

            if (!response.ok) {
                const errorText =
                    await response.text();

                return res.status(
                    response.status
                ).json({
                    success: false,
                    error:
                        errorText ||
                        'Failed to update visitor'
                });
            }

            // حذف الزوار الذين لم يظهروا خلال آخر دقيقتين
            await fetch(
                `${SUPABASE_URL}/rest/v1/active_visitors?last_seen=lt.${encodeURIComponent(
                    new Date(
                        now - activeWindow
                    ).toISOString()
                )}`,
                {
                    method: 'DELETE',

                    headers: {
                        apikey:
                            SUPABASE_SERVICE_ROLE_KEY,

                        Authorization:
                            `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
                    }
                }
            );

            // حساب عدد الزوار النشطين
            const countResponse =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id`,
                    {
                        method: 'GET',

                        headers: {
                            apikey:
                                SUPABASE_SERVICE_ROLE_KEY,

                            Authorization:
                                `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
                        }
                    }
                );

            const visitors =
                await countResponse.json();

            return res.status(200).json({
                success: true,
                count:
                    Array.isArray(visitors)
                        ? visitors.length
                        : 0
            });
        }

        // ------------------------------------------------
        // GET = معرفة عدد الموجودين الآن
        // ------------------------------------------------
        if (req.method === 'GET') {

            const cutoff =
                new Date(
                    now - activeWindow
                ).toISOString();

            const response =
                await fetch(
                    `${SUPABASE_URL}/rest/v1/active_visitors?select=visitor_id&last_seen=gte.${encodeURIComponent(cutoff)}`,
                    {
                        method: 'GET',

                        headers: {
                            apikey:
                                SUPABASE_SERVICE_ROLE_KEY,

                            Authorization:
                                `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
                        }
                    }
                );

            const visitors =
                await response.json();

            return res.status(200).json({
                success: true,
                count:
                    Array.isArray(visitors)
                        ? visitors.length
                        : 0
            });
        }

        return res.status(405).json({
            success: false,
            error: 'Method not allowed'
        });

    } catch (error) {

        console.error(
            'VISITORS API ERROR:',
            error
        );

        return res.status(500).json({
            success: false,
            error:
                error?.message ||
                'حدث خطأ في عداد الزوار'
        });
    }
}
