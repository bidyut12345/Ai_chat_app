import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../core/api_client.dart';
import '../core/storage.dart';
import '../models/auth_models.dart';
import '../models/feature_models.dart';
import '../models/tool_models.dart';

class AppController extends ChangeNotifier {
  final AppStorage storage;
  final RiSriApiClient api;

  bool initialized = false;
  bool connecting = false;
  String? connectionError;

  String serverUrl = '';
  List<String> savedServers = [];
  bool serverReachable = false;

  AuthStatus? authStatus;
  AppUser? user;
  ThemeMode themeMode = ThemeMode.dark;
  bool metricsExpanded = true;

  AiServerHealth? aiHealth;
  SystemMetrics? systemMetrics;
  Map<String, dynamic> settings = {};
  List<SystemPrompt> prompts = [];
  List<McpServerInfo> mcpServers = [];

  final List<ApprovalRequest> pendingApprovals = [];
  final List<PendingQuestion> pendingQuestions = [];

  bool ideAvailable = false;
  int ideInstanceCount = 0;
  bool remoteAvailable = false;
  int runningTasksCount = 0;
  int memoryCount = 0;

  SseConnection? _eventsSse;
  Timer? _eventsReconnectTimer;
  Timer? _metricsTimer;
  Timer? _healthTimer;
  bool _disposed = false;

  void Function()? onSignedInCallback;
  void Function()? onSignedOutCallback;

  AppController({required this.storage, required this.api}) {
    api.onSessionChanged = (token) {
      if (serverUrl.isNotEmpty) {
        storage.setSessionToken(serverUrl, token);
      }
    };
    api.onUnauthorized = () {
      _handleUnauthorized();
    };
  }

  bool get isAuthenticated => user != null && serverReachable;
  bool get isAdmin => user?.isAdmin == true;

  Future<void> init() async {
    themeMode = storage.themeMode;
    metricsExpanded = storage.metricsExpanded;
    serverUrl = storage.serverUrl;
    savedServers = storage.savedServers;

    if (serverUrl.isNotEmpty) {
      await connectToServer(serverUrl, silent: true);
    }
    initialized = true;
    notifyListeners();
  }

  Future<bool> connectToServer(String rawUrl, {bool silent = false}) async {
    final normalized = RiSriApiClient.normalizeBaseUrl(rawUrl);
    if (normalized.isEmpty) {
      connectionError = 'Enter a RiSriGPT server URL (e.g. http://192.168.0.100:3000)';
      notifyListeners();
      return false;
    }

    connecting = true;
    connectionError = null;
    notifyListeners();

    try {
      final token = storage.getSessionToken(normalized);
      api.configure(baseUrl: normalized, sessionToken: token);
      await api.checkHealth();
      final statusJson = await api.authStatus();
      final status = AuthStatus.fromJson(statusJson);

      serverUrl = normalized;
      await storage.setServerUrl(normalized);
      savedServers = storage.savedServers;
      serverReachable = true;
      authStatus = status;
      user = status.authenticated ? status.user : null;
      connecting = false;
      notifyListeners();

      if (user != null) {
        await _onSignedIn();
      }
      return true;
    } catch (e) {
      serverReachable = false;
      authStatus = null;
      user = null;
      connecting = false;
      if (!silent) {
        connectionError = 'Could not connect to $normalized: $e';
      }
      notifyListeners();
      return false;
    }
  }

  Future<void> removeSavedServer(String url) async {
    await storage.removeSavedServer(url);
    savedServers = storage.savedServers;
    notifyListeners();
  }

  Future<void> login(String username, String password) async {
    final res = await api.login(username, password);
    if (res['user'] is Map) {
      user = AppUser.fromJson(Map<String, dynamic>.from(res['user'] as Map));
      authStatus = AuthStatus(
        authenticated: true,
        user: user,
        needsSetup: false,
        openRegistration: authStatus?.openRegistration ?? false,
      );
      notifyListeners();
      await _onSignedIn();
    }
  }

  Future<void> register(String username, String password) async {
    final res = await api.register(username, password);
    if (res['user'] is Map) {
      user = AppUser.fromJson(Map<String, dynamic>.from(res['user'] as Map));
      authStatus = AuthStatus(
        authenticated: true,
        user: user,
        needsSetup: false,
        openRegistration: authStatus?.openRegistration ?? false,
      );
      notifyListeners();
      await _onSignedIn();
    }
  }

  Future<void> logout() async {
    await api.logout();
    _stopBackgroundSync();
    user = null;
    if (serverReachable) {
      try {
        authStatus = AuthStatus.fromJson(await api.authStatus());
      } catch (_) {}
    }
    onSignedOutCallback?.call();
    notifyListeners();
  }

  Future<void> switchServer() async {
    _stopBackgroundSync();
    user = null;
    serverReachable = false;
    authStatus = null;
    onSignedOutCallback?.call();
    notifyListeners();
  }

  void _handleUnauthorized() {
    if (user == null) return;
    _stopBackgroundSync();
    user = null;
    onSignedOutCallback?.call();
    notifyListeners();
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    themeMode = mode;
    await storage.setThemeMode(mode);
    notifyListeners();
  }

  Future<void> cycleThemeMode() async {
    final next = switch (themeMode) {
      ThemeMode.dark => ThemeMode.light,
      ThemeMode.light => ThemeMode.system,
      ThemeMode.system => ThemeMode.dark,
    };
    await setThemeMode(next);
  }

  Future<void> toggleMetricsExpanded() async {
    metricsExpanded = !metricsExpanded;
    await storage.setMetricsExpanded(metricsExpanded);
    notifyListeners();
  }

