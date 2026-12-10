import 'dart:async';
import 'dart:io' show Platform;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

/// إعدادات مشروع Firebase «Fenaa» (fenaa-b8596) — مفاتيح عامة تُضمَّن في التطبيق
class _FbOptions {
  static const _projectId = 'fenaa-b8596';
  static const _sender = '923411904068';

  static FirebaseOptions get current => Platform.isIOS
      ? const FirebaseOptions(
          apiKey: 'AIzaSyBHrWd17HM41ukjHv4FE6UkZWRaokDk5p8',
          appId: '1:923411904068:ios:ab8ac89622b24093f72e11',
          messagingSenderId: _sender,
          projectId: _projectId,
          iosBundleId: 'sa.almubarky.fenaa',
        )
      : const FirebaseOptions(
          apiKey: 'AIzaSyBCbUSU-nw1Vs9uX1SilDHvGjTiQcej7eY',
          appId: '1:923411904068:android:4604bd3498144a52f72e11',
          messagingSenderId: _sender,
          projectId: _projectId,
        );
}

/// إشعارات الجوال (أبل وأندرويد) عبر Firebase Cloud Messaging
class PushService {
  PushService._();

  static bool _ready = false;
  static GoRouter? router;
  static final messengerKey = GlobalKey<ScaffoldMessengerState>();
  static RemoteMessage? _pendingTap;
  static StreamSubscription<String>? _refreshSub;

  /// يُستدعى في main قبل تشغيل التطبيق — لا يطلب الإذن هنا حتى لا يعلّق البداية
  static Future<void> init() async {
    await Firebase.initializeApp(options: _FbOptions.current);
    final fm = FirebaseMessaging.instance;
    // آيفون: اعرض الإشعار حتى لو التطبيق مفتوح
    await fm.setForegroundNotificationPresentationOptions(alert: true, badge: true, sound: true);
    FirebaseMessaging.onMessage.listen(_onForeground);
    FirebaseMessaging.onMessageOpenedApp.listen(_openFrom);
    _pendingTap = await fm.getInitialMessage();
    _ready = true;
  }

  /// بعد ظهور أول شاشة: طلب الإذن وتسجيل الجهاز للمستخدم المسجّل
  static Future<void> start() async {
    if (!_ready) return;
    try {
      final fm = FirebaseMessaging.instance;
      await fm.requestPermission(alert: true, badge: true, sound: true);
      await syncToken();
      _refreshSub ??= fm.onTokenRefresh.listen((t) => _save(t));
    } catch (e) {
      debugPrint('fenaa push start: $e');
    }
    final m = _pendingTap;
    _pendingTap = null;
    if (m != null) _openFrom(m);
  }

  /// يربط رمز هذا الجهاز بالحساب الحالي (عند الدخول أو بدء التطبيق)
  static Future<void> syncToken() async {
    if (!_ready || Supabase.instance.client.auth.currentSession == null) return;
    try {
      final fm = FirebaseMessaging.instance;
      if (Platform.isIOS) {
        // رمز أبل يتأخر لحظات بعد الإذن
        for (var i = 0; i < 10 && await fm.getAPNSToken() == null; i++) {
          await Future.delayed(const Duration(milliseconds: 500));
        }
      }
      final t = await fm.getToken();
      if (t != null) await _save(t);
    } catch (e) {
      debugPrint('fenaa push token: $e');
    }
  }

  static Future<void> _save(String token) async {
    if (Supabase.instance.client.auth.currentSession == null) return;
    await Supabase.instance.client.rpc('register_device_token', params: {
      'p_token': token,
      'p_platform': Platform.isIOS ? 'ios' : 'android',
    });
  }

  /// عند تسجيل الخروج: افصل الجهاز عن الحساب حتى لا تصله إشعاراته
  static Future<void> detach() async {
    if (!_ready) return;
    try {
      final t = await FirebaseMessaging.instance.getToken();
      if (t != null) await Supabase.instance.client.rpc('unregister_device_token', params: {'p_token': t});
      await FirebaseMessaging.instance.deleteToken();
    } catch (e) {
      debugPrint('fenaa push detach: $e');
    }
  }

  /// أندرويد لا يعرض الإشعار والتطبيق مفتوح — نعرضه شريطًا داخل التطبيق
  static void _onForeground(RemoteMessage m) {
    if (Platform.isIOS) return;
    final n = m.notification;
    if (n == null) return;
    messengerKey.currentState?.showSnackBar(SnackBar(
      behavior: SnackBarBehavior.floating,
      duration: const Duration(seconds: 5),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(n.title ?? '', style: const TextStyle(fontWeight: FontWeight.w700)),
        if ((n.body ?? '').isNotEmpty) Text(n.body!),
      ]),
      action: _orderPath(m) == null ? null : SnackBarAction(label: 'عرض', onPressed: () => _openFrom(m)),
    ));
  }

  static String? _orderPath(RemoteMessage m) {
    final id = m.data['order_id'];
    if (id == null || '$id'.isEmpty) return null;
    return m.data['role'] == 'merchant' ? '/m/order/$id' : '/order/$id';
  }

  /// الضغط على الإشعار يفتح الطلب، أو قائمة الإشعارات
  static void _openFrom(RemoteMessage m) {
    final r = router;
    if (r == null) {
      _pendingTap = m;
      return;
    }
    r.push(_orderPath(m) ?? '/notifications');
  }
}
