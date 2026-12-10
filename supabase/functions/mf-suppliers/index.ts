// mf-suppliers: التجار كموردين في ماي فاتورة (تقسيم الدفعات)
// الأدمن: register / hold / release / deduct / apply_schedule / status
// المهمة اليومية (pg_cron بمفتاح ops_keys.payouts): daily_check — الحد الأدنى للتحويل
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ops-key",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const MF = "https://api-sa.myfatoorah.com";

function mfErr(out: any) {
  return out?.ValidationErrors?.[0]?.Error || out?.FieldsErrors?.[0]?.Error || out?.Message || "خطأ من ماي فاتورة";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const token = (Deno.env.get("MYFATOORAH_TOKEN") ?? "").trim();
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");

    // ---- الصلاحية: أدمن، أو المهمة المجدولة بمفتاحها
    let adminId: string | null = null;
    if (action === "daily_check") {
      const { data: k } = await db.from("ops_keys").select("value").eq("name", "payouts").maybeSingle();
      if (!k?.value || req.headers.get("x-ops-key") !== k.value) return json({ error: "forbidden" }, 403);
    } else {
      const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
      });
      const { data: me } = await caller.auth.getUser();
      const { data: ok } = await caller.rpc("is_admin");
      if (!me?.user || ok !== true) return json({ error: "غير مصرح" }, 403);
      adminId = me.user.id;
    }
    if (!token) return json({ error: "بوابة الدفع غير مهيّأة" }, 500);

    const mf = async (method: string, path: string, payload?: unknown) => {
      const r = await fetch(`${MF}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || out?.IsSuccess === false) {
        console.error("MF", path, r.status, JSON.stringify(out));
        throw new Error(mfErr(out));
      }
      return out?.Data ?? out;
    };
    const log = (a: string, target: string, details: unknown) =>
      adminId ? db.from("admin_audit").insert({ admin_id: adminId, action: a, target, details }) : Promise.resolve();

    const { data: ps } = await db.from("app_settings").select("value").eq("key", "payouts").maybeSingle();
    const P = { split_enabled: false, deposit_days: [1], min_amount: 100, ...(ps?.value ?? {}) };
    const days = (P.deposit_days as number[]).filter((d) => d >= 1 && d <= 5);
    const weekly = { DepositTerms: "Weekly", DepositDay: (days.length ? days : [1]).join(",") };
    const onHold = { DepositTerms: "OnDemand" };

    async function supplierPayload(nid: string, hold: boolean) {
      const { data: n } = await db.from("nurseries").select("id, name, phone, owner_id, mf_supplier_code, payout_hold").eq("id", nid).single();
      const { data: owner } = await db.from("profiles").select("full_name, phone").eq("id", n.owner_id).single();
      const { data: pay } = await db.from("nursery_payout").select("iban").eq("nursery_id", nid).maybeSingle();
      const iban = String(pay?.iban ?? "").replace(/\s/g, "").toUpperCase();
      if (!/^SA\d{22}$/.test(iban)) throw new Error("التاجر ما أدخل آيبان صحيح في إعدادات متجره");
      const mobile = String(owner?.phone || n.phone || "").replace(/\D/g, "").replace(/^966/, "").slice(-9);
      return {
        n,
        payload: {
          SupplierName: n.name.slice(0, 50),
          Mobile: mobile,
          Email: `${mobile || n.id.slice(0, 8)}@merchant.fenaa.app`,
          Iban: iban,
          BankAccountHolderName: (owner?.full_name || n.name).replace(/[^\p{L}\s]/gu, "").trim().slice(0, 50) || "Fenaa Merchant",
          BusinessName: n.name.slice(0, 50),
          BusinessType: 2,
          CommissionPercentage: 0,
          IsActive: true,
          ...(hold ? onHold : weekly),
        },
      };
    }

    // ---------------------------------------------------------------- تسجيل تاجر كمورد
    if (action === "register") {
      const { n, payload } = await supplierPayload(body.nursery_id, false);
      try {
        let code = n.mf_supplier_code;
        if (code) {
          await mf("PUT", "/v2/EditSupplier", { SupplierCode: code, ...payload, ...(n.payout_hold ? onHold : weekly) });
        } else {
          const d = await mf("POST", "/v2/CreateSupplier", { ...payload, ...(n.payout_hold ? onHold : weekly) });
          code = Number(d?.SupplierCode ?? d?.supplierCode);
          if (!code) throw new Error("ما رجع رقم المورد من ماي فاتورة");
        }
        await db.from("nurseries").update({ mf_supplier_code: code, mf_supplier_error: null }).eq("id", n.id);
        await log("تسجيل مورد في ماي فاتورة", n.name, { code });
        return json({ ok: true, code });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.from("nurseries").update({ mf_supplier_error: msg }).eq("id", n.id);
        return json({ error: msg }, 502);
      }
    }

    // ---------------------------------------------------------------- تعليق / فك تعليق الحوالات
    if (action === "hold" || action === "release") {
      const hold = action === "hold";
      const reason = String(body.reason ?? "").trim();
      if (hold && !reason) return json({ error: "اكتب سبب الإيقاف" }, 400);
      const { data: n } = await db.from("nurseries").select("id, name, mf_supplier_code").eq("id", body.nursery_id).single();
      if (n.mf_supplier_code) {
        const { payload } = await supplierPayload(n.id, hold);
        await mf("PUT", "/v2/EditSupplier", { SupplierCode: n.mf_supplier_code, ...payload });
      }
      await db.from("nurseries").update({ payout_hold: hold, payout_hold_reason: hold ? reason : null }).eq("id", n.id);
      await log(hold ? "إيقاف حوالات تاجر" : "فك إيقاف الحوالات", n.name, hold ? { reason } : null);
      return json({ ok: true });
    }

    // ---------------------------------------------------------------- خصم من التاجر
    if (action === "deduct") {
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const reason = String(body.reason ?? "").trim();
      if (!(amount > 0)) return json({ error: "اكتب المبلغ" }, 400);
      if (!reason) return json({ error: "اكتب سبب الخصم" }, 400);
      const { data: n } = await db.from("nurseries").select("id, name, mf_supplier_code").eq("id", body.nursery_id).single();
      let viaMf = false;
      if (n.mf_supplier_code && body.from_mf !== false) {
        await mf("POST", "/v2/TransferBalance", {
          SupplierCode: n.mf_supplier_code, TransferAmount: amount, TransferType: "pull", InternalNotes: reason.slice(0, 200),
        });
        viaMf = true;
      }
      await db.from("payout_adjustments").insert({ nursery_id: n.id, amount: -amount, reason, via_mf: viaMf, admin_id: adminId });
      await log("خصم من تاجر", n.name, { amount, reason, via_mf: viaMf });
      return json({ ok: true, via_mf: viaMf });
    }

    // ---------------------------------------------------------------- تطبيق أيام التحويل على كل الموردين
    if (action === "apply_schedule") {
      const { data: list } = await db.from("nurseries").select("id, name, mf_supplier_code, payout_hold").not("mf_supplier_code", "is", null);
      const errors: string[] = [];
      for (const n of list ?? []) {
        if (n.payout_hold) continue;
        try {
          const { payload } = await supplierPayload(n.id, false);
          await mf("PUT", "/v2/EditSupplier", { SupplierCode: n.mf_supplier_code, ...payload });
        } catch (e) { errors.push(`${n.name}: ${e instanceof Error ? e.message : e}`); }
      }
      await log("تطبيق أيام التحويل", days.join(","), { errors });
      return json({ ok: true, errors });
    }

    // ---------------------------------------------------------------- رصيد مورد
    if (action === "status") {
      const { data: n } = await db.from("nurseries").select("mf_supplier_code").eq("id", body.nursery_id).single();
      if (!n.mf_supplier_code) return json({ error: "التاجر غير مسجّل كمورد" }, 400);
      const d = await mf("GET", `/v2/GetSupplierDashboard?SupplierCode=${n.mf_supplier_code}`);
      return json({ ok: true, dashboard: d });
    }

    // ---------------------------------------------------------------- المهمة اليومية: الحد الأدنى للتحويل
    // التاجر اللي رصيده المستحق أقل من الحد يتعلّق مؤقتًا، ويرجع للتحويل الأسبوعي أول ما يتعدّاه
    if (action === "daily_check") {
      if (!P.split_enabled) return json({ ok: true, skipped: "split disabled" });
      const { data: list } = await db.from("nurseries").select("id, name, mf_supplier_code, payout_hold").not("mf_supplier_code", "is", null);
      const out: unknown[] = [];
      for (const n of list ?? []) {
        if (n.payout_hold) continue;  // موقوف يدويًا — ما نلمسه
        try {
          const d = await mf("GET", `/v2/GetSupplierDashboard?SupplierCode=${n.mf_supplier_code}`);
          const bal = Number(d?.TotalAwaitingToTransfer ?? d?.TotalAwaitingBalance ?? 0);
          const below = bal < Number(P.min_amount || 0);
          const { payload } = await supplierPayload(n.id, below);
          await mf("PUT", "/v2/EditSupplier", { SupplierCode: n.mf_supplier_code, ...payload });
          out.push({ store: n.name, balance: bal, held_for_minimum: below });
        } catch (e) { out.push({ store: n.name, error: e instanceof Error ? e.message : String(e) }); }
      }
      return json({ ok: true, result: out });
    }

    return json({ error: "عملية غير معروفة" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
