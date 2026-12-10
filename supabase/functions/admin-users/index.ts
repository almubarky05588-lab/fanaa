// admin-users: عمليات حسابات تحتاج صلاحية الخادم — إضافة عميل/تاجر، إضافة/إزالة أدمن
// المتصل لازم يكون أدمن (يُتحقق برمز دخوله)
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

function normalize(raw: string): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("966")) d = d.slice(3);
  d = d.replace(/^0+/, "");
  return /^5\d{8}$/.test(d) ? `966${d}` : null;
}
function randomPassword() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const auth = req.headers.get("Authorization") ?? "";
    const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } }, auth: { persistSession: false },
    });
    const { data: me } = await caller.auth.getUser();
    const { data: ok } = await caller.rpc("is_admin");
    if (!me?.user || ok !== true) return json({ error: "غير مصرح" }, 403);

    const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const body = await req.json();
    const action = String(body.action ?? "");

    const log = (a: string, target: string, details: unknown) =>
      db.from("admin_audit").insert({ admin_id: me.user!.id, action: a, target, details });

    // يرجّع حساب الرقم أو ينشئه بالدور المطلوب
    async function ensureUser(phoneRaw: string, name: string, role: "customer" | "merchant") {
      const phone = normalize(phoneRaw);
      if (!phone) throw new Error("رقم الجوال غير صحيح");
      const { data: found } = await db.from("profiles").select("id, role, full_name").eq("phone", phone).maybeSingle();
      if (found) return { id: found.id as string, created: false, role: found.role as string };
      const { data, error } = await db.auth.admin.createUser({
        phone: `+${phone}`, email: `${phone}@phone.fenaa.app`, password: randomPassword(),
        email_confirm: true, phone_confirm: true, user_metadata: { role, full_name: name },
      });
      if (error) throw error;
      const id = data.user!.id;
      await db.from("profiles").update({ full_name: name, phone }).eq("id", id);
      return { id, created: true, role };
    }

    if (action === "create_user") {
      const role = body.role === "merchant" ? "merchant" : "customer";
      const name = String(body.name ?? "").trim();
      if (!name) return json({ error: "اكتب الاسم" }, 400);
      const u = await ensureUser(body.phone, name, role);
      if (!u.created) return json({ error: u.role === role ? "الرقم مسجّل من قبل" : "الرقم مسجّل بدور آخر" }, 409);
      await log(role === "merchant" ? "إضافة تاجر" : "إضافة عميل", name, { phone: normalize(body.phone) });
      return json({ ok: true, id: u.id });
    }

    if (action === "add_admin") {
      const name = String(body.name ?? "").trim() || "أدمن";
      const u = await ensureUser(body.phone, name, "customer");
      const { error } = await db.from("admins").upsert({ user_id: u.id, added_by: me.user.id });
      if (error) throw error;
      await log("إضافة أدمن", name, { phone: normalize(body.phone) });
      return json({ ok: true, id: u.id });
    }

    if (action === "remove_admin") {
      const id = String(body.user_id ?? "");
      if (id === me.user.id) return json({ error: "ما تقدر تشيل نفسك" }, 400);
      const { count } = await db.from("admins").select("*", { count: "exact", head: true });
      if ((count ?? 0) <= 1) return json({ error: "لازم يبقى أدمن واحد على الأقل" }, 400);
      await db.from("admins").delete().eq("user_id", id);
      await log("إزالة أدمن", id, null);
      return json({ ok: true });
    }

    if (action === "list_admins") {
      const { data } = await db.from("admins").select("user_id, created_at, profiles!admins_user_id_fkey(full_name, phone)");
      return json({ ok: true, admins: data ?? [] });
    }

    return json({ error: "عملية غير معروفة" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
