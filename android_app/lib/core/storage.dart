import 'dart:convert';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

class AppStorage {
  static const _kServerUrl = 'risrigpt_server_url';
  static const _kSavedServers = 'risrigpt_saved_servers';
  static const _kSessionMap = 'risrigpt_session_tokens';
  static const _kThemeMode = 'risrigpt_theme_mode';
  static const _kLastConvId = 'risrigpt_last_conv_id';
  static const _kMetricsExpanded = 'risrigpt_metrics_expanded';

  final SharedPreferences _prefs;

  AppStorage(this._prefs);

  static Future<AppStorage> create() async {
    final prefs = await SharedPreferences.getInstance();
    return AppStorage(prefs);
  }

  String get serverUrl => _prefs.getString(_kServerUrl) ?? '';

  Future<void> setServerUrl(String url) async {
    final clean = url.trim().replaceAll(RegExp(r'/+$'), '');
    await _prefs.setString(_kServerUrl, clean);
    if (clean.isNotEmpty) {
      final list = savedServers;
      list.remove(clean);
      list.insert(0, clean);
      if (list.length > 8) list.removeRange(8, list.length);
      await _prefs.setStringList(_kSavedServers, list);
    }
  }

  List<String> get savedServers {
    return List<String>.from(_prefs.getStringList(_kSavedServers) ?? const []);
  }

  Future<void> removeSavedServer(String url) async {
    final list = savedServers..remove(url);
    await _prefs.setStringList(_kSavedServers, list);
    await setSessionToken(url, null);
  }

  Map<String, String> _readSessionMap() {
    final raw = _prefs.getString(_kSessionMap);
    if (raw == null || raw.isEmpty) return {};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        return decoded.map((k, v) => MapEntry(k.toString(), v.toString()));
      }
    } catch (_) {}
    return {};
  }

  String? getSessionToken(String serverUrl) {
    final clean = serverUrl.trim().replaceAll(RegExp(r'/+$'), '');
    if (clean.isEmpty) return null;
    final token = _readSessionMap()[clean];
    return (token != null && token.isNotEmpty) ? token : null;
  }

  Future<void> setSessionToken(String serverUrl, String? token) async {
    final clean = serverUrl.trim().replaceAll(RegExp(r'/+$'), '');
    if (clean.isEmpty) return;
    final map = _readSessionMap();
    if (token == null || token.isEmpty) {
      map.remove(clean);
    } else {
      map[clean] = token;
    }
    await _prefs.setString(_kSessionMap, jsonEncode(map));
  }

  ThemeMode get themeMode {
    final raw = _prefs.getString(_kThemeMode) ?? 'dark';
    switch (raw) {
      case 'light':
        return ThemeMode.light;
      case 'system':
        return ThemeMode.system;
      default:
        return ThemeMode.dark;
    }
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    final v = switch (mode) {
      ThemeMode.light => 'light',
      ThemeMode.system => 'system',
      ThemeMode.dark => 'dark',
    };
    await _prefs.setString(_kThemeMode, v);
  }

  int? get lastConversationId {
    final v = _prefs.getInt(_kLastConvId);
    return (v != null && v > 0) ? v : null;
  }

  Future<void> setLastConversationId(int? id) async {
    if (id == null || id <= 0) {
      await _prefs.remove(_kLastConvId);
    } else {
      await _prefs.setInt(_kLastConvId, id);
    }
  }

  bool get metricsExpanded => _prefs.getBool(_kMetricsExpanded) ?? true;

  Future<void> setMetricsExpanded(bool value) async {
    await _prefs.setBool(_kMetricsExpanded, value);
  }
}
