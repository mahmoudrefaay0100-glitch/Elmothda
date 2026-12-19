
const crypto = require('crypto');

module.exports = async function handler(req, res) {
    try {
        const SUPABASE_URL =
            'https://kxtiqtcxkcwdvljiadfn.supabase.co';

        const SUPABASE_SERVICE_ROLE_KEY =
            process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!SUPABASE_SERVICE_ROLE_KEY) {
            return res.status(500).json({
                success: false,
                error: 'SUPABASE_SERVICE_ROLE_KEY is missing'
            });
        }

        res.setHeader('Cache-Control', 'no-store, max-age=0');

        const supabaseHeaders = {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'Content-Type': 'application/json'
        };

        // =====================================================
        // Paymob checkout + callback (kept inside orders API to
        // stay within Vercel Hobby's 12-function deployment limit)
        // =====================================================
        async function paymobSupabaseRequest(path, options = {}) {
            const response = await fetch(SUPABASE_URL + '/rest/v1/' + path, {
                ...options,
                headers: {
                    ...supabaseHeaders,
                    ...(options.headers || {})
                },
                cache: 'no-store'
            });
            const raw = await response.text();
            let data = null;
            try { data = raw ? JSON.parse(raw) : null; } catch (_) {}
            return { response, data, raw };
        }

        function paymobBoolText(value) {
            return value === true ? 'true' : value === false ? 'false' : String(value == null ? '' : value);
        }

        function paymobNormalizePhone(value) {
            let digits = String(value || '').replace(/\D/g, '');
            if (digits.startsWith('00')) digits = digits.slice(2);
            if (digits.startsWith('0')) digits = '20' + digits.slice(1);
            else if (digits && !digits.startsWith('20')) digits = '20' + digits;
            return /^\d{10,15}$/.test(digits) ? '+' + digits : '';
        }

        function paymobHmacValue(transaction) {
            const source = transaction.source_data || {};
            const order = transaction.order || {};
            return [
                transaction.amount_cents, transaction.created_at, transaction.currency,
                paymobBoolText(transaction.error_occured), paymobBoolText(transaction.has_parent_transaction),
                transaction.id, transaction.integration_id, paymobBoolText(transaction.is_3d_secure),
                paymobBoolText(transaction.is_auth), paymobBoolText(transaction.is_capture),
                paymobBoolText(transaction.is_refunded), paymobBoolText(transaction.is_standalone_payment),
                paymobBoolText(transaction.is_voided), order.id, transaction.owner,
                paymobBoolText(transaction.pending), source.pan, source.sub_type, source.type,
                paymobBoolText(transaction.success)
            ].map(value => String(value == null ? '' : value)).join('');
        }

        function paymobVerifyHmac(transaction, suppliedHmac) {
            const secret = process.env.PAYMOB_HMAC_SECRET;
            if (!transaction || !suppliedHmac || !secret) return false;
            const expected = crypto.createHmac('sha512', secret).update(paymobHmacValue(transaction)).digest();
            let supplied;
            try { supplied = Buffer.from(String(suppliedHmac), 'hex'); } catch (_) { return false; }
            return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
        }

        async function handlePaymobCallback() {
            const transaction = req.body && req.body.obj;
            const suppliedHmac = String(req.query?.hmac || req.body?.hmac || '').trim();
            const integrationId = Number(process.env.PAYMOB_INTEGRATION_ID || 5947504);

            if (!paymobVerifyHmac(transaction, suppliedHmac)) {
                console.warn('PAYMOB CALLBACK REJECTED: invalid HMAC');
                return res.status(401).json({ success: false, error: 'Invalid HMAC' });
            }

            if (
                Number(transaction.integration_id) !== integrationId ||
                String(transaction.currency || '').toUpperCase() !== 'EGP' ||
                transaction.success !== true || transaction.pending !== false ||
                transaction.error_occured === true || transaction.is_refunded === true
            ) {
                return res.status(200).json({ success: true, ignored: true });
            }

            const orderReference = String(
                transaction.order?.merchant_order_id ||
                transaction.merchant_order_id ||
                transaction.extras?.merchant_order_id ||
                transaction.payment_key_claims?.extra?.merchant_order_id ||
                transaction.payment_key_claims?.extra?.order_id || ''
            ).trim();

            if (!orderReference) {
                console.error('PAYMOB CALLBACK MISSING MERCHANT ORDER REFERENCE:', transaction.id);
                return res.status(400).json({ success: false, error: 'Missing order reference' });
            }

            const found = await paymobSupabaseRequest(
                'orders?id=eq.' + encodeURIComponent(orderReference) +
                '&select=id,total,payment_status,status&limit=1'
            );
            if (!found.response.ok || !Array.isArray(found.data) || !found.data[0]) {
                console.error('PAYMOB CALLBACK ORDER NOT FOUND:', orderReference);
                return res.status(404).json({ success: false, error: 'Order not found' });
            }

            const order = found.data[0];
            const expectedCents = Math.round(Number(order.total) * 100);
            if (!Number.isSafeInteger(expectedCents) || expectedCents <= 0 ||
                Number(transaction.amount_cents) !== expectedCents) {
                console.error('PAYMOB CALLBACK AMOUNT MISMATCH:', {
                    orderId: order.id, expectedCents, receivedCents: transaction.amount_cents
                });
                return res.status(409).json({ success: false, error: 'Amount mismatch' });
            }

            if (String(order.payment_status || '').toLowerCase() === 'paid') {
                return res.status(200).json({ success: true, duplicate: true });
            }
            if (String(order.status || '').toLowerCase() === 'cancelled') {
                return res.status(200).json({ success: true, ignored: true });
            }

            const updated = await paymobSupabaseRequest(
                'orders?id=eq.' + encodeURIComponent(order.id) +
                '&payment_status=eq.Pending&status=not.eq.Cancelled',
                {
                    method: 'PATCH',
                    headers: { Prefer: 'return=representation' },
                    body: JSON.stringify({ payment_status: 'Paid' })
                }
            );
            if (!updated.response.ok) {
                console.error('PAYMOB ORDER PAYMENT UPDATE FAILED:', updated.response.status, updated.data || updated.raw);
                return res.status(500).json({ success: false, error: 'Could not update order payment' });
            }
            return res.status(200).json({
                success: true,
                updated: Array.isArray(updated.data) && updated.data.length > 0
            });
        }

        async function handlePaymobCheckout() {
            const secretKey = process.env.PAYMOB_SECRET_KEY;
            const publicKey = process.env.PAYMOB_PUBLIC_KEY;
            const integrationId = Number(process.env.PAYMOB_INTEGRATION_ID || 5947504);
            if (!secretKey || !publicKey || !process.env.PAYMOB_HMAC_SECRET ||
                !Number.isInteger(integrationId) || integrationId <= 0) {
                return res.status(503).json({
                    success: false,
                    error: 'إعدادات Paymob غير مكتملة على الخادم. أضف مفاتيح Paymob في Vercel.'
                });
            }

            const orderId = String(req.body?.order_id || '').trim();
            if (!orderId || orderId.length > 100) {
                return res.status(400).json({ success: false, error: 'رقم الطلب غير صالح.' });
            }

            const found = await paymobSupabaseRequest(
                'orders?id=eq.' + encodeURIComponent(orderId) + '&select=*&limit=1'
            );
            if (!found.response.ok || !Array.isArray(found.data)) {
                console.error('PAYMOB ORDER LOOKUP FAILED:', found.response.status, found.data || found.raw);
                return res.status(502).json({ success: false, error: 'تعذر قراءة الطلب من قاعدة البيانات.' });
            }
            const order = found.data[0];
            if (!order) return res.status(404).json({ success: false, error: 'لم يتم العثور على الطلب.' });

            const method = String(order.payment_method || '').toLowerCase();
            if (!method.includes('visa') && !method.includes('mastercard') && !method.includes('card')) {
                return res.status(409).json({ success: false, error: 'هذا الطلب غير محدد للدفع بالبطاقة.' });
            }
            if (String(order.status || '').toLowerCase() === 'cancelled') {
                return res.status(409).json({ success: false, error: 'لا يمكن دفع طلب ملغي.' });
            }
            if (String(order.payment_status || '').toLowerCase() === 'paid') {
                return res.status(409).json({ success: false, error: 'هذا الطلب مدفوع بالفعل.' });
            }

            const amount = Number(order.total);
            const amountCents = Math.round(amount * 100);
            if (!Number.isFinite(amount) || amount <= 0 ||
                !Number.isSafeInteger(amountCents) || amountCents <= 0) {
                return res.status(400).json({ success: false, error: 'قيمة الطلب غير صالحة للدفع.' });
            }

            const customerName = String(order.customer_name || 'عميل المتحدة').trim();
            const nameParts = customerName.split(/\s+/).filter(Boolean);
            const phone = paymobNormalizePhone(order.phone || order.customer_phone);
            if (!phone) return res.status(400).json({ success: false, error: 'رقم هاتف العميل غير صالح لبوابة الدفع.' });

            const firstName = (nameParts.shift() || 'Customer').slice(0, 50);
            const lastName = (nameParts.join(' ') || 'United').slice(0, 50);
            const address = String(order.address || 'عنوان العميل').slice(0, 100);
            const city = String(order.city || order.governorate || 'Egypt').slice(0, 50);
            const state = String(order.governorate || 'Egypt').slice(0, 50);
            const siteUrl = String(process.env.SITE_URL || 'https://elmothdafurniture.com').trim().replace(/\/+$/, '');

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
                    apartment: 'NA', first_name: firstName, last_name: lastName,
                    street: address, building: 'NA', phone_number: phone,
                    city, country: 'EGY', email: 'orders@elmothdafurniture.com',
                    floor: 'NA', state
                },
                special_reference: String(order.id),
                extras: { merchant_order_id: String(order.id) },
                expiration: 3600,
                notification_url: siteUrl + '/api/orders?action=callback',
                redirection_url: siteUrl + '/thank-you.html?payment=paymob&order=' +
                    encodeURIComponent(String(order.order_number || order.id))
            };

            let paymobResponse;
            try {
                paymobResponse = await fetch('https://accept.paymob.com/v1/intention/', {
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
                return res.status(504).json({
                    success: false,
                    error: 'بوابة الدفع اتأخرت في الرد. الطلب محفوظ؛ لا تعِد إرسال الطلب حتى لا يتكرر.'
                });
            }

            const paymobRaw = await paymobResponse.text();
            let paymobData = null;
            try { paymobData = paymobRaw ? JSON.parse(paymobRaw) : null; } catch (_) {}
            if (!paymobResponse.ok || !paymobData || !paymobData.client_secret) {
                console.error('PAYMOB INTENTION ERROR:', paymobResponse.status, paymobData || paymobRaw);
                return res.status(502).json({
                    success: false,
                    error: 'بوابة Paymob لم تتمكن من إنشاء عملية الدفع. راجع إعدادات Integration ID ومفاتيح Test.'
                });
            }

            console.info('PAYMOB INTENTION CREATED:', {
                intentionId: paymobData.id || null,
                integrationId,
                amountCents,
                paymentMethods: Array.isArray(paymobData.payment_methods)
                    ? paymobData.payment_methods.map(method => ({
                        integrationId: method.integration_id,
                        methodType: method.method_type,
                        currency: method.currency,
                        live: method.live
                    }))
                    : []
            });

            const checkoutUrl = 'https://eg.checkout.paymob.com/?publicKey=' +
                encodeURIComponent(publicKey) + '&clientSecret=' + encodeURIComponent(paymobData.client_secret);
            console.info('PAYMOB CHECKOUT REDIRECT:', {
                checkoutHost: 'eg.checkout.paymob.com',
                publicKeyPrefix: String(publicKey).slice(0, 8),
                secretKeyMode: /^sk_live/i.test(secretKey) ? 'live' : (/^sk_test/i.test(secretKey) ? 'test' : 'unknown'),
                intentionMode: Array.isArray(paymobData.payment_methods)
                    ? (paymobData.payment_methods.some(method => method.live === true) ? 'live' : 'test')
                    : 'unknown',
                hasClientSecret: Boolean(paymobData.client_secret)
            });
            return res.status(200).json({
                success: true,
                checkout_url: checkoutUrl,
                intention_id: paymobData.id || null
            });
        }

        const paymobAction = String(req.query?.action || '');
        if (req.method === 'POST' && paymobAction === 'callback') {
            return await handlePaymobCallback();
        }
        if (req.method === 'POST' && paymobAction === 'paymob') {
            return await handlePaymobCheckout();
        }

        const authHeader =
            req.headers.authorization ||
            req.headers.Authorization ||
            '';

        const token =
            req.headers['x-admin-token'] ||
            String(authHeader).replace(/^Bearer\s+/i, '').trim();

        function parseJson(text, fallback = null) {
            try {
                return text ? JSON.parse(text) : fallback;
            } catch {
                return fallback;
            }
        }

        function toNonNegativeNumber(value, fallback = 0) {
            if (value === null || value === undefined || value === '') {
                return fallback;
            }

            const number = Number(value);

            return Number.isFinite(number) && number >= 0
                ? number
                : fallback;
        }

        function firstNonEmpty(...values) {
            for (const value of values) {
                if (
                    value !== undefined &&
                    value !== null &&
                    String(value).trim() !== ''
                ) {
                    return value;
                }
            }

            return '';
        }

        function getCustomerObjects(order = {}) {
            const objects = [
                order.customer,
                order.customerInfo,
                order.customer_info,
                order.customerData,
                order.customer_data,
                order.customerDetails,
                order.customer_details,
                order.customerDetailsData
            ];

            return objects.filter(
                value =>
                    value &&
                    typeof value === 'object' &&
                    !Array.isArray(value)
            );
        }

        function getCustomerField(order, ...keys) {
            const objects = getCustomerObjects(order);
            const values = [];

            for (const key of keys) {
                values.push(order?.[key]);
            }

            for (const customer of objects) {
                for (const key of keys) {
                    values.push(customer?.[key]);
                }
            }

            return firstNonEmpty(...values);
        }

        function normalizeWhatsAppNumber(value) {
            let number = String(value || '').replace(/\D/g, '');

            if (!number) return '';

            if (number.startsWith('00')) {
                number = number.substring(2);
            }

            if (number.startsWith('0')) {
                number = '20' + number.substring(1);
            } else if (!number.startsWith('20')) {
                number = '20' + number;
            }

            if (!/^\d{10,15}$/.test(number)) {
                return '';
            }

            return number;
        }

        function normalizeOrder(order = {}) {
            const customers = getCustomerObjects(order);

            const customer = customers.length
                ? customers.reduce(
                    (combined, item) => ({ ...combined, ...item }),
                    {}
                )
                : {};

            const customerName = String(firstNonEmpty(
                order.customer_name,
                order.customerName,
                order.customer_full_name,
                order.customerFullName,
                order.full_name,
                order.fullName,
                order.name,
                customer.name,
                customer.customer_name,
                customer.customerName,
                customer.full_name,
                customer.fullName
            )).trim();

            const phone = String(firstNonEmpty(
                order.phone,
                order.customer_phone,
                order.customerPhone,
                order.phone_number,
                order.phoneNumber,
                order.customer_phone_number,
                order.customerPhoneNumber,
                order.mobile,
                order.mobile_number,
                order.mobileNumber,
                order.customer_mobile,
                order.customerMobile,
                order.telephone,
                order.tel,
                customer.phone,
                customer.customer_phone,
                customer.customerPhone,
                customer.phone_number,
                customer.phoneNumber,
                customer.mobile,
                customer.mobile_number,
                customer.mobileNumber,
                customer.telephone,
                customer.tel
            )).trim();

            const whatsapp = String(firstNonEmpty(
                order.whatsapp,
                order.whats_app,
                order.whatsapp_number,
                order.whatsappNumber,
                order.whatsapp_phone,
                order.whatsappPhone,
                order.customer_whatsapp,
                order.customerWhatsapp,
                order.customer_whatsapp_number,
                order.customerWhatsappNumber,
                customer.whatsapp,
                customer.whats_app,
                customer.whatsapp_number,
                customer.whatsappNumber,
                customer.whatsapp_phone,
                customer.whatsappPhone,
                customer.customer_whatsapp,
                phone
            )).trim();

            const governorate = String(firstNonEmpty(
                order.governorate,
                order.customer_governorate,
                order.customerGovernorate,
                order.gov,
                customer.governorate,
                customer.customer_governorate,
                customer.customerGovernorate,
                customer.gov
            )).trim();

            const city = String(firstNonEmpty(
                order.city,
                order.customer_city,
                order.customerCity,
                customer.city,
                customer.customer_city,
                customer.customerCity
            )).trim();

            const address = String(firstNonEmpty(
                order.address,
                order.customer_address,
                order.customerAddress,
                customer.address,
                customer.customer_address,
                customer.customerAddress
            )).trim();

            return {
                ...order,
                customer_name: customerName,
                customerName,
                name: customerName,
                phone,
                customer_phone: phone,
                customerPhone: phone,
                phone_number: phone,
                phoneNumber: phone,
                customer_phone_number: phone,
                customerPhoneNumber: phone,
                whatsapp,
                whatsapp_number: whatsapp,
                whatsappNumber: whatsapp,
                customer_whatsapp: whatsapp,
                customerWhatsapp: whatsapp,
                customer: {
                    ...customer,
                    name: customerName,
                    customer_name: customerName,
                    phone,
                    customer_phone: phone,
                    phone_number: phone,
                    phoneNumber: phone,
                    whatsapp,
                    whatsapp_number: whatsapp,
                    whatsappNumber: whatsapp,
                    governorate,
                    city,
                    address
                },
                governorate,
                city,
                address
            };
        }

        async function getSupabaseJson(url, options = {}) {
            const response = await fetch(url, {
                ...options,
                headers: {
                    ...supabaseHeaders,
                    ...(options.headers || {})
                },
                cache: 'no-store'
            });

            const text = await response.text();

            return {
                response,
                data: parseJson(text, null),
                text
            };
        }

        // =====================================================
        // إيصالات التحويل: المسار والرابط المؤقت
        // =====================================================

        function normalizePaymentProofPath(value) {
            const raw = String(value || '').trim();

            if (!raw) return '';

            if (
                raw.startsWith('orders/') &&
                !raw.includes('..') &&
                !raw.includes('\\')
            ) {
                return raw;
            }

            try {
                const url = new URL(raw);

                if (url.origin !== SUPABASE_URL) return '';

                const publicPrefix =
                    '/storage/v1/object/public/payment-proofs/';

                const signedPrefix =
                    '/storage/v1/object/sign/payment-proofs/';

                let path = '';

                if (url.pathname.startsWith(publicPrefix)) {
                    path = decodeURIComponent(
                        url.pathname.substring(publicPrefix.length)
                    );
                } else if (url.pathname.startsWith(signedPrefix)) {
                    path = decodeURIComponent(
                        url.pathname.substring(signedPrefix.length)
                    );
                } else {
                    return '';
                }

                if (
                    !path.startsWith('orders/') ||
                    path.includes('..') ||
                    path.includes('\\')
                ) {
                    return '';
                }

                return path;
            } catch {
                return '';
            }
        }

        async function createPaymentProofSignedUrl(value) {
            const path = normalizePaymentProofPath(value);

            if (!path) return '';

            const encodedPath = path
                .split('/')
                .map(encodeURIComponent)
                .join('/');

            const { response, data } = await getSupabaseJson(
                `${SUPABASE_URL}/storage/v1/object/sign/payment-proofs/${encodedPath}`,
                {
                    method: 'POST',
                    body: JSON.stringify({
                        expiresIn: 600
                    })
                }
            );

            if (!response.ok || !data?.signedURL) {
                console.error('PAYMENT PROOF SIGNED URL ERROR:', {
                    status: response.status,
                    data
                });

                return '';
            }

            return data.signedURL.startsWith('http')
                ? data.signedURL
                : `${SUPABASE_URL}/storage/v1${data.signedURL.startsWith('/') ? '' : '/'}${data.signedURL}`;
        }


function getPaymentProofSecret() {
    return process.env.PAYMENT_PROOF_SECRET || '';
}

function createPaymentProofToken(sessionId, expiresAt) {
    const secret = getPaymentProofSecret();

    if (!secret || secret.length < 32) {
        throw new Error('PAYMENT_PROOF_SECRET is missing or too short');
    }

    const payload = `${sessionId}.${expiresAt}`;

    const signature = crypto
        .createHmac('sha256', secret)
        .update(payload)
        .digest('hex');

    return `${payload}.${signature}`;
}

function verifyPaymentProofToken(token) {
    try {
        const secret = getPaymentProofSecret();

        if (!secret || secret.length < 32) return null;

        const parts = String(token || '').split('.');

        if (parts.length !== 3) return null;

        const [sessionId, expiresAtText, suppliedSignature] = parts;

        if (
            !/^[0-9a-f-]{36}$/i.test(sessionId) ||
            !/^\d+$/.test(expiresAtText) ||
            !/^[0-9a-f]{64}$/i.test(suppliedSignature)
        ) return null;

        const expiresAt = Number(expiresAtText);

        if (!Number.isSafeInteger(expiresAt)) return null;
        if (Date.now() > expiresAt) return null;

        const expectedSignature = crypto
            .createHmac('sha256', secret)
            .update(`${sessionId}.${expiresAtText}`)
            .digest();

        const suppliedBuffer = Buffer.from(
            suppliedSignature,
            'hex'
        );

        if (
            suppliedBuffer.length !== expectedSignature.length ||
            !crypto.timingSafeEqual(
                suppliedBuffer,
                expectedSignature
            )
        ) return null;

        return { sessionId, expiresAt };
    } catch {
        return null;
    }
}

async function getPaymentProofSession(token) {
    const verified = verifyPaymentProofToken(token);

    if (!verified) return null;

    const tokenHash = crypto
        .createHash('sha256')
        .update(String(token))
        .digest('hex');

    const result = await getSupabaseJson(
        `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
        `?id=eq.${encodeURIComponent(verified.sessionId)}` +
        `&token_hash=eq.${tokenHash}` +
        '&used_at=is.null&select=*&limit=1'
    );

    if (
        !result.response.ok ||
        !Array.isArray(result.data) ||
        result.data.length !== 1
    ) return null;

    const session = result.data[0];

    if (new Date(session.expires_at).getTime() <= Date.now()) {
        return null;
    }

    return session;
}

        
        function sha256(value) {
            return crypto
                .createHash('sha256')
                .update(String(value || '').trim().toLowerCase())
                .digest('hex');
        }

        function normalizeMetaPhone(value) {
            let phone = String(value || '').replace(/\D/g, '');

            if (phone.startsWith('00')) {
                phone = phone.slice(2);
            }

            if (phone.startsWith('0')) {
                phone = '20' + phone.slice(1);
            } else if (phone && !phone.startsWith('20')) {
                phone = '20' + phone;
            }

            return /^\d{10,15}$/.test(phone) ? phone : '';
        }

        async function sendMetaPurchase(order) {
            const pixelId = process.env.META_PIXEL_ID;
            const accessToken = process.env.META_CAPI_ACCESS_TOKEN;

            if (!pixelId || !accessToken) {
                console.error('META CAPI CONFIGURATION MISSING');
                return false;
            }

            if (!order?.id) {
                console.error('META PURCHASE: order ID is missing');
                return false;
            }

            const eventId = `purchase_${order.id}`;

            const claimUrl =
                `${SUPABASE_URL}/rest/v1/orders` +
                `?id=eq.${encodeURIComponent(order.id)}` +
                '&meta_purchase_status=is.null&select=id';

            let claim = await getSupabaseJson(claimUrl, {
                method: 'PATCH',
                headers: {
                    Prefer: 'return=representation'
                },
                body: JSON.stringify({
                    meta_purchase_status: 'processing',
                    meta_purchase_event_id: eventId
                })
            });

            let claimed =
                claim.response.ok &&
                Array.isArray(claim.data) &&
                claim.data.length > 0;

            if (!claimed) {
                const retryUrl =
                    `${SUPABASE_URL}/rest/v1/orders` +
                    `?id=eq.${encodeURIComponent(order.id)}` +
                    '&meta_purchase_status=eq.failed&select=id';

                claim = await getSupabaseJson(retryUrl, {
                    method: 'PATCH',
                    headers: {
                        Prefer: 'return=representation'
                    },
                    body: JSON.stringify({
                        meta_purchase_status: 'processing',
                        meta_purchase_event_id: eventId
                    })
                });

                claimed =
                    claim.response.ok &&
                    Array.isArray(claim.data) &&
                    claim.data.length > 0;
            }

            if (!claimed) {
                console.log('META PURCHASE SKIPPED: already claimed', {
                    orderId: order.id
                });
                return false;
            }

            try {
                const phone = normalizeMetaPhone(
                    order.phone ||
                    order.customer_phone ||
                    order.customerPhone ||
                    order.whatsapp
                );

                const customerName = String(
                    order.customer_name ||
                    order.customerName ||
                    order.name ||
                    ''
                ).trim();

                const nameParts = customerName
                    .split(/\s+/)
                    .filter(Boolean);

                const userData = {};

                if (phone) userData.ph = [sha256(phone)];
                if (nameParts[0]) userData.fn = [sha256(nameParts[0])];

                if (nameParts.length > 1) {
                    userData.ln = [sha256(nameParts.slice(1).join(' '))];
                }

                if (order.meta_client_ip) {
                    userData.client_ip_address = order.meta_client_ip;
                }

                if (order.meta_client_user_agent) {
                    userData.client_user_agent = order.meta_client_user_agent;
                }

                if (order.meta_fbp) userData.fbp = order.meta_fbp;
                if (order.meta_fbc) userData.fbc = order.meta_fbc;

                const items = Array.isArray(order.items)
                    ? order.items
                    : Array.isArray(order.products)
                        ? order.products
                        : [];

                const contents = items.map(item => {
                    const itemId = String(
                        item.productId ??
                        item.product_id ??
                        item.id ??
                        ''
                    );

                    const quantity = Number(
                        item.qty ?? item.quantity ?? 1
                    );

                    const itemPrice = Number(
                        item.unitPrice ??
                        item.unit_price ??
                        item.price ??
                        0
                    );

                    return {
                        id: itemId,
                        quantity: Number.isFinite(quantity) && quantity > 0
                            ? quantity
                            : 1,
                        item_price: Number.isFinite(itemPrice) && itemPrice >= 0
                            ? itemPrice
                            : 0
                    };
                });

                const value = Number(order.total);

                if (!Number.isFinite(value) || value < 0) {
                    throw new Error('Invalid order total for Meta Purchase');
                }

                const eventPayload = {
                    data: [{
                        event_name: 'Purchase',
                        event_time: Math.floor(Date.now() / 1000),
                        event_id: eventId,
                        action_source: 'website',
                        event_source_url:
                            order.meta_event_source_url ||
                            process.env.SITE_URL ||
                            'https://www.elmothdafurniture.com/',
                        user_data: userData,
                        custom_data: {
                            currency: 'EGP',
                            value,
                            content_type: 'product',
                            contents,
                            num_items: contents.reduce(
                                (sum, item) => sum + item.quantity,
                                0
                            )
                        }
                    }],
                    test_event_code: 'TEST77201'
                };

                const graphVersion =
                    process.env.META_GRAPH_API_VERSION || 'v23.0';

                const metaResponse = await fetch(
                    `https://graph.facebook.com/${graphVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(eventPayload)
                    }
                );

                const metaResult = await metaResponse.json().catch(() => ({}));

                if (!metaResponse.ok || metaResult.error) {
                    console.error('META PURCHASE ERROR:', {
                        status: metaResponse.status,
                        message: metaResult?.error?.message || null,
                        code: metaResult?.error?.code || null,
                        orderId: order.id
                    });

                    throw new Error('Meta rejected Purchase event');
                }

                await getSupabaseJson(
                    `${SUPABASE_URL}/rest/v1/orders` +
                    `?id=eq.${encodeURIComponent(order.id)}`,
                    {
                        method: 'PATCH',
                        body: JSON.stringify({
                            meta_purchase_status: 'sent',
                            meta_purchase_sent_at: new Date().toISOString(),
                            meta_purchase_event_id: eventId
                        })
                    }
                );

                console.log('META PURCHASE SENT:', {
                    orderId: order.id,
                    eventId
                });

                return true;
            } catch (error) {
                console.error('META PURCHASE FAILED:', {
                    orderId: order.id,
                    message: error?.message || String(error)
                });

                await getSupabaseJson(
                    `${SUPABASE_URL}/rest/v1/orders` +
                    `?id=eq.${encodeURIComponent(order.id)}` +
                    '&meta_purchase_status=eq.processing',
                    {
                        method: 'PATCH',
                        body: JSON.stringify({
                            meta_purchase_status: 'failed'
                        })
                    }
                );

                return false;
            }
        }

        async function getWhatsAppNotificationSettings() {
            const { response, data } = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/site_settings` +
                '?select=whatsapp_notify_new_order,' +
                'whatsapp_notify_order_status,' +
                'whatsapp_notify_payment_status,' +
                'whatsapp_notify_customer&limit=1'
            );

            if (!response.ok) {
                console.error(
                    'WHATSAPP SETTINGS ERROR:',
                    response.status,
                    data
                );
                return null;
            }

            return Array.isArray(data) && data.length
                ? data[0]
                : null;
        }

        function formatMoney(value) {
            return Number(value || 0).toLocaleString('ar-EG') + ' جنيه';
        }

        function sanitizeTemplateParameter(value) {
            return String(value ?? '')
                .replace(/[\r\n\t]+/g, ' ')
                .replace(/ {5,}/g, '    ')
                .trim()
                .slice(0, 1000);
        }

        async function sendWhatsAppText(message) {
            const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
            const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

            const configuredRecipient =
                process.env.WHATSAPP_CUSTOMER_SERVICE_PHONE ||
                '201042056131';

            const to = normalizeWhatsAppNumber(configuredRecipient);

            if (!accessToken || !phoneNumberId || !to) {
                console.error('WhatsApp admin configuration incomplete:', {
                    hasAccessToken: Boolean(accessToken),
                    hasPhoneNumberId: Boolean(phoneNumberId),
                    hasValidRecipient: Boolean(to)
                });
                return false;
            }

            try {
                const response = await fetch(
                    `https://graph.facebook.com/v23.0/${phoneNumberId}/messages`,
                    {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${accessToken}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            messaging_product: 'whatsapp',
                            recipient_type: 'individual',
                            to,
                            type: 'text',
                            text: {
                                preview_url: false,
                                body: String(message || '').slice(0, 4000)
                            }
                        })
                    }
                );

                const result = await response.json().catch(() => ({}));

                if (!response.ok) {
                    const metaError = result?.error || {};
                    console.error('WHATSAPP ADMIN SEND ERROR:', {
                        status: response.status,
                        code: metaError.code ?? null,
                        errorSubcode: metaError.error_subcode ?? null,
                        message: metaError.message ?? null,
                        details: metaError.error_data?.details ?? null
                    });
                    return false;
                }

                console.log('WHATSAPP ADMIN MESSAGE ACCEPTED:', {
                    recipient: to,
                    messageId: result?.messages?.[0]?.id || null
                });

                return true;
            } catch (error) {
                console.error(
                    'WHATSAPP ADMIN REQUEST FAILED:',
                    error?.message || error
                );
                return false;
            }
        }

        async function sendCustomerWhatsAppNotification(event, rawOrder) {
            try {
                const settings = await getWhatsAppNotificationSettings();

                if (!settings || settings.whatsapp_notify_customer !== true) {
                    console.log('Customer WhatsApp notifications are disabled.');
                    return false;
                }

                if (
                    event === 'order_status' &&
                    settings.whatsapp_notify_order_status !== true
                ) return false;

                if (
                    event === 'payment_status' &&
                    settings.whatsapp_notify_payment_status !== true
                ) return false;

                if (
                    event === 'new_order' &&
                    settings.whatsapp_notify_new_order !== true
                ) return false;

                const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
                const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

                const templateNames = {
                    new_order: process.env.WHATSAPP_ORDER_TEMPLATE_NAME,
                    order_status: process.env.WHATSAPP_STATUS_TEMPLATE_NAME,
                    payment_status: process.env.WHATSAPP_PAYMENT_TEMPLATE_NAME
                };

                const templateName = templateNames[event];
                const language =
                    process.env.WHATSAPP_ORDER_TEMPLATE_LANGUAGE || 'ar';

                if (!accessToken || !phoneNumberId || !templateName) {
                    console.error('CUSTOMER WHATSAPP CONFIGURATION INCOMPLETE:', {
                        event,
                        hasAccessToken: Boolean(accessToken),
                        hasPhoneNumberId: Boolean(phoneNumberId),
                        hasTemplateName: Boolean(templateName)
                    });
                    return false;
                }

                const order = normalizeOrder(rawOrder);
                const customerPhone = normalizeWhatsAppNumber(
                    order.whatsapp || order.phone
                );

                if (!customerPhone) {
                    console.error('CUSTOMER WHATSAPP NUMBER INVALID:', {
                        orderNumber: order.order_number || order.id
                    });
                    return false;
                }

                const customerName =
                    order.customer_name || 'عميلنا العزيز';

                const orderNumber =
                    order.order_number || order.id || 'غير متاح';

                const statusLabels = {
                    New: 'تم استلام طلبك وهو قيد المراجعة',
                    Confirmed: 'تم تأكيد طلبك',
                    Shipped: 'تم شحن طلبك',
                    Delivered: 'تم تسليم طلبك',
                    Cancelled: 'تم إلغاء طلبك'
                };

                const paymentLabels = {
                    Pending: 'في انتظار الدفع',
                    Partial: 'تم دفع جزء من المبلغ',
                    Paid: 'تم سداد المبلغ بالكامل',
                    Failed: 'تعذر إتمام الدفع',
                    Refunded: 'تم رد المبلغ'
                };

                const items = Array.isArray(order.items)
                    ? order.items
                    : Array.isArray(order.products)
                        ? order.products
                        : [];

                const itemsText = items.length
                    ? items.map((item, index) => {
                        const name =
                            item.productTitle ||
                            item.title ||
                            item.name ||
                            item.productName ||
                            'منتج';

                        const qty = item.qty || item.quantity || 1;
                        const unitPrice = Number(
                            item.unitPrice ??
                            item.unit_price ??
                            item.price ??
                            0
                        );

                        const lineTotal = Number(
                            item.lineTotal ??
                            item.line_total ??
                            item.itemSubtotal ??
                            item.item_subtotal ??
                            unitPrice * qty
                        );

                        const upholstery =
                            item.upholsteryName ||
                            item.upholstery_name ||
                            item.upholstery ||
                            '';

                        const cushionColor =
                            item.cushionColor ||
                            item.cushion_color ||
                            '';

                        const wickerColor =
                            item.wickerColor ||
                            item.wicker_color ||
                            '';

                        return [
                            `${index + 1}- ${name}`,
                            `الكمية: ${qty}`,
                            `سعر الوحدة: ${formatMoney(unitPrice)}`,
                            `إجمالي المنتج: ${formatMoney(lineTotal)}`,
                            upholstery ? `التنجيد: ${upholstery}` : '',
                            cushionColor ? `لون المخدة: ${cushionColor}` : '',
                            wickerColor ? `لون الرتان: ${wickerColor}` : ''
                        ].filter(Boolean).join(' - ');
                    }).join(' | ')
                    : 'تفاصيل المنتجات متاحة لدى خدمة العملاء';

                const total = Number(order.total || 0);
                const subtotal = Number(order.subtotal || 0);
                const sunbadgeFee = Number(order.sunbadge_fee || 0);
                const shippingCost = Number(order.shipping_cost || 0);
                const discount = Number(order.discount || 0);

                const deposit = Number(
                    order.deposit_amount ?? order.deposit ?? 0
                );

                const remaining = Number(
                    order.remaining_amount ?? Math.max(0, total - deposit)
                );

                const paymentStatus =
                    order.payment_status ||
                    order.paymentStatus ||
                    'Pending';

                const orderStatus = order.status || 'New';

                const servicePhone =
                    process.env.WHATSAPP_CUSTOMER_SERVICE_PHONE ||
                    '201042056131';

                const shippingMethod =
                    order.shipping_method ||
                    order.shippingMethod ||
                    order.delivery_method ||
                    'غير محددة';

                const paymentMethod =
                    order.payment_method ||
                    order.paymentMethod ||
                    'غير محددة';

                let parameters;

                if (event === 'new_order') {
                    parameters = [
                        customerName,
                        String(orderNumber),
                        itemsText,
                        formatMoney(subtotal),
                        formatMoney(shippingCost),
                        formatMoney(total),
                        `${statusLabels[orderStatus] || orderStatus} - ${paymentLabels[paymentStatus] || paymentStatus}. العربون: ${formatMoney(deposit)}، المتبقي: ${formatMoney(remaining)}. رسوم صن بيدج: ${formatMoney(sunbadgeFee)}. الخصم: ${formatMoney(discount)}. الشحن: ${shippingMethod}. الدفع: ${paymentMethod}. خدمة العملاء: ${servicePhone}`
                    ];
                } else if (event === 'order_status') {
                    parameters = [
                        customerName,
                        String(orderNumber),
                        statusLabels[orderStatus] || String(orderStatus),
                        String(servicePhone)
                    ];
                } else if (event === 'payment_status') {
                    parameters = [
                        customerName,
                        String(orderNumber),
                        paymentLabels[paymentStatus] || String(paymentStatus),
                        formatMoney(total),
                        formatMoney(deposit),
                        formatMoney(remaining),
                        String(servicePhone)
                    ];
                } else {
                    return false;
                }

                const templateParameters = parameters.map(value => ({
                    type: 'text',
                    text: sanitizeTemplateParameter(value)
                }));

                const response = await fetch(
                    `https://graph.facebook.com/v23.0/${phoneNumberId}/messages`,
                    {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${accessToken}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            messaging_product: 'whatsapp',
                            recipient_type: 'individual',
                            to: customerPhone,
                            type: 'template',
                            template: {
                                name: templateName,
                                language: { code: language },
                                components: [{
                                    type: 'body',
                                    parameters: templateParameters
                                }]
                            }
                        })
                    }
                );

                const result = await response.json().catch(() => ({}));

                if (!response.ok) {
                    const metaError = result?.error || {};
                    console.error('CUSTOMER WHATSAPP ERROR:', {
                        event,
                        status: response.status,
                        code: metaError.code ?? null,
                        errorSubcode: metaError.error_subcode ?? null,
                        message: metaError.message ?? null,
                        details: metaError.error_data?.details ?? null,
                        orderNumber,
                        templateName,
                        parameterCount: parameters.length
                    });
                    return false;
                }

                console.log('CUSTOMER WHATSAPP ACCEPTED:', {
                    event,
                    orderNumber,
                    messageId: result?.messages?.[0]?.id || null
                });

                return true;
            } catch (error) {
                console.error(
                    'CUSTOMER WHATSAPP FAILED:',
                    error?.message || error
                );
                return false;
            }
        }

        async function notifyWhatsAppOrder(event, rawOrder) {
            try {
                const settings = await getWhatsAppNotificationSettings();

                if (!settings) return false;

                if (
                    event === 'new_order' &&
                    settings.whatsapp_notify_new_order !== true
                ) return false;

                if (
                    event === 'order_status' &&
                    settings.whatsapp_notify_order_status !== true
                ) return false;

                if (
                    event === 'payment_status' &&
                    settings.whatsapp_notify_payment_status !== true
                ) return false;

                const order = normalizeOrder(rawOrder);

                const orderNumber =
                    order.order_number || order.id || 'غير متاح';

                const customerName = order.customer_name || 'غير متاح';
                const customerPhone = order.phone || 'غير متاح';
                const customerWhatsapp = order.whatsapp || customerPhone;
                const status = order.status || 'New';

                const paymentStatus =
                    order.payment_status ||
                    order.paymentStatus ||
                    'Pending';

                const statusLabels = {
                    New: 'جديد',
                    Confirmed: 'تم التأكيد',
                    Shipped: 'تم الشحن',
                    Delivered: 'تم التسليم',
                    Cancelled: 'ملغي'
                };

                const paymentLabels = {
                    Pending: 'في انتظار الدفع',
                    Partial: 'دفع جزئي',
                    Paid: 'مدفوع بالكامل',
                    Failed: 'فشل الدفع',
                    Refunded: 'تم رد المبلغ'
                };

                let message = '';

                if (event === 'new_order') {
                    const items = Array.isArray(order.items)
                        ? order.items.map(item => {
                            const name =
                                item.title ||
                                item.name ||
                                item.productTitle ||
                                item.productName ||
                                'منتج';

                            return `• ${name} × ${item.qty || item.quantity || 1}`;
                        }).join('\n')
                        : 'لا توجد تفاصيل منتجات';

                    message =
                        `🛒 طلب جديد - المتحدة للرتان والأثاث\n\n` +
                        `رقم الطلب: ${orderNumber}\n` +
                        `العميل: ${customerName}\n` +
                        `الهاتف: ${customerPhone}\n` +
                        `واتساب العميل: ${customerWhatsapp}\n` +
                        `المحافظة: ${order.governorate || ''}\n` +
                        `المدينة: ${order.city || ''}\n` +
                        `العنوان: ${order.address || ''}\n\n` +
                        `المنتجات:\n${items}\n\n` +
                        `الإجمالي: ${formatMoney(order.total)}\n` +
                        `العربون: ${formatMoney(order.deposit_amount)}\n` +
                        `المتبقي: ${formatMoney(order.remaining_amount)}\n` +
                        `حالة الطلب: ${statusLabels[status] || status}\n` +
                        `حالة الدفع: ${paymentLabels[paymentStatus] || paymentStatus}`;
                } else if (event === 'order_status') {
                    message =
                        `📦 تحديث حالة طلب - المتحدة للرتان والأثاث\n\n` +
                        `رقم الطلب: ${orderNumber}\n` +
                        `العميل: ${customerName}\n` +
                        `الهاتف: ${customerPhone}\n` +
                        `الحالة الجديدة: ${statusLabels[status] || status}`;
                } else if (event === 'payment_status') {
                    message =
                        `💳 تحديث حالة الدفع - المتحدة للرتان والأثاث\n\n` +
                        `رقم الطلب: ${orderNumber}\n` +
                        `العميل: ${customerName}\n` +
                        `الهاتف: ${customerPhone}\n` +
                        `حالة الدفع الجديدة: ${paymentLabels[paymentStatus] || paymentStatus}\n` +
                        `الإجمالي: ${formatMoney(order.total)}\n` +
                        `العربون: ${formatMoney(order.deposit_amount)}\n` +
                        `المتبقي: ${formatMoney(order.remaining_amount)}`;
                } else {
                    return false;
                }

                return await sendWhatsAppText(message);
            } catch (error) {
                console.error(
                    'WHATSAPP ADMIN NOTIFICATION FAILED:',
                    error?.message || error
                );
                return false;
            }
        }

        function getProductId(item) {
            return String(
                item?.productId ?? item?.product_id ?? ''
            ).trim();
        }

        function getItemQuantity(item) {
            const qty = Number(item?.qty ?? item?.quantity ?? 1);

            if (
                !Number.isFinite(qty) ||
                !Number.isInteger(qty) ||
                qty < 1
            ) {
                return null;
            }

            return qty;
        }

        function getUpholsteryName(item) {
            return String(item?.upholsteryName || '').trim();
        }

        function isJaguarItem(item) {
            return /جاكوار|jaguar/i.test(getUpholsteryName(item));
        }

        function isSunBadgeItem(item) {
            if (isJaguarItem(item)) return false;

            const type = String(
                item?.upholsteryExtraType || ''
            ).toLowerCase().trim();

            return (
                type === 'sunbadge' ||
                /صن\s*بيدج|sun\s*badge|sunbedge/i.test(
                    getUpholsteryName(item)
                )
            );
        }


