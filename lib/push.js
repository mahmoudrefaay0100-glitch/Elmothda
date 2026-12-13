const WEB_PUSH = require('web-push');

async function sendPushNotification(notification = {}) {
    const supabaseUrl = (
        process.env.SUPABASE_URL ||
        'https://kxtiqtcxkcwdvljiadfn.supabase.co'
    ).replace(/\\/+$/, '');
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;
    const subject = process.env.VAPID_SUBJECT || 'mailto:admin@elmothda.com';

    if (!serviceKey || !publicKey || !privateKey) {
        console.warn('PUSH NOT SENT: required environment variables are missing.');
        return { sent: 0, skipped: true };
    }

    WEB_PUSH.setVapidDetails(subject, publicKey, privateKey);

    const response = await fetch(
        `${supabaseUrl}/rest/v1/push_subscriptions?select=id,endpoint,subscription`,
        {
            headers: {
                apikey: serviceKey,
                Authorization: `Bearer ${serviceKey}`
            }
        }
    );

    if (!response.ok) {
        throw new Error('تعذر تحميل أجهزة الإشعارات من قاعدة البيانات.');
    }

    const subscriptions = await response.json();
    if (!Array.isArray(subscriptions) || !subscriptions.length) {
        return { sent: 0, skipped: false };
    }

    const payload = JSON.stringify({
        title: String(notification.title || 'المتحدة للرتان والأثاث').slice(0, 90),
        body: String(notification.body || 'لديك تحديث جديد من المتجر.').slice(0, 180),
        url: String(notification.url || '/').startsWith('/') ? String(notification.url || '/') : '/',
        tag: String(notification.tag || 'elmothda-update').slice(0, 80)
    });

    const results = await Promise.allSettled(
        subscriptions.map(async row => {
            try {
                await WEB_PUSH.sendNotification(row.subscription, payload, {
                    TTL: 60 * 60
                });
                return true;
            } catch (error) {
                if (error?.statusCode === 404 || error?.statusCode === 410) {
                    await fetch(
                        `${supabaseUrl}/rest/v1/push_subscriptions?id=eq.${encodeURIComponent(row.id)}`,
                        {
                            method: 'DELETE',
                            headers: {
                                apikey: serviceKey,
                                Authorization: `Bearer ${serviceKey}`
                            }
                        }
                    );
                }
                throw error;
            }
        })
    );

    return {
        sent: results.filter(item => item.status === 'fulfilled').length,
        failed: results.filter(item => item.status === 'rejected').length
    };
}

module.exports = { sendPushNotification };
