const crypto = require('crypto');

const SUPABASE_URL = 'https://kxtiqtcxkcwdvljiadfn.supabase.co';
const PAYMOB_BASE_URL = 'https://accept.paymob.com';

function json(res, status, body) {
    return res.status(status).json(body);
}

function boolText(value) {
    return value === true ? 'true' : value === false ? 'false' : String(value == null ? '' : value);
}

function normalizePhone(value) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('0')) digits = '20' + digits.slice(1);
    else if (digits && !digits.startsWith('20')) digits = '20' + digits;
    return /^\d{10,15}$/.test(digits) ? '+' + digits : '';
}

function getHmacValue(transaction) {
    const source = transaction.source_data || {};
    const order = transaction.order || {};
    return [
        transaction.amount_cents,
        transaction.created_at,
        transaction.currency,
        boolText(transaction.error_occured),
        boolText(transaction.has_parent_transaction),
        transaction.id,
        transaction.integration_id,
        boolText(transaction.is_3d_secure),
        boolText(transaction.is_auth),
        boolText(transaction.is_capture),
        boolText(transaction.is_refunded),
        boolText(transaction.is_standalone_payment),
        boolText(transaction.is_voided),
        order.id,
        transaction.owner,
        boolText(transaction.pending),
        source.pan,
        source.sub_type,
        source.type,
        boolText(transaction.success)
    ].map(value => String(value == null ? '' : value)).join('');
}

