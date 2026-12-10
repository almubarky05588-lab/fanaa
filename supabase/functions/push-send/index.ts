// push-send: يرسل إشعار الجوال (أبل وأندرويد) عبر Firebase Cloud Messaging
// يُستدعى من قاعدة البيانات عند إضافة صف في notifications — المفتاح x-push-key من ops_keys
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const STATUS_AR: Record<string, string> = {
  pending: "طلب جديد",
  accepted: "تم قبول طلبك",
  preparing: "طلبك قيد التجهيز",
  ready: "طلبك جاهز",
  out_for_delivery: "طلبك في الطريق",
  delivered: "تم توصيل طلبك",
  cancelled: "تم إلغاء الطلب",
  rejected: "تم رفض الطلب",
};

function compose(n: { title: string; body: string | null; data: Record<string, unknown> }) {
  const d = n.data ?? {};
  const num = d.order_number ? `طلب #${d.order_number}` : "";
  switch (d.kind) {
    case "new_order": return { title: "وصلك طلب جديد 🌱", body: num };
    case "order_cancelled": return { title: "ألغت الإدارة الطلب", body: num };
    case "order_received": return { title: "العميل أكّد استلام الطلب", body: num };
    case "order_status":
      return {
        title: STATUS_AR[String(d.status)] ?? "تحديث على طلبك",
        body: [d.nursery, num].filter(Boolean).join(" • "),
      };
    default: return { title: n.title, body: n.body ?? "" };
  }
}

// ---- رمز دخول Google من حساب الخدمة (JWT RS256) ----
let cached: { token: string; exp: number } | null = null;

function b64url(buf: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof buf === "string" ? new TextEncoder().encode(buf) : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function accessToken(sa: { client_email: string; private_key: string }) {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp > now + 60) return cached.token;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600,
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claim}`));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claim}.${b64url(sig)}`,
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`oauth ${res.status}: ${JSON.stringify(j)}`);
  cached = { token: j.access_token, exp: now + (j.expires_in ?? 3600) };
  return cached.token;
}

Deno.serve(async (req) => {
  try {
    const { data: k } = await sb.from("ops_keys").select("value").eq("name", "push").maybeSingle();
    if (!k?.value || req.headers.get("x-push-key") !== k.value) return new Response("forbidden", { status: 403 });

    const raw = Deno.env.get("FCM_SERVICE_ACCOUNT");
    if (!raw) return Response.json({ ok: false, error: "FCM_SERVICE_ACCOUNT missing" }, { status: 500 });
    const sa = JSON.parse(raw);

    const { id } = await req.json();
    const { data: n } = await sb.from("notifications").select("id,user_id,title,body,data").eq("id", id).maybeSingle();
    if (!n) return Response.json({ ok: false, error: "not found" }, { status: 404 });

    const { data: devices } = await sb.from("device_tokens").select("token").eq("user_id", n.user_id);
    if (!devices?.length) return Response.json({ ok: true, sent: 0 });

    const { title, body } = compose(n);
    const data: Record<string, string> = { notification_id: String(n.id) };
    for (const [key, v] of Object.entries(n.data ?? {})) if (v != null) data[key] = String(v);

    const token = await accessToken(sa);
    const url = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;
    let sent = 0;
    const errors: string[] = [];
    for (const d of devices) {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            token: d.token,
            notification: { title, body },
            data,
            android: { priority: "HIGH", notification: { sound: "default" } },
            apns: { payload: { aps: { sound: "default" } } },
          },
        }),
      });
      if (res.ok) { sent++; continue; }
      const t = await res.text();
      errors.push(`${res.status} ${t.slice(0, 200)}`);
      // جهاز لم يعد صالحًا → نحذفه
      if (res.status === 404 || t.includes("UNREGISTERED") || t.includes("registration-token-not-registered")) {
        await sb.from("device_tokens").delete().eq("token", d.token);
      }
    }
    return Response.json({ ok: true, sent, errors });
  } catch (e) {
    console.error("push-send", e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
