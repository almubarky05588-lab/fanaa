// تنفيذ دفع البطاقة المضمّنة — تستدعيه صفحة /pay/card بعد إدخال البطاقة.
// الصفحة ما فيها جلسة مستخدم، فالحماية بتوقيع (الطلب + الجلسة) من payment-create،
// والمبلغ يُقرأ من القاعدة. يرجّع رابط التحقق (3D Secure) للبنك.
// تقسيم الدفعات (Multi-Vendor): لو مفعّل من لوحة التحكم والتاجر مسجّل كمورد، صافي التاجر ينودع له مباشرة
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MF_BASE = "https://api-sa.myfatoorah.com";
const SITE = "https://fanaa-15r.pages.dev";

async function sign(msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("OTP_PEPPER")!),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** نصيب التاجر للتقسيم — undefined لو التقسيم مطفي أو التاجر غير مسجّل */
async function suppliersFor(db: any, o: { id: string; nursery_id: string; total: number; net_payout: number }) {
  const { data: s } = await db.from("app_settings").select("value").eq("key", "payouts").maybeSingle();
  if (!s?.value?.split_enabled) return undefined;
  const { data: n } = await db.from("nurseries").select("mf_supplier_code").eq("id", o.nursery_id).maybeSingle();
  if (!n?.mf_supplier_code) return undefined;
  const total = Number(o.total);
  const share = Math.max(0, Math.min(Number(o.net_payout), total));
  await db.from("orders").update({ mf_split: true }).eq("id", o.id);
  return [{ SupplierCode: n.mf_supplier_code, InvoiceShare: total, ProposedShare: Math.round(share * 100) / 100 }];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { o: orderId, sid, t } = await req.json();
    if (!orderId || !sid || !t || !same(await sign(`${orderId}.${sid}`), String(t))) {
      return json({ error: "رابط الدفع غير صالح" }, 403);
    }
    const token = (Deno.env.get("MYFATOORAH_TOKEN") ?? "").trim();
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: o } = await db.from("orders")
      .select("id, nursery_id, total, net_payout, status, payment_status, payment_method, profiles(full_name, phone)")
      .eq("id", orderId).maybeSingle();
    if (!o) return json({ error: "الطلب غير موجود" }, 404);
    if (o.payment_status === "paid") return json({ paid: true, url: `${SITE}/pay/done` });
    if (o.status !== "pending") return json({ error: "انتهت مهلة الدفع لهذا الطلب" }, 400);

    const prof: any = Array.isArray(o.profiles) ? o.profiles[0] : o.profiles;
    const mobile = String(prof?.phone ?? "").replace(/\D/g, "").replace(/^966/, "").slice(-9);
    const suppliers = await suppliersFor(db, o);
    const r = await fetch(`${MF_BASE}/v2/ExecutePayment`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        SessionId: String(sid),
        InvoiceValue: Number(o.total),
        CustomerName: (prof?.full_name || "عميل فناء").slice(0, 50),
        DisplayCurrencyIso: "SAR",
        MobileCountryCode: "+966",
        CustomerMobile: mobile || undefined,
        Language: "AR",
        CustomerReference: o.id,
        UserDefinedField: o.id,
        CallBackUrl: `${SITE}/pay/done`,
        ErrorUrl: `${SITE}/pay/failed`,
        ...(suppliers ? { Suppliers: suppliers } : {}),
      }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok || !out?.IsSuccess) {
      console.error("ExecutePayment(session)", r.status, JSON.stringify(out));
      const msg = out?.ValidationErrors?.[0]?.Error || out?.Message;
      return json({ error: msg ? String(msg) : "تعذّر تنفيذ الدفع" }, 502);
    }
    await db.from("payments").insert({
      order_id: o.id, provider: "myfatoorah", provider_ref: String(out.Data.InvoiceId),
      method: o.payment_method, amount: o.total, status: "unpaid", raw: out.Data,
    });
    return json({ url: out.Data.PaymentURL });
  } catch (e) {
    console.error(e);
    return json({ error: "حدث خطأ غير متوقع" }, 500);
  }
});