  Future<void> _onSignedIn() async {
    onSignedInCallback?.call();
    _startEventsStream();
    _startTimers();
    await Future.wait([
      refreshSettings(),
      refreshPrompts(),
      refreshMcpServers(),
      refreshAiHealth(),
      refreshSystemMetrics(),
      refreshBadges(),
    ]);
  }

  void _stopBackgroundSync() {
    _eventsReconnectTimer?.cancel();
    _eventsReconnectTimer = null;
    _eventsSse?.close();
    _eventsSse = null;
    _metricsTimer?.cancel();
    _metricsTimer = null;
    _healthTimer?.cancel();
    _healthTimer = null;
    pendingApprovals.clear();
    pendingQuestions.clear();
  }

  void _startTimers() {
    _metricsTimer?.cancel();
    _metricsTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (isAuthenticated && !_disposed) {
        refreshSystemMetrics();
      }
    });
    _healthTimer?.cancel();
    _healthTimer = Timer.periodic(const Duration(seconds: 20), (_) {
      if (isAuthenticated && !_disposed) {
        refreshAiHealth();
        refreshBadges();
      }
    });
  }

  Future<void> _startEventsStream() async {
    await _eventsSse?.close();
    _eventsSse = null;
    if (!isAuthenticated || _disposed) return;

    try {
      _eventsSse = await api.openSse(
        '/api/events/stream',
        onEvent: _handleGlobalEvent,
        onError: (_) => _scheduleEventsReconnect(),
        onDone: _scheduleEventsReconnect,
      );
    } catch (_) {
      _scheduleEventsReconnect();
    }
  }

  void _scheduleEventsReconnect() {
    if (!isAuthenticated || _disposed) return;
    _eventsReconnectTimer?.cancel();
    _eventsReconnectTimer = Timer(const Duration(seconds: 3), () {
      if (isAuthenticated && !_disposed) {
        _startEventsStream();
      }
    });
  }

  void _handleGlobalEvent(SseEvent ev) {
    final j = ev.json;
    switch (ev.event) {
      case 'approval_request':
        final req = ApprovalRequest.fromJson(j);
        if (req.id.isNotEmpty) {
          pendingApprovals.removeWhere((a) => a.id == req.id);
          pendingApprovals.add(req);
          notifyListeners();
        }
        break;
      case 'approval_resolved':
        final id = (j['id'] ?? '').toString();
        pendingApprovals.removeWhere((a) => a.id == id);
        notifyListeners();
        break;
      case 'question_prompt':
        final q = PendingQuestion.fromJson(j);
        if (q.id.isNotEmpty) {
          pendingQuestions.removeWhere((p) => p.id == q.id);
          pendingQuestions.add(q);
          notifyListeners();
        }
        break;
      case 'question_resolved':
      case 'question_cancelled':
        final id = (j['id'] ?? '').toString();
        pendingQuestions.removeWhere((p) => p.id == id);
        notifyListeners();
        break;
    }
  }

  Future<void> resolveApproval(
    String id, {
    required bool allowed,
    String scope = 'once',
    String? reason,
  }) async {
    await api.resolveApproval(id, allowed: allowed, scope: scope, reason: reason);
    pendingApprovals.removeWhere((a) => a.id == id);
    notifyListeners();
  }

  Future<void> answerQuestion(String id, Map<String, dynamic> answers) async {
    await api.answerQuestion(id, answers);
    pendingQuestions.removeWhere((q) => q.id == id);
    notifyListeners();
  }

  Future<void> cancelQuestion(String id, {String? reason}) async {
    await api.cancelQuestion(id, reason: reason);
    pendingQuestions.removeWhere((q) => q.id == id);
    notifyListeners();
  }

  Future<void> refreshSettings() async {
    try {
      settings = await api.getSettings();
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshPrompts() async {
    try {
      final rows = await api.listPrompts();
      prompts = rows.map(SystemPrompt.fromJson).toList();
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshMcpServers() async {
    try {
      final rows = await api.listMcpServers();
      mcpServers = rows.map(McpServerInfo.fromJson).toList();
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshAiHealth() async {
    try {
      final j = await api.getAiHealth();
      aiHealth = AiServerHealth.fromJson(j);
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshSystemMetrics() async {
    try {
      final j = await api.getSystemMetrics();
      systemMetrics = SystemMetrics.fromJson(j);
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refreshBadges({int? activeConvId}) async {
    try {
      final tasks = await api.listTasks(all: true);
      runningTasksCount = (tasks['running_count'] as num?)?.toInt() ?? 0;
    } catch (_) {}
    try {
      final mem = await api.listMemories(conversationId: activeConvId);
      final counts = mem['counts'];
      if (counts is Map) {
        memoryCount = (counts['total'] as num?)?.toInt() ??
            (((counts['manual'] as num?)?.toInt() ?? 0) +
                ((counts['auto'] as num?)?.toInt() ?? 0));
      }
    } catch (_) {}
    if (isAdmin) {
      try {
        final st = await api.getIdeStatus();
        ideAvailable = st['available'] == true || st['enabled'] == true || st['ok'] == true;
        if (ideAvailable) {
          final inst = await api.listIdeInstances();
          final list = inst['instances'] as List? ?? const [];
          ideInstanceCount = list.length;
        }
      } catch (_) {
        ideAvailable = false;
      }
      try {
        final rd = await api.getRemoteStatus();
        remoteAvailable = rd['supported'] != false;
      } catch (_) {
        remoteAvailable = false;
      }
    } else {
      ideAvailable = false;
      ideInstanceCount = 0;
      remoteAvailable = false;
    }
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _stopBackgroundSync();
    super.dispose();
  }
}
