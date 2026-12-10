-- 0017/0018 — طُبّقت عبر Supabase. يوثّق ما أُضيف:
--   app_settings: tax {vat_rate, vat_number, seller_name}، payouts {split_enabled, deposit_days, min_amount}
--   vat_rate() — place_order يقرأ الضريبة منها، وأُزيل منه إشعار «طلب جديد» المكرر (يرسله t_orders_notify فقط)
--   nurseries: mf_supplier_code, mf_supplier_error, payout_hold, payout_hold_reason
--   orders.mf_split — نصيب التاجر انودع مباشرة عبر ماي فاتورة
--   payout_adjustments — خصومات/تسويات على التجار
--   admin_balances() — يشمل المقسّم والخصومات وحالة المورد
--   pg_cron fenaa-payout-minimum (يوميًا 21:07 الرياض) → mf-suppliers daily_check (الحد الأدنى للتحويل)
--   a_nurseries_protect / a_orders_protect — حقول الأدمن (العمولة، الاعتماد، الإيقاف، المبالغ) محمية من تعديل التاجر/العميل
select 1;