if (
    req.method === 'POST' &&
    req.body?.action === 'create_payment_proof_session'
) {
    try {
        const sessionId = crypto.randomUUID();
        const expiresAt = Date.now() + (15 * 60 * 1000);

        const token = createPaymentProofToken(
            sessionId,
            expiresAt
        );

        const tokenHash = crypto
            .createHash('sha256')
            .update(token)
            .digest('hex');

        const result = await getSupabaseJson(
            `${SUPABASE_URL}/rest/v1/payment_proof_sessions`,
            {
                method: 'POST',
                headers: {
                    ...supabaseHeaders,
                    Prefer: 'return=representation'
                },
                body: JSON.stringify({
                    id: sessionId,
                    order_id: sessionId,
                    token_hash: tokenHash,
                    expires_at: new Date(expiresAt).toISOString()
                })
            }
        );

        if (!result.response.ok) {
            console.error(
                'PAYMENT PROOF SESSION ERROR:',
                result.response.status,
                result.data || result.text
            );

            return res.status(500).json({
                success: false,
                error: 'تعذر تجهيز رفع إيصال الدفع.'
            });
        }

        return res.status(200).json({
            success: true,
            sessionId,
            token,
            expiresAt
        });
    } catch (error) {
        console.error('PAYMENT PROOF SESSION ERROR:', error);

        return res.status(500).json({
            success: false,
            error: 'حدث خطأ أثناء تجهيز رفع الإيصال.'
        });
    }
}


        // =====================================================
        // لوحة الهدايا العامة: تجميع مشتريات العملاء دون كشف أرقامهم
        // =====================================================
        if (req.method === 'GET' && String(req.query?.board || '') === 'gift') {
            try {
                const boardResult = await getSupabaseJson(
                    `${SUPABASE_URL}/rest/v1/orders?select=customer_name,phone,total,status,created_at&order=created_at.desc&limit=1000`
                );
                if (!boardResult.response.ok || !Array.isArray(boardResult.data)) {
                    console.error('GIFT BOARD ORDERS ERROR:', boardResult.response.status, boardResult.data || boardResult.text);
                    return res.status(502).json({ success: false, error: 'تعذر تحميل لوحة الهدايا.' });
                }

                const customers = new Map();
                for (const order of boardResult.data) {
                    const status = String(order.status || 'New').trim().toLowerCase();
                    if (status === 'cancelled' || status === 'canceled') continue;
                    const name = String(order.customer_name || '').trim();
                    const phoneDigits = String(order.phone || '').replace(/\D/g, '');
                    const key = phoneDigits || name.toLocaleLowerCase('ar');
                    if (!key || !name) continue;
                    const current = customers.get(key) || {
                        name, totalOrders: 0, lastOrderAt: null
                    };
                    current.totalOrders += 1;
                    if (!current.lastOrderAt || String(order.created_at || '') > String(current.lastOrderAt || '')) {
                        current.lastOrderAt = order.created_at || null;
                    }
                    customers.set(key, current);
                }

                const leaderboard = Array.from(customers.values())
                    .sort((a, b) => b.totalOrders - a.totalOrders || String(b.lastOrderAt || '').localeCompare(String(a.lastOrderAt || '')))
                    .slice(0, 10)
                    .map((customer, index) => {
                        const parts = customer.name.split(/\s+/).filter(Boolean);
                        const publicName = parts.length > 1
                            ? parts[0] + ' ' + parts[1].charAt(0) + '.'
                            : parts[0];
                        return {
                            rank: index + 1,
                            name: publicName,
                            totalOrders: customer.totalOrders
                        };
                    });

                res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=120');
                return res.status(200).json({ success: true, customers: leaderboard, updatedAt: new Date().toISOString() });
            } catch (error) {
                console.error('GIFT BOARD ERROR:', error?.message || error);
                return res.status(500).json({ success: false, error: 'حدث خطأ أثناء تجهيز لوحة الهدايا.' });
            }
        }

        // =====================================================
        // تتبع الطلبات العامة
        // =====================================================

        if (req.method === 'GET' && req.query?.track) {
            const trackId = String(req.query.track).trim();

            if (!trackId) {
                return res.status(400).json({
                    success: false,
                    error: 'رقم الطلب مطلوب.'
                });
            }

            const encodedTrackId = encodeURIComponent(trackId);

            let result = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/orders` +
                `?select=*&order_number=eq.${encodedTrackId}&limit=1`
            );

            if (
                result.response.ok &&
                Array.isArray(result.data) &&
                result.data.length === 0
            ) {
                result = await getSupabaseJson(
                    `${SUPABASE_URL}/rest/v1/orders` +
                    `?select=*&id=eq.${encodedTrackId}&limit=1`
                );
            }

            if (
                result.response.ok &&
                Array.isArray(result.data) &&
                result.data.length === 0
            ) {
                result = await getSupabaseJson(
                    `${SUPABASE_URL}/rest/v1/orders` +
                    `?select=*&order_number=ilike.${encodedTrackId}&limit=1`
                );
            }

            if (!result.response.ok) {
                console.error(
                    'ORDER TRACKING DATABASE ERROR:',
                    result.response.status,
                    result.data || result.text
                );

                return res.status(500).json({
                    success: false,
                    error: 'حدث خطأ أثناء البحث عن الطلب.'
                });
            }

            if (
                !Array.isArray(result.data) ||
                result.data.length === 0
            ) {
                return res.status(404).json({
                    success: false,
                    error: 'لم يتم العثور على طلب بهذا الرقم.'
                });
            }

            const order = normalizeOrder(result.data[0]);

            const publicOrder = {
                id: order.id,
                order_number: order.order_number || order.id,
                status: order.status || 'New',
                created_at: order.created_at || null,
                updated_at: order.updated_at || null,
                customer_name: order.customer_name,
                phone: order.phone,
                customer_phone: order.customer_phone,
                customerPhone: order.customerPhone,
                whatsapp: order.whatsapp,
                whatsapp_number: order.whatsapp_number,
                whatsappNumber: order.whatsappNumber,
                customer: order.customer,
                governorate: order.governorate,
                city: order.city,
                address: order.address,
                shipping_method:
                    order.shipping_method ||
                    order.delivery_method ||
                    '',
                shipping_cost: Number(order.shipping_cost || 0),
                payment_method: order.payment_method || '',
                payment_status: order.payment_status || 'Pending',
                deposit_percent: Number(order.deposit_percent || 0),
                deposit_amount: Number(
                    order.deposit_amount ?? order.deposit ?? 0
                ),
                remaining_amount: Number(
                    order.remaining_amount || 0
                ),
                subtotal: Number(order.subtotal || 0),
                sunBadgeFee: Number(order.sunbadge_fee || 0),
                sunbadge_fee: Number(order.sunbadge_fee || 0),
                discount: Number(order.discount || 0),
                total: Number(order.total || 0),
                items: Array.isArray(order.items)
                    ? order.items
                    : Array.isArray(order.products)
                        ? order.products
                        : [],
                notes: order.notes || order.customer_notes || ''
            };

            return res.status(200).json({
                success: true,
                order: publicOrder
            });
        }

        // =====================================================
        // إنشاء طلب جديد
        // =====================================================

        if (req.method === 'POST') {
            const order = req.body || {};

            const paymentMethod = String(firstNonEmpty(
                order.paymentMethod,
                order.payment_method
            )).trim().toLowerCase();

            const isDepositOrder = paymentMethod === 'deposit';

            const paymentProofInput = String(firstNonEmpty(
                order.paymentProofPath,
                order.payment_proof_path,
                order.paymentProofUrl,
                order.payment_proof_url
            )).trim();

            const paymentProofPath = isDepositOrder
                ? normalizePaymentProofPath(paymentProofInput)
                : '';

           let paymentProofSession = null;
let paymentProofTokenHash = '';

if (isDepositOrder) {
    if (!paymentProofPath) {
        return res.status(400).json({
            success: false,
            error: 'إيصال التحويل غير صالح. ارفع صورة الإيصال مرة أخرى.'
        });
    }

    const paymentProofToken = String(
        order.paymentProofToken ||
        order.payment_proof_token ||
        ''
    ).trim();

    if (!paymentProofToken) {
        return res.status(401).json({
            success: false,
            error: 'جلسة حماية الإيصال غير موجودة. ارفع الإيصال مرة أخرى.'
        });
    }

    paymentProofSession = await getPaymentProofSession(
        paymentProofToken
    );

    if (!paymentProofSession) {
        return res.status(401).json({
            success: false,
            error: 'جلسة الإيصال غير صالحة أو انتهت صلاحيتها. ارفع الإيصال مرة أخرى.'
        });
    }

    paymentProofTokenHash = crypto
        .createHash('sha256')
        .update(paymentProofToken)
        .digest('hex');

    const expectedProofPrefix =
        `orders/${paymentProofSession.id}/`;

    if (
        paymentProofSession.storage_path !== paymentProofPath ||
        !paymentProofPath.startsWith(expectedProofPrefix)
    ) {
        return res.status(403).json({
            success: false,
            error: 'الإيصال لا يطابق جلسة الرفع الخاصة به.'
        });
    }
}

            if (!order.id && !order.order_number) {
                return res.status(400).json({
                    success: false,
                    error: 'رقم الطلب غير موجود'
                });
            }

            const requestedOrderNumber = String(
                order.order_number || order.id
            ).trim();

            if (!requestedOrderNumber) {
                return res.status(400).json({
                    success: false,
                    error: 'رقم الطلب غير صالح.'
                });
            }

            const items = Array.isArray(order.items)
                ? order.items
                : [];

            if (items.length === 0) {
                return res.status(400).json({
                    success: false,
                    error: 'الطلب لا يحتوي على منتجات'
                });
            }

            const productIds = [
                ...new Set(items.map(getProductId))
            ];

            if (productIds.some(id => !id)) {
                return res.status(400).json({
                    success: false,
                    error:
                        'يوجد منتج بدون معرف صالح. حدّث السلة ثم حاول مرة أخرى.'
                });
            }

            const productsById = new Map();

            for (const productId of productIds) {
                const productUrl =
                    `${SUPABASE_URL}/rest/v1/products` +
                    `?id=eq.${encodeURIComponent(productId)}` +
                    '&select=id,price,sunbadge_fee';

                const {
                    response,
                    data: productData
                } = await getSupabaseJson(productUrl);

                if (
                    !response.ok ||
                    !Array.isArray(productData) ||
                    productData.length === 0
                ) {
                    console.error(
                        'ORDER PRODUCT LOOKUP ERROR:',
                        productData
                    );

                    return res.status(400).json({
                        success: false,
                        error:
                            'تعذر العثور على أحد المنتجات في قاعدة البيانات.'
                    });
                }

                const product = productData[0];
                const price = Number(product.price);
                const fee = Number(product.sunbadge_fee ?? 0);

                if (!Number.isFinite(price) || price < 0) {
                    return res.status(400).json({
                        success: false,
                        error:
                            'سعر أحد المنتجات غير صالح في قاعدة البيانات.'
                    });
                }

                if (!Number.isFinite(fee) || fee < 0) {
                    return res.status(400).json({
                        success: false,
                        error:
                            'رسوم صن بيدج غير صحيحة لأحد المنتجات.'
                    });
                }

                productsById.set(productId, {
                    id: product.id,
                    price,
                    sunbadgeFee: fee
                });
            }

            let subtotal = 0;
            let totalSunBadgeFee = 0;

            const savedItems = [];

            for (const item of items) {
                const productId = getProductId(item);
                const product = productsById.get(productId);

                if (!product) {
                    return res.status(400).json({
                        success: false,
                        error: 'تعذر العثور على بيانات أحد المنتجات.'
                    });
                }

                const qty = getItemQuantity(item);

                if (qty === null) {
                    return res.status(400).json({
                        success: false,
                        error: 'كمية أحد المنتجات غير صحيحة.'
                    });
                }

                const unitPrice = product.price;
                const itemSubtotal = unitPrice * qty;

                if (
                    !Number.isFinite(itemSubtotal) ||
                    !Number.isFinite(subtotal + itemSubtotal)
                ) {
                    return res.status(400).json({
                        success: false,
                        error: 'تعذر حساب قيمة أحد المنتجات.'
                    });
                }

                const sunbadgeUnitFee = isSunBadgeItem(item)
                    ? product.sunbadgeFee
                    : 0;

                const sunbadgeLineFee = sunbadgeUnitFee * qty;

                if (
                    !Number.isFinite(sunbadgeLineFee) ||
                    !Number.isFinite(
                        totalSunBadgeFee + sunbadgeLineFee
                    )
                ) {
                    return res.status(400).json({
                        success: false,
                        error: 'تعذر حساب رسوم صن بيدج.'
                    });
                }

                subtotal += itemSubtotal;
                totalSunBadgeFee += sunbadgeLineFee;

                savedItems.push({
                    ...item,
                    productId,
                    product_id: productId,
                    qty,
                    quantity: qty,
                    unitPrice,
                    price: unitPrice,
                    itemSubtotal,
                    sunbadgeUnitFee,
                    sunbadge_unit_fee: sunbadgeUnitFee,
                    sunbadgeFee: sunbadgeLineFee,
                    sunbadge_fee: sunbadgeLineFee,
                    sunbadgeLineFee,
                    sunbadge_line_fee: sunbadgeLineFee,
                    lineTotal: itemSubtotal + sunbadgeLineFee,
                    upholsteryExtraType: isSunBadgeItem(item)
                        ? 'sunbadge'
                        : (item.upholsteryExtraType || 'none')
                });
            }

            const shippingCost = toNonNegativeNumber(
                order.shippingCost ?? order.shipping_cost,
                0
            );

            const requestedDiscount = toNonNegativeNumber(
                order.discount,
                0
            );

            const beforeDiscount =
                subtotal + totalSunBadgeFee + shippingCost;

            const discount = Math.min(
                requestedDiscount,
                beforeDiscount
            );

            const total = Math.max(
                0,
                beforeDiscount - discount
            );

            const rawDepositPercent = Number(
                order.depositPercent ??
                order.deposit_percent ??
                30
            );

            if (
                !Number.isFinite(rawDepositPercent) ||
                rawDepositPercent < 0 ||
                rawDepositPercent > 100
            ) {
                return res.status(400).json({
                    success: false,
                    error: 'نسبة العربون غير صحيحة.'
                });
            }

            const depositPercent = rawDepositPercent;

            const depositAmount = Math.round(
                total * depositPercent / 100
            );

            const remainingAmount = Math.max(
                0,
                total - depositAmount
            );

            const customerName = String(getCustomerField(
                order,
                'name',
                'customer_name',
                'customerName',
                'customer_full_name',
                'customerFullName',
                'full_name',
                'fullName'
            )).trim();

            const customerPhone = String(getCustomerField(
                order,
                'phone',
                'customer_phone',
                'customerPhone',
                'phone_number',
                'phoneNumber',
                'customer_phone_number',
                'customerPhoneNumber',
                'mobile',
                'mobile_number',
                'mobileNumber',
                'telephone',
                'tel'
            )).trim();

            const customerWhatsapp = String(firstNonEmpty(
                getCustomerField(
                    order,
                    'whatsapp',
                    'whats_app',
                    'whatsapp_number',
                    'whatsappNumber',
                    'whatsapp_phone',
                    'whatsappPhone',
                    'customer_whatsapp',
                    'customerWhatsapp',
                    'customer_whatsapp_number',
                    'customerWhatsappNumber'
                ),
                customerPhone
            )).trim();

            const customerGov = String(getCustomerField(
                order,
                'gov',
                'governorate',
                'customer_governorate',
                'customerGovernorate'
            )).trim();

            const customerCity = String(getCustomerField(
                order,
                'city',
                'customer_city',
                'customerCity'
            )).trim();

            const customerAddress = String(getCustomerField(
                order,
                'address',
                'customer_address',
                'customerAddress'
            )).trim();

            if (
                !customerName ||
                !customerPhone ||
                !customerGov ||
                !customerCity ||
                !customerAddress
            ) {
                console.error('INCOMPLETE CUSTOMER DATA:', {
                    orderNumber: requestedOrderNumber,
                    hasName: Boolean(customerName),
                    hasPhone: Boolean(customerPhone),
                    hasWhatsApp: Boolean(customerWhatsapp),
                    hasGovernorate: Boolean(customerGov),
                    hasCity: Boolean(customerCity),
                    hasAddress: Boolean(customerAddress),
                    receivedKeys: Object.keys(order),
                    customerKeys: getCustomerObjects(order).map(
                        item => Object.keys(item)
                    )
                });

                return res.status(400).json({
                    success: false,
                    error:
                        'بيانات العميل غير مكتملة. راجع الاسم والهاتف والمحافظة والمدينة والعنوان.'
                });
            }

            const insertPayload = {
                order_number: requestedOrderNumber,
                visitor_id: String(order.visitorId || order.visitor_id || '').trim().slice(0, 120) || null,
                customer_name: customerName,
                phone: customerPhone,
                whatsapp: customerWhatsapp,
                governorate: customerGov,
                city: customerCity,
                address: customerAddress,
                location: '',
                items: savedItems,
                subtotal,
                sunbadge_fee: totalSunBadgeFee,
                shipping_cost: shippingCost,
                discount,
                total,

                shipping_method:
                    order.shippingMethod ??
                    order.shipping_method ??
                    order.delivery_method ??
                    '',

                payment_method:
                    order.paymentMethod ??
                    order.payment_method ??
                    'Visa / Mastercard',

                deposit_percent: depositPercent,
                deposit_amount: depositAmount,
                remaining_amount: remainingAmount,

                payment_status: isDepositOrder
                    ? 'Pending'
                    : (
                        order.paymentStatus ??
                        order.payment_status ??
                        'Pending'
                    ),

                // تخزين مسار الإيصال فقط
                payment_proof_url: isDepositOrder
                    ? paymentProofPath
                    : '',

                meta_fbp: String(
                    order._fbp || order.fbp || ''
                ).trim() || null,

                meta_fbc: String(
                    order._fbc || order.fbc || ''
                ).trim() || null,

                meta_client_ip: String(
                    req.headers['x-forwarded-for'] ||
                    req.headers['x-real-ip'] ||
                    ''
                ).split(',')[0].trim() || null,

                meta_client_user_agent: String(
                    req.headers['user-agent'] || ''
                ).trim() || null,

                meta_event_source_url: String(
                    req.headers.referer ||
                    req.headers.referrer ||
                    ''
                ).trim() || null,

                meta_purchase_status: null,
                meta_purchase_event_id: null,
                meta_purchase_sent_at: null,
                status: order.status || 'New'
            };


let paymentProofClaimed = false;

if (isDepositOrder) {
    const now = new Date().toISOString();

    const claimUrl =
        `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
        `?id=eq.${encodeURIComponent(paymentProofSession.id)}` +
        `&token_hash=eq.${paymentProofTokenHash}` +
        '&used_at=is.null' +
        `&expires_at=gt.${encodeURIComponent(now)}` +
        `&storage_path=eq.${encodeURIComponent(paymentProofPath)}`;

    const claimResult = await getSupabaseJson(claimUrl, {
        method: 'PATCH',
        headers: {
            Prefer: 'return=representation'
        },
        body: JSON.stringify({
            used_at: now
        })
    });

    if (
        !claimResult.response.ok ||
        !Array.isArray(claimResult.data) ||
        claimResult.data.length !== 1
    ) {
        return res.status(409).json({
            success: false,
            error: 'تم استخدام جلسة الإيصال أو انتهت صلاحيتها. ارفع الإيصال مرة أخرى.'
        });
    }

    paymentProofClaimed = true;
}

