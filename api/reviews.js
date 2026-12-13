
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const TABLE_URL = `${SUPABASE_URL}/rest/v1/customer_reviews`;

function send(res, status, data) {
  return res.status(status).json(data);
}

function validImageUrl(value) {
  if (!value) return true;

  try {
    const url = new URL(value);
    const expectedHost = new URL(SUPABASE_URL).host;

    return (
      url.protocol === "https:" &&
      url.host === expectedHost &&
      url.pathname.startsWith(
        "/storage/v1/object/public/product-images/reviews/"
      )
    );
  } catch {
    return false;
  }
}

async function verifyAdmin(req) {
  const authorization = req.headers.authorization || "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();

  if (!token || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return false;
  }

  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`
    }
  });

  if (!response.ok) return false;

  const user = await response.json();

  return (
    String(user.email || "").toLowerCase() ===
    "admin@elmothda.com"
  );
}

async function supabaseRequest(url, options = {}, admin = false) {
  const key = admin
    ? SUPABASE_SERVICE_ROLE_KEY
    : SUPABASE_ANON_KEY;

  return fetch(url, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
}

export default async function handler(req, res) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return send(res, 500, {
      success: false,
      message: "إعدادات قاعدة البيانات غير مكتملة."
    });
  }

  try {
    // عرض التقييمات المعتمدة للزوار
    if (req.method === "GET" && req.query.admin !== "1") {
      const response = await supabaseRequest(
        `${TABLE_URL}?select=id,customer_name,rating,review_text,image_url,is_verified,created_at&is_approved=eq.true&is_visible=eq.true&order=created_at.desc`
      );

      const result = await response.json();

      if (!response.ok) {
        return send(res, 500, {
          success: false,
          message: "تعذر تحميل التقييمات."
        });
      }

      const reviews = Array.isArray(result) ? result : [];
      const average = reviews.length
        ? reviews.reduce((sum, item) => sum + Number(item.rating), 0) /
          reviews.length
        : 0;

      return send(res, 200, {
        success: true,
        reviews,
        count: reviews.length,
        average: Number(average.toFixed(1))
      });
    }

    // استقبال تقييم جديد من العميل
    if (req.method === "POST") {
      const body = req.body || {};

      const customerName = String(body.customer_name || "").trim();
      const phone = String(body.phone || "").trim();
      const reviewText = String(body.review_text || "").trim();
      const rating = Number(body.rating);
      const imageUrl = body.image_url
        ? String(body.image_url).trim()
        : null;

      if (customerName.length < 2 || customerName.length > 80) {
        return send(res, 400, {
          success: false,
          message: "اكتب الاسم بشكل صحيح."
        });
      }

      if (
        !Number.isInteger(rating) ||
        rating < 1 ||
        rating > 5
      ) {
        return send(res, 400, {
          success: false,
          message: "اختار تقييمًا من نجمة إلى خمس نجوم."
        });
      }

      if (reviewText.length < 5 || reviewText.length > 1000) {
        return send(res, 400, {
          success: false,
          message: "اكتب رأيك في 5 أحرف على الأقل وبحد أقصى 1000 حرف."
        });
      }

      if (phone.length > 30 || !validImageUrl(imageUrl)) {
        return send(res, 400, {
          success: false,
          message: "بيانات التقييم أو رابط الصورة غير صحيح."
        });
      }

      const review = {
        customer_name: customerName,
        phone: phone || null,
        rating,
        review_text: reviewText,
        image_url: imageUrl,
        is_verified: false,
        is_approved: false,
        is_visible: false
      };

      const response = await supabaseRequest(
        TABLE_URL,
        {
          method: "POST",
          headers: {
            Prefer: "return=representation"
          },
          body: JSON.stringify(review)
        }
      );

      if (!response.ok) {
        return send(res, 500, {
          success: false,
          message: "تعذر إرسال التقييم. حاول مرة أخرى."
        });
      }

      return send(res, 201, {
        success: true,
        message: "وصل تقييمك، وسيظهر بعد مراجعته."
      });
    }

    // جميع عمليات الإدارة تتطلب تسجيل دخول الأدمن
    if (
      req.method === "GET" ||
      req.method === "PATCH" ||
      req.method === "DELETE"
    ) {
      if (!(await verifyAdmin(req))) {
        return send(res, 401, {
          success: false,
          message: "غير مصرح لك بتنفيذ هذا الإجراء."
        });
      }

      if (!SUPABASE_SERVICE_ROLE_KEY) {
        return send(res, 500, {
          success: false,
          message: "إعدادات الإدارة غير مكتملة."
        });
      }
    }

    // عرض كل التقييمات داخل لوحة الإدارة
    if (req.method === "GET" && req.query.admin === "1") {
      const response = await supabaseRequest(
        `${TABLE_URL}?select=*&order=created_at.desc`,
        {},
        true
      );

      const result = await response.json();

      if (!response.ok) {
        return send(res, 500, {
          success: false,
          message: "تعذر تحميل تقييمات الإدارة."
        });
      }

      return send(res, 200, {
        success: true,
        reviews: result
      });
    }

    // تعديل حالة التقييم من لوحة الإدارة
    if (req.method === "PATCH") {
      const body = req.body || {};
      const id = Number(body.id);
      const action = String(body.action || "");

      if (!Number.isInteger(id) || id < 1) {
        return send(res, 400, {
          success: false,
          message: "رقم التقييم غير صحيح."
        });
      }

      let update = null;

      if (action === "approve") {
        update = {
          is_approved: true,
          is_visible: true
        };
      } else if (action === "hide") {
        update = {
          is_visible: false
        };
      } else if (action === "verify") {
        update = {
          is_verified: true
        };
      } else {
        return send(res, 400, {
          success: false,
          message: "الإجراء المطلوب غير معروف."
        });
      }

      const response = await supabaseRequest(
        `${TABLE_URL}?id=eq.${id}`,
        {
          method: "PATCH",
          headers: {
            Prefer: "return=representation"
          },
          body: JSON.stringify(update)
        },
        true
      );

      const result = await response.json();

      if (!response.ok) {
        return send(res, 500, {
          success: false,
          message: "تعذر تحديث التقييم."
        });
      }

      return send(res, 200, {
        success: true,
        review: result[0] || null
      });
    }

    // حذف تقييم من لوحة الإدارة
    if (req.method === "DELETE") {
      const id = Number(req.query.id);

      if (!Number.isInteger(id) || id < 1) {
        return send(res, 400, {
          success: false,
          message: "رقم التقييم غير صحيح."
        });
      }

      const response = await supabaseRequest(
        `${TABLE_URL}?id=eq.${id}`,
        {
          method: "DELETE",
          headers: {
            Prefer: "return=representation"
          }
        },
        true
      );

      if (!response.ok) {
        return send(res, 500, {
          success: false,
          message: "تعذر حذف التقييم."
        });
      }

      return send(res, 200, {
        success: true,
        message: "تم حذف التقييم."
      });
    }

    res.setHeader("Allow", "GET, POST, PATCH, DELETE");
    return send(res, 405, {
      success: false,
      message: "طريقة الطلب غير مدعومة."
    });

  } catch (error) {
    console.error("Reviews API error:", error);

    return send(res, 500, {
      success: false,
      message: "حدث خطأ داخلي أثناء معالجة التقييم."
    });
  }
}