function verifyHmac(transaction, suppliedHmac, secret) {
    if (!transaction || !suppliedHmac || !secret) return false;
    const expected = crypto.createHmac('sha512', secret).update(getHmacValue(transaction)).digest();
    const supplied = Buffer.from(String(suppliedHmac), 'hex');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function supabaseRequest(path, options) {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is missing');
    options = options || {};
    const response = await fetch(SUPABASE_URL + '/rest/v1/' + path, {
        ...options,
        headers: {
            apikey: key,
            Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json',
            ...(options.headers || {})
        },
        cache: 'no-store'
    });
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (error) { data = null; }
    return { response, data, raw };
}

function getSiteUrl() {
    const configured = String(process.env.SITE_URL || 'https://elmothdafurniture.com').trim();
    return configured.replace(/\/+$/, '');
}

async function createCheckout(req, res) {
    const secretKey = process.env.PAYMOB_SECRET_KEY;
    const publicKey = process.env.PAYMOB_PUBLIC_KEY;
    const integrationId = Number(process.env.PAYMOB_INTEGRATION_ID || 5947504);
    if (!secretKey || !publicKey || !process.env.PAYMOB_HMAC_SECRET || !Number.isInteger(integrationId) || integrationId <= 0) {
        return json(res, 503, {
            success: false,
            error: 'إعدادات Paymob غير مكتملة على الخادم. أضف مفاتيح Paymob في Vercel.'
        });
    }

    const orderId = String(req.body && req.body.order_id || '').trim();
    if (!orderId || orderId.length > 100) {
        return json(res, 400, { success: false, error: 'رقم الطلب غير صالح.' });
    }

    const found = await supabaseRequest(
        'orders?id=eq.' + encodeURIComponent(orderId) + '&select=*&limit=1'
    );
    if (!found.response.ok || !Array.isArray(found.data)) {
        console.error('PAYMOB ORDER LOOKUP FAILED:', found.response.status, found.data || found.raw);
        return json(res, 502, { success: false, error: 'تعذر قراءة الطلب من قاعدة البيانات.' });
    }
    const order = found.data[0];
    if (!order) return json(res, 404, { success: false, error: 'لم يتم العثور على الطلب.' });

    const method = String(order.payment_method || '').toLowerCase();
    if (!method.includes('visa') && !method.includes('mastercard') && !method.includes('card')) {
        return json(res, 409, { success: false, error: 'هذا الطلب غير محدد للدفع بالبطاقة.' });
    }
    if (String(order.status || '').toLowerCase() === 'cancelled') {
        return json(res, 409, { success: false, error: 'لا يمكن دفع طلب ملغي.' });
    }
    if (String(order.payment_status || '').toLowerCase() === 'paid') {
        return json(res, 409, { success: false, error: 'هذا الطلب مدفوع بالفعل.' });
    }

    const amount = Number(order.total);
    const amountCents = Math.round(amount * 100);
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
        return json(res, 400, { success: false, error: 'قيمة الطلب غير صالحة للدفع.' });
    }

    const customerName = String(order.customer_name || 'عميل المتحدة').trim();
    const nameParts = customerName.split(/\s+/).filter(Boolean);
    const phone = normalizePhone(order.phone || order.customer_phone);
    if (!phone) return json(res, 400, { success: false, error: 'رقم هاتف العميل غير صالح لبوابة الدفع.' });

    const firstName = (nameParts.shift() || 'Customer').slice(0, 50);
    const lastName = (nameParts.join(' ') || 'United').slice(0, 50);
    const address = String(order.address || 'عنوان العميل').slice(0, 100);
    const city = String(order.city || order.governorate || 'Egypt').slice(0, 50);
    const state = String(order.governorate || 'Egypt').slice(0, 50);

    const payload = {
        amount: amountCents,
        currency: 'EGP',
        payment_methods: [integrationId],
        items: [{
            name: 'طلب المتحدة ' + String(order.order_number || order.id).slice(0, 80),
            amount: amountCents,
            description: 'طلب أثاث من المتحدة للرتان والأثاث',
            quantity: 1
        }],
        billing_data: {
            apartment: 'NA',
            first_name: firstName,
            last_name: lastName,
            street: address,
            building: 'NA',
            phone_number: phone,
            city: city,
            country: 'EGY',
            email: 'orders@elmothdafurniture.com',
            floor: 'NA',
            state: state
        },
        special_reference: String(order.id),
        expiration: 3600,
        notification_url: getSiteUrl() + '/api/paymob?action=callback',
        redirection_url: getSiteUrl() + '/thank-you.html?payment=paymob&order=' + encodeURIComponent(String(order.order_number || order.id))
    };

    let paymobResponse;
    try {
        paymobResponse = await fetch(PAYMOB_BASE_URL + '/v1/intention/', {
            method: 'POST',
            headers: {
                Authorization: 'Token ' + secretKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(6500)
        });
    } catch (error) {
        console.error('PAYMOB INTENTION TIMEOUT/NETWORK ERROR:', error && error.name);
        return json(res, 504, {
            success: false,
            error: 'بوابة الدفع اتأخرت في الرد. الطلب محفوظ؛ لا تعِد إرسال الطلب حتى لا يتكرر.'
        });
    }
    const paymobRaw = await paymobResponse.text();
    let paymobData = null;
    try { paymobData = paymobRaw ? JSON.parse(paymobRaw) : null; } catch (error) { paymobData = null; }

    if (!paymobResponse.ok || !paymobData || !paymobData.client_secret) {
        console.error('PAYMOB INTENTION ERROR:', paymobResponse.status, paymobData || paymobRaw);
        return json(res, 502, {
            success: false,
            error: 'بوابة Paymob لم تتمكن من إنشاء عملية الدفع. راجع إعدادات Integration ID ومفاتيح Test.'
        });
    }

    const checkoutUrl = PAYMOB_BASE_URL + '/unifiedcheckout/?publicKey=' +
        encodeURIComponent(publicKey) + '&clientSecret=' + encodeURIComponent(paymobData.client_secret);
    return json(res, 200, {
        success: true,
        checkout_url: checkoutUrl,
        intention_id: paymobData.id || null
    });
}

async function handleCallback(req, res) {
    const transaction = req.body && req.body.obj;
    const suppliedHmac = String(req.query && req.query.hmac || req.body && req.body.hmac || '').trim();
    const hmacSecret = process.env.PAYMOB_HMAC_SECRET;
    const integrationId = Number(process.env.PAYMOB_INTEGRATION_ID || 5947504);

    if (!verifyHmac(transaction, suppliedHmac, hmacSecret)) {
        console.warn('PAYMOB CALLBACK REJECTED: invalid HMAC');
        return json(res, 401, { success: false, error: 'Invalid HMAC' });
    }

    if (
        Number(transaction.integration_id) !== integrationId ||
        String(transaction.currency || '').toUpperCase() !== 'EGP' ||
        transaction.success !== true ||
        transaction.pending !== false ||
        transaction.error_occured === true ||
        transaction.is_refunded === true
    ) {
        return json(res, 200, { success: true, ignored: true });
    }

    const orderReference = String(
        transaction.order && transaction.order.merchant_order_id ||
        transaction.merchant_order_id ||
        transaction.payment_key_claims && transaction.payment_key_claims.extra && transaction.payment_key_claims.extra.order_id ||
        ''
    ).trim();

    if (!orderReference) {
        console.error('PAYMOB CALLBACK MISSING MERCHANT ORDER REFERENCE:', transaction.id);
        return json(res, 400, { success: false, error: 'Missing order reference' });
    }

    const found = await supabaseRequest(
        'orders?id=eq.' + encodeURIComponent(orderReference) + '&select=id,total,payment_status,status&limit=1'
    );
    if (!found.response.ok || !Array.isArray(found.data) || !found.data[0]) {
        console.error('PAYMOB CALLBACK ORDER NOT FOUND:', orderReference);
        return json(res, 404, { success: false, error: 'Order not found' });
    }

    const order = found.data[0];
    const expectedCents = Math.round(Number(order.total) * 100);
    if (!Number.isSafeInteger(expectedCents) || expectedCents <= 0 || Number(transaction.amount_cents) !== expectedCents) {
        console.error('PAYMOB CALLBACK AMOUNT MISMATCH:', {
            orderId: order.id,
            expectedCents: expectedCents,
            receivedCents: transaction.amount_cents
        });
        return json(res, 409, { success: false, error: 'Amount mismatch' });
    }

    if (String(order.payment_status || '').toLowerCase() === 'paid') {
        return json(res, 200, { success: true, duplicate: true });
    }
    if (String(order.status || '').toLowerCase() === 'cancelled') {
        return json(res, 200, { success: true, ignored: true });
    }

    const updated = await supabaseRequest(
        'orders?id=eq.' + encodeURIComponent(order.id) + '&payment_status=eq.Pending&status=not.eq.Cancelled',
        {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ payment_status: 'Paid' })
        }
    );
    if (!updated.response.ok) {
        console.error('PAYMOB ORDER PAYMENT UPDATE FAILED:', updated.response.status, updated.data || updated.raw);
        return json(res, 500, { success: false, error: 'Could not update order payment' });
    }

    return json(res, 200, {
        success: true,
        updated: Array.isArray(updated.data) && updated.data.length > 0
    });
}

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');

    try {
        if (req.method === 'POST' && String(req.query && req.query.action || '') === 'callback') {
            return await handleCallback(req, res);
        }
        if (req.method === 'POST') return await createCheckout(req, res);
        res.setHeader('Allow', 'POST');
        return json(res, 405, { success: false, error: 'Method not allowed' });
    } catch (error) {
        console.error('PAYMOB API ERROR:', error);
        return json(res, 500, { success: false, error: 'حدث خطأ أثناء تجهيز الدفع الإلكتروني.' });
    }
};
