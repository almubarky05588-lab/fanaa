// إنشاء دفع في ماي فاتورة لطلب
// • بطاقة بنكية (mada): نموذج بطاقة مضمّن في صفحة فناء (InitiateSession) — يقبل مدى وفيزا وماستركارد
// • Apple Pay / STC Pay: تُفتح مباشرة (ExecutePayment)
// المبلغ يُقرأ من القاعدة. العميل يقدر يغيّر طريقة الدفع الإلكترونية قبل الدفع فقط.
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
const DIRECT_CODES: Record<string, string[]> = { apple_pay: ["ap"], stc_pay: ["stc"] };
const ONLINE = ["apple_pay", "mada", "credit_card", "stc_pay"];

const mf = (token: string, path: string, body: unknown) => fetch(`${MF_BASE}${path}`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(body),
}).then(async (r) => ({ ok: r.ok, status: r.status, out: await r.json().catch(() => ({})) }));

async function sign(msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("OTP_PEPPER")!),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((x) => x.toString(16).padStart(2, "0")).join("");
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
    const url = Deno.env.get("SUPABASE_URL")!;
    const token = (Deno.env.get("MYFATOORAH_TOKEN") ?? "").trim();
    if (!token) return json({ error: "بوابة الدفع غير مهيّأة" }, 500);

    const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "سجّل دخولك للمتابعة" }, 401);

    const { order_id, method } = await req.json();
    const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: o } = await db.from("orders")
      .select("id, order_number, user_id, nursery_id, total, net_payout, status, payment_status, payment_method, profiles(full_name, phone), nurseries(name)")
      .eq("id", order_id).maybeSingle();
    if (!o || o.user_id !== user.id) return json({ error: "الطلب غير موجود" }, 404);
    if (o.payment_status === "paid") return json({ paid: true });
    if (o.status !== "pending") return json({ error: "انتهت مهلة الدفع لهذا الطلب" }, 400);

    // غيّر العميل طريقة الدفع قبل أن يدفع (بين الطرق الإلكترونية فقط)
    if (typeof method === "string" && ONLINE.includes(method) && ONLINE.includes(o.payment_method)
        && method !== o.payment_method) {
      await db.from("orders").update({ payment_method: method }).eq("id", o.id);
      o.payment_method = method;
    }
    if (o.payment_method === "cod") return json({ error: "هذا الطلب بالدفع عند الاستلام" }, 400);

    const nursery: any = Array.isArray(o.nurseries) ? o.nurseries[0] : o.nurseries;

    if (o.payment_method === "mada" || o.payment_method === "credit_card") {
      const s = await mf(token, "/v2/InitiateSession", { SaveToken: false });
      if (s.ok && s.out?.IsSuccess && s.out.Data?.SessionId) {
        const sid = String(s.out.Data.SessionId), cc = String(s.out.Data.CountryCode ?? "SAU");
        const sig = await sign(`${o.id}.${sid}`);
        const q = new URLSearchParams({ o: o.id, sid, cc, t: sig, a: Number(o.total).toFixed(2), n: nursery?.name ?? "" });
        return json({ url: `${SITE}/pay/card?${q}` });
      }
      console.error("InitiateSession", s.status, JSON.stringify(s.out));
    }

    const prof: any = Array.isArray(o.profiles) ? o.profiles[0] : o.profiles;
    const mobile = String(prof?.phone ?? user.phone ?? "").replace(/\D/g, "").replace(/^966/, "").slice(-9);
    const suppliers = await suppliersFor(db, o);
    const common = {
      CustomerName: (prof?.full_name || "عميل فناء").slice(0, 50),
      InvoiceValue: Number(o.total),
      DisplayCurrencyIso: "SAR",
      MobileCountryCode: "+966",
      CustomerMobile: mobile || undefined,
      Language: "AR",
      CustomerReference: o.id,
      UserDefinedField: o.id,
      CallBackUrl: `${SITE}/pay/done`,
      ErrorUrl: `${SITE}/pay/failed`,
      ...(suppliers ? { Suppliers: suppliers } : {}),
    };

    let payUrl: string | null = null, invoiceId: string | null = null, raw: unknown = null;
    const codes = DIRECT_CODES[o.payment_method] ?? [];
    if (codes.length) {
      const init = await mf(token, "/v2/InitiatePayment", { InvoiceAmount: Number(o.total), CurrencyIso: "SAR" });
      const pm = (init.out?.Data?.PaymentMethods ?? []).find((m: any) =>
        codes.includes(String(m.PaymentMethodCode).toLowerCase()));
      if (pm) {
        const ex = await mf(token, "/v2/ExecutePayment", { ...common, PaymentMethodId: pm.PaymentMethodId });
        if (ex.ok && ex.out?.IsSuccess) {
          payUrl = ex.out.Data.PaymentURL; invoiceId = String(ex.out.Data.InvoiceId); raw = ex.out.Data;
        } else console.error("ExecutePayment", ex.status, JSON.stringify(ex.out));
      }
    }
    if (!payUrl) {
      const sp = await mf(token, "/v2/SendPayment", { ...common, NotificationOption: "LNK" });
      if (!sp.ok || !sp.out?.IsSuccess) {
        console.error("SendPayment", sp.status, JSON.stringify(sp.out));
        return json({ error: "تعذّر إنشاء رابط الدفع" }, 502);
      }
      payUrl = sp.out.Data.InvoiceURL; invoiceId = String(sp.out.Data.InvoiceId); raw = sp.out.Data;
    }

    await db.from("payments").insert({
      order_id: o.id, provider: "myfatoorah", provider_ref: invoiceId,
      method: o.payment_method, amount: o.total, status: "unpaid", raw,
    });
    return json({ url: payUrl, invoice_id: invoiceId });
  } catch (e) {
    console.error(e);
    return json({ error: "حدث خطأ غير متوقع" }, 500);
  }
});
