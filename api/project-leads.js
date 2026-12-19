const json = (res, status, body) => res.status(status).json(body);

function clean(value, max = 500) {
  return String(value ?? "").trim().slice(0, max);
}

async function adminUser(req, url, anonKey) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;
  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    cache: "no-store"
  });
  if (!response.ok) return null;
  const user = await response.json();
  const allowedEmail = clean(process.env.ADMIN_EMAIL, 254).toLowerCase();
  return allowedEmail && clean(user.email, 254).toLowerCase() === allowedEmail ? user : null;
}

export default async function handler(req, res) {
  const url = (process.env.SUPABASE_URL || "https://kxtiqtcxkcwdvljiadfn.supabase.co").replace(/\\/+$/, "");
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!anonKey || !serviceKey) return json(res, 500, { success: false, error: "إعدادات قاعدة البيانات غير مكتملة" });

  try {
    if (req.method === "POST") {
      const body = req.body || {};
      if (clean(body.website, 200)) return json(res, 200, { success: true });
      const customer_name = clean(body.customer_name, 120);
      const project_type = clean(body.project_type, 100);
      const governorate = clean(body.governorate, 80);
      const city = clean(body.city, 100);
      const phone = clean(body.phone, 30);
      const estimated_quantity = clean(body.estimated_quantity, 120);
      const details = clean(body.details, 1500);
      if (!customer_name || !project_type || !governorate || !city) {
        return json(res, 400, { success: false, error: "يرجى استكمال البيانات المطلوبة" });
      }
      const response = await fetch(`${url}/rest/v1/project_leads`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({ customer_name, project_type, governorate, city, phone, estimated_quantity, details, source: "website" })
      });
      if (!response.ok) {
        const message = await response.text();
        console.error("PROJECT LEAD INSERT ERROR", response.status, message);
        return json(res, 500, { success: false, error: "تعذر حفظ الطلب حاليًا، يمكنك إرساله عبر واتساب" });
      }
      return json(res, 201, { success: true });
    }

    if (req.method === "GET" || req.method === "PATCH") {
      const user = await adminUser(req, url, anonKey);
      if (!user) return json(res, 401, { success: false, error: "غير مصرح. سجل دخول الإدارة مرة أخرى." });

      if (req.method === "GET") {
        const response = await fetch(`${url}/rest/v1/project_leads?select=*&order=created_at.desc&limit=300`, {
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
          cache: "no-store"
        });
        const rows = await response.json();
        if (!response.ok) return json(res, 500, { success: false, error: "تعذر تحميل طلبات المشروعات" });
        return json(res, 200, { success: true, leads: rows });
      }

      const id = Number(req.body?.id);
      const status = clean(req.body?.status, 20);
      const admin_notes = clean(req.body?.admin_notes, 2000);
      if (!Number.isSafeInteger(id) || id < 1 || !["new", "contacted", "quoted", "won", "lost"].includes(status)) {
        return json(res, 400, { success: false, error: "بيانات التحديث غير صحيحة" });
      }
      const response = await fetch(`${url}/rest/v1/project_leads?id=eq.${id}`, {
        method: "PATCH",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=representation"
        },
        body: JSON.stringify({ status, admin_notes, updated_at: new Date().toISOString() })
      });
      const rows = await response.json();
      if (!response.ok) return json(res, 500, { success: false, error: "تعذر حفظ التحديث" });
      return json(res, 200, { success: true, lead: rows?.[0] || null });
    }

    res.setHeader("Allow", "GET, POST, PATCH");
    return json(res, 405, { success: false, error: "Method not allowed" });
  } catch (error) {
    console.error("PROJECT LEADS API ERROR", error);
    return json(res, 500, { success: false, error: "حدث خطأ غير متوقع" });
  }
}