const {
    response: insertResponse,
    data: insertedData
} = await getSupabaseJson(
    `${SUPABASE_URL}/rest/v1/orders`,
    {
        method: 'POST',
        headers: {
            Prefer: 'return=representation'
        },
        body: JSON.stringify(insertPayload)
    }
);

if (!insertResponse.ok) {
    if (paymentProofClaimed) {
        const rollbackResult = await getSupabaseJson(
            `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
            `?id=eq.${encodeURIComponent(paymentProofSession.id)}` +
            `&token_hash=eq.${paymentProofTokenHash}` +
            '&used_at=not.is.null',
            {
                method: 'PATCH',
                body: JSON.stringify({
                    used_at: null
                })
            }
        );

        if (!rollbackResult.response.ok) {
            console.error(
                'PAYMENT PROOF SESSION ROLLBACK ERROR:',
                rollbackResult.data || rollbackResult.text
            );
        }
    }

    console.error(
        'SUPABASE CREATE ORDER ERROR:',
        insertedData
    );

    return res.status(insertResponse.status).json({
        success: false,
        error:
            insertedData?.message ||
            insertedData?.error ||
            'فشل حفظ الطلب.'
    });
}

const savedOrder = Array.isArray(insertedData)
    ? insertedData[0]
    : insertedData;

if (!savedOrder?.id) {
    return res.status(500).json({
        success: false,
        error:
            'لم تصل بيانات الطلب المحفوظ من قاعدة البيانات.'
    });
}

if (isDepositOrder) {
    const linkResult = await getSupabaseJson(
        `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
        `?id=eq.${encodeURIComponent(paymentProofSession.id)}` +
        `&token_hash=eq.${paymentProofTokenHash}`,
        {
            method: 'PATCH',
            body: JSON.stringify({
                order_id: String(savedOrder.id)
            })
        }
    );

    if (!linkResult.response.ok) {
        console.error(
            'PAYMENT PROOF ORDER LINK ERROR:',
            linkResult.data || linkResult.text,
            {
                sessionId: paymentProofSession.id,
                orderId: savedOrder.id
            }
        );
    }
}

            const finalOrder = normalizeOrder({
                ...savedOrder,
                order_number: String(
                    savedOrder.order_number ||
                    requestedOrderNumber
                ).trim()
            });

            await notifyWhatsAppOrder('new_order', finalOrder);

            await sendCustomerWhatsAppNotification(
                'new_order',
                finalOrder
            );

            // لا يتم إرسال Meta Purchase عند إنشاء الطلب.
            return res.status(201).json({
                success: true,
                order: finalOrder
            });
        }

        // =====================================================
        // العمليات الإدارية
        // =====================================================

      
        // التحقق من صلاحية جلسة الإدارة لدى Supabase
        if (!token) {
            return res.status(401).json({
                success: false,
                error: 'يجب تسجيل الدخول للإدارة أولاً'
            });
        }

        const ADMIN_EMAIL = (
            process.env.ADMIN_EMAIL || ''
        ).trim().toLowerCase();

        const SUPABASE_ANON_KEY =
            process.env.SUPABASE_ANON_KEY || '';

        if (!ADMIN_EMAIL || !SUPABASE_ANON_KEY) {
            return res.status(500).json({
                success: false,
                error: 'إعدادات التحقق من الإدارة غير مكتملة'
            });
        }

        const authResponse = await fetch(
            `${SUPABASE_URL}/auth/v1/user`,
            {
                method: 'GET',
                headers: {
                    apikey: SUPABASE_ANON_KEY,
                    Authorization: `Bearer ${String(token).trim()}`
                },
                cache: 'no-store'
            }
        );

        if (!authResponse.ok) {
            return res.status(401).json({
                success: false,
                error: 'جلسة الإدارة غير صالحة. سجل الدخول مرة أخرى.'
            });
        }

        const authUser = await authResponse.json();

        const authenticatedEmail = String(
            authUser?.email || ''
        ).trim().toLowerCase();

        if (
            !authUser?.id ||
            authenticatedEmail !== ADMIN_EMAIL
        ) {
            return res.status(403).json({
                success: false,
                error: 'ليس لديك صلاحية تنفيذ عمليات الإدارة'
            });
        }


        // =====================================================
        // جلب كل الطلبات للإدارة
        // =====================================================

        if (req.method === 'GET') {
            const { response, data } = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/orders` +
                '?select=*&order=created_at.desc'
            );

            if (!response.ok) {
                console.error('SUPABASE GET ORDERS ERROR:', data);

                return res.status(response.status).json({
                    success: false,
                    error:
                        data?.message ||
                        data?.error ||
                        'فشل جلب الطلبات.'
                });
            }

            const orders = Array.isArray(data)
                ? await Promise.all(
                    data.map(async rawOrder => {
                        const order = normalizeOrder(rawOrder);

                        const proofPath = normalizePaymentProofPath(
                            order.payment_proof_url
                        );

                        const signedProofUrl = proofPath
                            ? await createPaymentProofSignedUrl(proofPath)
                            : '';

                        return {
                            ...order,
                            payment_proof_path: proofPath,
                            payment_proof_url: signedProofUrl,
                            paymentProofUrl: signedProofUrl
                        };
                    })
                )
                : [];

            return res.status(200).json({
                success: true,
                orders
            });
        }

        // =====================================================
        // حذف طلب
        // =====================================================

        if (req.method === 'DELETE') {
            const orderId = String(
                req.query?.id || ''
            ).trim();

            if (!orderId) {
                return res.status(400).json({
                    success: false,
                    error: 'رقم الطلب غير موجود.'
                });
            }

            const { response, data } = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/orders` +
                `?id=eq.${encodeURIComponent(orderId)}`,
                {
                    method: 'DELETE',
                    headers: {
                        Prefer: 'return=representation'
                    }
                }
            );

            if (!response.ok) {
                console.error(
                    'SUPABASE DELETE ORDER ERROR:',
                    data
                );

                return res.status(response.status).json({
                    success: false,
                    error:
                        data?.message ||
                        data?.error ||
                        'فشل حذف الطلب من قاعدة البيانات.'
                });
            }

            if (!Array.isArray(data) || data.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'الطلب غير موجود في قاعدة البيانات.'
                });
            }

            return res.status(200).json({
                success: true,
                message: 'تم حذف الطلب بنجاح.',
                deletedOrderId: orderId
            });
        }

        // =====================================================
        // تحديث حالة الطلب أو الدفع
        // =====================================================

        if (req.method === 'PUT') {
            const orderId = String(
                req.query?.id || ''
            ).trim();

            if (!orderId) {
                return res.status(400).json({
                    success: false,
                    error: 'رقم الطلب غير موجود.'
                });
            }

            const body = req.body || {};
            const updateData = {};

            if (body.status !== undefined) {
                const allowedStatuses = [
                    'New',
                    'Confirmed',
                    'Shipped',
                    'Delivered',
                    'Cancelled'
                ];

                if (!allowedStatuses.includes(body.status)) {
                    return res.status(400).json({
                        success: false,
                        error: 'حالة الطلب غير صحيحة.'
                    });
                }

                updateData.status = body.status;
            }

            if (body.paymentStatus !== undefined) {
                const allowedPaymentStatuses = [
                    'Pending',
                    'Partial',
                    'Paid',
                    'Failed',
                    'Refunded'
                ];

                if (
                    !allowedPaymentStatuses.includes(
                        body.paymentStatus
                    )
                ) {
                    return res.status(400).json({
                        success: false,
                        error: 'حالة الدفع غير صحيحة.'
                    });
                }

                updateData.payment_status = body.paymentStatus;
            }

           const isPaymentProofRejection =
    body.rejectPaymentProof === true;

if (
    !isPaymentProofRejection &&
    Object.keys(updateData).length === 0
) {
    return res.status(400).json({
        success: false,
        error:
            'لم يتم إرسال حالة الطلب أو حالة الدفع.'
    });
}
            const oldOrderResult = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/orders` +
                `?id=eq.${encodeURIComponent(orderId)}&select=*&limit=1`
            );

            if (
                !oldOrderResult.response.ok ||
                !Array.isArray(oldOrderResult.data) ||
                oldOrderResult.data.length === 0
            ) {
                console.error(
                    'SUPABASE GET ORDER BEFORE UPDATE ERROR:',
                    oldOrderResult.data
                );

                return res.status(404).json({
                    success: false,
                    error: 'الطلب غير موجود في قاعدة البيانات.'
                });
            }

            const oldOrder = normalizeOrder(
                oldOrderResult.data[0]
            );

            // ==========================================
            // رفض إيصال الدفع وإلغاء الطلب
            // ==========================================

            if (isPaymentProofRejection) {

                const rejectionReason = String(
                    body.paymentRejectionReason || ''
                ).trim();

                if (
                    rejectionReason.length < 3 ||
                    rejectionReason.length > 500
                ) {
                    return res.status(400).json({
                        success: false,
                        error: 'اكتب سبب الرفض بشكل صحيح (من 3 إلى 500 حرف).'
                    });
                }

                const proofPath = normalizePaymentProofPath(
                    oldOrder.payment_proof_path ||
                    oldOrder.payment_proof_url ||
                    oldOrder.paymentProofPath ||
                    oldOrder.paymentProofUrl ||
                    ''
                );

                if (!proofPath) {
                    return res.status(400).json({
                        success: false,
                        error: 'لا يوجد إيصال دفع صالح لهذا الطلب.'
                    });
                }

                const previousReason = String(
                    oldOrder.payment_rejection_reason ||
                    oldOrder.paymentRejectionReason ||
                    ''
                ).trim();

                if (
                    previousReason ||
                    oldOrder.status === 'Cancelled' ||
                    ['Paid', 'Failed', 'Refunded'].includes(
                        String(oldOrder.payment_status || '')
                    )
                ) {
                    return res.status(409).json({
                        success: false,
                        error: 'لا يمكن رفض هذا الإيصال؛ الطلب مرفوض أو ملغي أو حالة الدفع لا تسمح بذلك.'
                    });
                }

                const rejectionData = {
                    status: 'Cancelled',
                    payment_status: 'Failed',
                    payment_rejection_reason: rejectionReason,
                    payment_rejected_at: new Date().toISOString()
                };

              const rejectionResult = await getSupabaseJson(
    `${SUPABASE_URL}/rest/v1/orders` +
    `?id=eq.${encodeURIComponent(orderId)}` +
    `&payment_rejection_reason=is.null` +
    `&status=not.eq.Cancelled` +
    `&payment_status=not.in.(Paid,Failed,Refunded)`,
                    {
                        method: 'PATCH',
                        headers: {
                            Prefer: 'return=representation'
                        },
                        body: JSON.stringify(rejectionData)
                    }
                );

                if (!rejectionResult.response.ok) {
                    console.error(
                        'PAYMENT PROOF REJECTION ERROR:',
                        rejectionResult.data
                    );

                    return res.status(500).json({
                        success: false,
                        error: 'تعذر حفظ رفض الإيصال في قاعدة البيانات.'
                    });
                }

              if (
    !Array.isArray(rejectionResult.data) ||
    rejectionResult.data.length === 0
) {
    return res.status(409).json({
        success: false,
        error: 'تغيرت حالة الطلب أو الدفع أثناء المراجعة. حدّث الصفحة وراجع الطلب مرة أخرى.'
    });
}

                const rejectedOrder = normalizeOrder(
                    rejectionResult.data[0]
                );

                // إشعار إداري واحد فقط، إذا كان مفعلاً.
                // لا نرسل رسالة للعميل في هذه المرحلة.
                try {
                    await notifyWhatsAppOrder(
                        'order_status',
                        rejectedOrder
                    );
                } catch (notificationError) {
                    console.error(
                        'REJECTION ADMIN NOTIFICATION ERROR:',
                        notificationError
                    );
                }

                return res.status(200).json({
                    success: true,
                    message: 'تم رفض إيصال الدفع وإلغاء الطلب.',
                    order: rejectedOrder
                });
            }

            
            const { response, data } = await getSupabaseJson(
                `${SUPABASE_URL}/rest/v1/orders` +
                `?id=eq.${encodeURIComponent(orderId)}`,
                {
                    method: 'PATCH',
                    headers: {
                        Prefer: 'return=representation'
                    },
                    body: JSON.stringify(updateData)
                }
            );

            if (!response.ok) {
                console.error(
                    'SUPABASE UPDATE ORDER ERROR:',
                    data
                );

                return res.status(response.status).json({
                    success: false,
                    error:
                        data?.message ||
                        data?.error ||
                        'فشل تحديث الطلب.'
                });
            }

            if (!Array.isArray(data) || data.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'الطلب غير موجود في قاعدة البيانات.'
                });
            }

            const updatedOrder = normalizeOrder(data[0]);

            if (
                updateData.status === 'Confirmed' &&
                oldOrder.status !== 'Confirmed'
            ) {
                await sendMetaPurchase(updatedOrder);
                try {
                    await getSupabaseJson(
                        `${SUPABASE_URL}/rest/v1/analytics_events?on_conflict=event_key`,
                        {
                            method: 'POST',
                            headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
                            body: JSON.stringify({
                                event_key: 'purchase:' + String(updatedOrder.id),
                                event_type: 'purchase',
                                visitor_id: String(oldOrderResult.data[0].visitor_id || '').trim() || null,
                                order_id: String(updatedOrder.id)
                            })
                        }
                    );
                } catch (analyticsError) {
                    console.error('PURCHASE ANALYTICS EVENT ERROR:', analyticsError?.message || analyticsError);
                }
            }

            if (
                updateData.status !== undefined &&
                updateData.status !== oldOrder.status
            ) {
                await notifyWhatsAppOrder(
                    'order_status',
                    updatedOrder
                );

                await sendCustomerWhatsAppNotification(
                    'order_status',
                    updatedOrder
                );
            }

            if (
                updateData.payment_status !== undefined &&
                updateData.payment_status !== oldOrder.payment_status
            ) {
                await notifyWhatsAppOrder(
                    'payment_status',
                    updatedOrder
                );

                await sendCustomerWhatsAppNotification(
                    'payment_status',
                    updatedOrder
                );
            }

            return res.status(200).json({
                success: true,
                order: updatedOrder
            });
        }

        return res.status(405).json({
            success: false,
            error: 'Method not allowed'
        });

    } catch (error) {
        console.error(
            'ORDERS API ERROR:',
            error?.message || error
        );

        return res.status(500).json({
            success: false,
            error:
                error?.message ||
                'حدث خطأ في نظام الطلبات.'
        });
    }
};
