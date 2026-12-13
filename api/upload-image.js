
import crypto from 'crypto';

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({
            success: false,
            error: 'Method not allowed'
        });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    try {
        const SUPABASE_URL = (
            process.env.SUPABASE_URL || ''
        ).replace(/\/+$/, '');

        const SUPABASE_SECRET_KEY =
            process.env.SUPABASE_SERVICE_ROLE_KEY || '';

        const SUPABASE_ANON_KEY =
            process.env.SUPABASE_ANON_KEY || '';

        const ADMIN_EMAIL = (
            process.env.ADMIN_EMAIL || ''
        ).trim().toLowerCase();

        if (
            !SUPABASE_URL ||
            !SUPABASE_SECRET_KEY ||
            !SUPABASE_ANON_KEY
        ) {
            return res.status(500).json({
                success: false,
                error: 'متغيرات Supabase غير مكتملة في Vercel'
            });
        }

        let body = req.body;

        if (typeof body === 'string') {
            try {
                body = JSON.parse(body);
            } catch {
                return res.status(400).json({
                    success: false,
                    error: 'بيانات الطلب غير صالحة'
                });
            }
        }

        if (!body || typeof body !== 'object') {
            return res.status(400).json({
                success: false,
                error: 'بيانات الطلب غير صالحة'
            });
        }

        const {
            fileName,
            fileType,
            fileData,
            folder = 'products',
            paymentProofToken
        } = body;

        const destinations = {
            products: {
                bucket: 'product-images',
                folder: 'products',
                prefix: 'product'
            },
            offers: {
                bucket: 'product-images',
                folder: 'offers',
                prefix: 'offer'
            },
            'payment-proofs': {
                bucket: 'payment-proofs',
                folder: 'orders',
                prefix: 'payment'
            },
            'design-previews': {
                bucket: 'product-images',
                folder: 'design-previews',
                prefix: 'design'
            }
        };

        const destination = destinations[folder];

        if (!destination) {
            return res.status(400).json({
                success: false,
                error: 'مجلد رفع الصور غير مسموح به'
            });
        }

        // التحقق من جلسة الأدمن لكل مجلدات الإدارة.
        // إيصالات الدفع لها تحقق مستقل باستخدام جلسة رفع مؤقتة.
        if (folder !== 'payment-proofs') {
            if (!ADMIN_EMAIL) {
                return res.status(500).json({
                    success: false,
                    error: 'إعداد ADMIN_EMAIL غير موجود في Vercel'
                });
            }

            const authorization =
                req.headers.authorization || '';

            const tokenMatch = authorization.match(
                /^Bearer\s+(.+)$/i
            );

            if (!tokenMatch) {
                return res.status(401).json({
                    success: false,
                    error: 'يجب تسجيل الدخول للإدارة أولاً'
                });
            }

            const accessToken = tokenMatch[1].trim();

            const authResponse = await fetch(
                `${SUPABASE_URL}/auth/v1/user`,
                {
                    method: 'GET',
                    signal: controller.signal,
                    headers: {
                        apikey: SUPABASE_ANON_KEY,
                        Authorization: `Bearer ${accessToken}`
                    }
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
                !authenticatedEmail ||
                authenticatedEmail !== ADMIN_EMAIL
            ) {
                return res.status(403).json({
                    success: false,
                    error: 'ليس لديك صلاحية رفع صور الإدارة'
                });
            }
        }

        // التحقق من جلسة رفع إيصال الدفع.
        let paymentSession = null;

        if (folder === 'payment-proofs') {
            const secret =
                process.env.PAYMENT_PROOF_SECRET || '';

            if (!secret || secret.length < 32) {
                return res.status(500).json({
                    success: false,
                    error: 'إعداد حماية إيصالات الدفع غير مكتمل'
                });
            }

            if (
                typeof paymentProofToken !== 'string' ||
                !paymentProofToken.trim()
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'جلسة رفع الإيصال غير موجودة. أعد المحاولة من صفحة الطلب.'
                });
            }

            const tokenParts = paymentProofToken.split('.');

            if (tokenParts.length !== 3) {
                return res.status(401).json({
                    success: false,
                    error: 'جلسة رفع الإيصال غير صالحة'
                });
            }

            const [
                sessionId,
                expiresAtText,
                suppliedSignature
            ] = tokenParts;

            if (
                !/^[0-9a-f-]{36}$/i.test(sessionId) ||
                !/^\d+$/.test(expiresAtText) ||
                !/^[0-9a-f]{64}$/i.test(suppliedSignature)
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'بيانات جلسة رفع الإيصال غير صالحة'
                });
            }

            const expiresAt = Number(expiresAtText);

            if (
                !Number.isSafeInteger(expiresAt) ||
                Date.now() > expiresAt
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'انتهت صلاحية جلسة رفع الإيصال. أعد المحاولة.'
                });
            }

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
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'جلسة رفع الإيصال غير صالحة'
                });
            }

            const tokenHash = crypto
                .createHash('sha256')
                .update(paymentProofToken)
                .digest('hex');

            const sessionResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
                `?id=eq.${encodeURIComponent(sessionId)}` +
                `&token_hash=eq.${tokenHash}` +
                '&used_at=is.null&select=*&limit=1',
                {
                    method: 'GET',
                    signal: controller.signal,
                    headers: {
                        apikey: SUPABASE_SECRET_KEY,
                        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`
                    }
                }
            );

            if (!sessionResponse.ok) {
                throw new Error(
                    'تعذر التحقق من جلسة رفع الإيصال'
                );
            }

            const sessions = await sessionResponse.json();

            if (
                !Array.isArray(sessions) ||
                sessions.length !== 1
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'جلسة رفع الإيصال غير موجودة أو تم استخدامها'
                });
            }

            paymentSession = sessions[0];

            if (
                new Date(paymentSession.expires_at).getTime() <= Date.now()
            ) {
                return res.status(401).json({
                    success: false,
                    error: 'انتهت صلاحية جلسة رفع الإيصال. أعد المحاولة.'
                });
            }

            if (paymentSession.storage_path) {
                return res.status(409).json({
                    success: false,
                    error: 'تم رفع إيصال لهذه الجلسة بالفعل'
                });
            }
        }

        if (
            typeof fileData !== 'string' ||
            !fileData.trim()
        ) {
            return res.status(400).json({
                success: false,
                error: 'لم يتم إرسال الصورة'
            });
        }

        const allowedTypes = {
            'image/jpeg': 'jpg',
            'image/jpg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp'
        };

        const normalizedFileType =
            fileType === 'image/jpg'
                ? 'image/jpeg'
                : fileType;

        if (!allowedTypes[normalizedFileType]) {
            return res.status(400).json({
                success: false,
                error: 'نوع الصورة غير مدعوم. استخدم JPG أو PNG أو WEBP'
            });
        }

        const commaIndex = fileData.indexOf(',');

        const base64Data = commaIndex >= 0
            ? fileData.substring(commaIndex + 1)
            : fileData;

        const normalizedBase64 = base64Data.replace(/\s/g, '');

        if (
            !normalizedBase64 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(normalizedBase64) ||
            normalizedBase64.length % 4 === 1
        ) {
            return res.status(400).json({
                success: false,
                error: 'بيانات الصورة غير صالحة'
            });
        }

        const fileBuffer = Buffer.from(
            normalizedBase64,
            'base64'
        );

        if (!fileBuffer.length) {
            return res.status(400).json({
                success: false,
                error: 'الصورة فارغة أو غير صالحة'
            });
        }

        const maxSize = folder === 'payment-proofs'
            ? 5 * 1024 * 1024
            : 10 * 1024 * 1024;

        if (fileBuffer.length > maxSize) {
            return res.status(400).json({
                success: false,
                error: folder === 'payment-proofs'
                    ? 'حجم إيصال التحويل يجب ألا يتجاوز 5 ميجابايت'
                    : 'حجم الصورة يجب ألا يتجاوز 10 ميجابايت'
            });
        }

        // التحقق من نوع الصورة الحقيقي.
        const isJpeg =
            fileBuffer.length >= 3 &&
            fileBuffer[0] === 0xff &&
            fileBuffer[1] === 0xd8 &&
            fileBuffer[2] === 0xff;

        const isPng =
            fileBuffer.length >= 8 &&
            fileBuffer.subarray(0, 8).equals(
                Buffer.from([
                    0x89, 0x50, 0x4e, 0x47,
                    0x0d, 0x0a, 0x1a, 0x0a
                ])
            );

        const isWebp =
            fileBuffer.length >= 12 &&
            fileBuffer.toString('ascii', 0, 4) === 'RIFF' &&
            fileBuffer.toString('ascii', 8, 12) === 'WEBP';

        let actualType = null;

        if (isJpeg) {
            actualType = 'image/jpeg';
        } else if (isPng) {
            actualType = 'image/png';
        } else if (isWebp) {
            actualType = 'image/webp';
        }

        if (!actualType || actualType !== normalizedFileType) {
            return res.status(400).json({
                success: false,
                error: 'محتوى الصورة غير صالح أو لا يتوافق مع نوع الملف'
            });
        }

        const extension = allowedTypes[actualType];

        const safeFileName =
            `${destination.prefix}-${Date.now()}-${Math.random()
                .toString(36)
                .substring(2, 10)}.${extension}`;

        // إيصال الدفع يوضع داخل مجلد خاص بجلسة الرفع.
        const filePath = folder === 'payment-proofs'
            ? `orders/${paymentSession.id}/${safeFileName}`
            : `${destination.folder}/${safeFileName}`;

        const uploadUrl =
            `${SUPABASE_URL}/storage/v1/object/` +
            `${destination.bucket}/${filePath}`;

        const uploadResponse = await fetch(uploadUrl, {
            method: 'POST',
            signal: controller.signal,
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                'Content-Type': actualType,
                'x-upsert': 'false'
            },
            body: fileBuffer
        });

        const responseText = await uploadResponse.text();

        if (!uploadResponse.ok) {
            console.error('SUPABASE STORAGE ERROR:', {
                status: uploadResponse.status,
                bucket: destination.bucket,
                path: filePath,
                response: responseText
            });

            let details = responseText;

            try {
                const parsed = JSON.parse(responseText);
                details =
                    parsed.message ||
                    parsed.error ||
                    parsed.error_description ||
                    responseText;
            } catch {
                // الاحتفاظ برسالة الخطأ الأصلية.
            }

            return res.status(502).json({
                success: false,
                error: 'فشل رفع الصورة إلى Supabase Storage',
                details,
                status: uploadResponse.status
            });
        }

        // تسجيل مسار الإيصال داخل جلسة الرفع.
        if (folder === 'payment-proofs') {
            const updateResponse = await fetch(
                `${SUPABASE_URL}/rest/v1/payment_proof_sessions` +
                `?id=eq.${encodeURIComponent(paymentSession.id)}` +
                '&used_at=is.null&storage_path=is.null',
                {
                    method: 'PATCH',
                    signal: controller.signal,
                    headers: {
                        apikey: SUPABASE_SECRET_KEY,
                        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                        'Content-Type': 'application/json',
                        Prefer: 'return=representation'
                    },
                    body: JSON.stringify({
                        storage_path: filePath
                    })
                }
            );

            let updatedSessions = [];

            if (updateResponse.ok) {
                updatedSessions = await updateResponse.json();
            }

            if (
                !updateResponse.ok ||
                !Array.isArray(updatedSessions) ||
                updatedSessions.length !== 1
            ) {
                // حذف الصورة التي رُفعت إذا تعذر ربطها بالجلسة.
                try {
                    await fetch(
                        `${SUPABASE_URL}/storage/v1/object/` +
                        `${destination.bucket}/${filePath}`,
                        {
                            method: 'DELETE',
                            headers: {
                                apikey: SUPABASE_SECRET_KEY,
                                Authorization: `Bearer ${SUPABASE_SECRET_KEY}`
                            }
                        }
                    );
                } catch (cleanupError) {
                    console.error(
                        'PAYMENT PROOF CLEANUP ERROR:',
                        cleanupError?.message
                    );
                }

                return res.status(409).json({
                    success: false,
                    error: 'تعذر ربط الإيصال بجلسة الرفع. أعد المحاولة.'
                });
            }
        }

        const imageUrl =
            `${SUPABASE_URL}/storage/v1/object/public/` +
            `${destination.bucket}/${filePath}`;

        return res.status(200).json({
            success: true,
            message: 'تم رفع الصورة بنجاح',
            url: imageUrl,
            image_url: imageUrl,
            fileName: fileName || safeFileName,
            bucket: destination.bucket,
            path: filePath
        });

    } catch (error) {
        const timedOut = error?.name === 'AbortError';

        console.error('UPLOAD IMAGE FUNCTION ERROR:', {
            message: error?.message || 'Unknown error',
            timedOut
        });

        return res.status(timedOut ? 504 : 500).json({
            success: false,
            error: timedOut
                ? 'انتهت مهلة الاتصال أثناء رفع الصورة'
                : 'حدث خطأ أثناء رفع الصورة',
            details: error?.message || 'خطأ غير معروف'
        });
    } finally {
        clearTimeout(timeout);
    }
}
