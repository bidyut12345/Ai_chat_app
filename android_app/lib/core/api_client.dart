import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'package:http/http.dart' as http;

class ApiException implements Exception {
  final int statusCode;
  final String message;
  final Map<String, dynamic>? body;

  const ApiException(this.statusCode, this.message, [this.body]);

  bool get isAuthError => statusCode == 401;
  bool get isForbidden => statusCode == 403;

  @override
  String toString() => message;
}

class SseEvent {
  final String? id;
  final String event;
  final String data;

  const SseEvent({this.id, required this.event, required this.data});

  Map<String, dynamic> get json {
    if (data.trim().isEmpty) return const {};
    try {
      final d = jsonDecode(data);
      if (d is Map<String, dynamic>) return d;
      if (d is Map) return Map<String, dynamic>.from(d);
    } catch (_) {}
    return const {};
  }
}

class MjpegConnection {
  final http.Client _client;
  StreamSubscription<List<int>>? _sub;
  bool _closed = false;

  MjpegConnection._(this._client);

  bool get isClosed => _closed;

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _sub?.cancel();
    _client.close();
  }
}

class RemoteFrameResult {
  final Uint8List bytes;
  final int width;
  final int height;
  final int captureMs;
  final int activeHandle;

  const RemoteFrameResult({
    required this.bytes,
    this.width = 0,
    this.height = 0,
    this.captureMs = 0,
    this.activeHandle = 0,
  });
}

class SseConnection {
  final http.Client _client;
  StreamSubscription<String>? _sub;
  bool _closed = false;

  SseConnection._(this._client);

  bool get isClosed => _closed;

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _sub?.cancel();
    _client.close();
  }
}

class RiSriApiClient {
  String _baseUrl = '';
  String? _sessionToken;
  final http.Client _client = http.Client();

  void Function(String? token)? onSessionChanged;
  void Function()? onUnauthorized;

  String get baseUrl => _baseUrl;
  String? get sessionToken => _sessionToken;

  static String normalizeBaseUrl(String raw) {
    var s = raw.trim();
    if (s.isEmpty) return '';
    if (!RegExp(r'^https?://', caseSensitive: false).hasMatch(s)) {
      s = 'http://$s';
    }
    return s.replaceAll(RegExp(r'/+$'), '');
  }

  void configure({required String baseUrl, String? sessionToken}) {
    _baseUrl = normalizeBaseUrl(baseUrl);
    _sessionToken = (sessionToken != null && sessionToken.isNotEmpty) ? sessionToken : null;
  }

  void setSessionToken(String? token) {
    _sessionToken = (token != null && token.isNotEmpty) ? token : null;
    onSessionChanged?.call(_sessionToken);
  }

  Map<String, String> get authHeaders => {
        if (_sessionToken != null && _sessionToken!.isNotEmpty)
          'Cookie': 'aic_session=$_sessionToken',
      };

  Uri uri(String path, [Map<String, dynamic>? query]) {
    final cleanPath = path.startsWith('/') ? path : '/$path';
    final base = Uri.parse('$_baseUrl$cleanPath');
    if (query == null || query.isEmpty) return base;
    final qp = <String, String>{};
    for (final e in query.entries) {
      if (e.value != null && e.value.toString().isNotEmpty) {
        qp[e.key] = e.value.toString();
      }
    }
    return base.replace(queryParameters: qp.isEmpty ? null : qp);
  }

  String absoluteUrl(String pathOrUrl) {
    if (pathOrUrl.startsWith('http://') ||
        pathOrUrl.startsWith('https://') ||
        pathOrUrl.startsWith('data:')) {
      return pathOrUrl;
    }
    final clean = pathOrUrl.startsWith('/') ? pathOrUrl : '/$pathOrUrl';
    return '$_baseUrl$clean';
  }

  String convFileRawUrl(int convId, String filePath, {bool download = false}) {
    return uri('/api/conversations/$convId/fs/raw', {
      'path': filePath,
      if (download) 'download': '1',
    }).toString();
  }

  String serverThumbUrl(String filePath) {
    return uri('/api/fs/thumb', {'path': filePath}).toString();
  }

  String memoryImageUrl(String store, int id) {
    return uri('/api/memories/$store/$id/image').toString();
  }

  void _captureCookie(http.BaseResponse res) {
    final raw = res.headers['set-cookie'];
    if (raw == null || raw.isEmpty) return;
    final match = RegExp(r'aic_session=([^;]*)').firstMatch(raw);
    if (match != null) {
      final val = Uri.decodeComponent(match.group(1) ?? '').trim();
      final cleared = val.isEmpty || RegExp(r'Max-Age=0\b', caseSensitive: false).hasMatch(raw);
      setSessionToken(cleared ? null : val);
    }
  }

  dynamic _decodeBody(http.Response res) {
    if (res.bodyBytes.isEmpty) return {};
    final text = utf8.decode(res.bodyBytes, allowMalformed: true);
    try {
      return jsonDecode(text);
    } catch (_) {
      return {'text': text};
    }
  }

  Never _throwHttpError(http.Response res, dynamic decoded) {
    final map = decoded is Map ? Map<String, dynamic>.from(decoded) : null;
    final msg = map?['error']?.toString() ??
        map?['message']?.toString() ??
        'HTTP ${res.statusCode}';
    if (res.statusCode == 401 && map?['auth'] == true) {
      setSessionToken(null);
      onUnauthorized?.call();
    }
    throw ApiException(res.statusCode, msg, map);
  }

  Future<dynamic> getJson(
    String path, {
    Map<String, dynamic>? query,
    Duration timeout = const Duration(seconds: 30),
  }) async {
    final res = await _client
        .get(uri(path, query), headers: {
          ...authHeaders,
          'Accept': 'application/json',
        })
        .timeout(timeout);
    _captureCookie(res);
    final decoded = _decodeBody(res);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      _throwHttpError(res, decoded);
    }
    return decoded;
  }

  Future<Uint8List> getBytes(
    String path, {
    Map<String, dynamic>? query,
    Duration timeout = const Duration(seconds: 90),
  }) async {
    final res = await _client
        .get(uri(path, query), headers: authHeaders)
        .timeout(timeout);
    _captureCookie(res);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      _throwHttpError(res, _decodeBody(res));
    }
    return res.bodyBytes;
  }

  Future<dynamic> sendJson(
    String method,
    String path, {
    Map<String, dynamic>? query,
    Object? body,
    Duration timeout = const Duration(seconds: 45),
  }) async {
    final req = http.Request(method, uri(path, query));
    req.headers.addAll({
      ...authHeaders,
      'Accept': 'application/json',
      if (body != null) 'Content-Type': 'application/json; charset=utf-8',
    });
    if (body != null) {
      req.body = jsonEncode(body);
    }
    final streamed = await _client.send(req).timeout(timeout);
    final res = await http.Response.fromStream(streamed).timeout(timeout);
    _captureCookie(res);
    final decoded = _decodeBody(res);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      _throwHttpError(res, decoded);
    }
    return decoded;
  }

  Future<dynamic> postJson(String path, {Object? body, Map<String, dynamic>? query, Duration timeout = const Duration(seconds: 45)}) =>
      sendJson('POST', path, body: body, query: query, timeout: timeout);

  Future<dynamic> putJson(String path, {Object? body, Map<String, dynamic>? query, Duration timeout = const Duration(seconds: 45)}) =>
      sendJson('PUT', path, body: body, query: query, timeout: timeout);

  Future<dynamic> patchJson(String path, {Object? body, Map<String, dynamic>? query, Duration timeout = const Duration(seconds: 45)}) =>
      sendJson('PATCH', path, body: body, query: query, timeout: timeout);

  Future<dynamic> deleteJson(String path, {Object? body, Map<String, dynamic>? query, Duration timeout = const Duration(seconds: 45)}) =>
      sendJson('DELETE', path, body: body, query: query, timeout: timeout);

  /// Open a live SSE stream (GET or POST). Calls [onEvent] for each parsed SSE frame.
  Future<SseConnection> openSse(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? query,
    Object? body,
    required void Function(SseEvent event) onEvent,
    void Function(Object error)? onError,
    void Function()? onDone,
  }) async {
    final sseClient = http.Client();
    final conn = SseConnection._(sseClient);
    try {
      final req = http.Request(method, uri(path, query));
      req.headers.addAll({
        ...authHeaders,
        'Accept': 'text/event-stream',
        'Cache-Control': 'no-cache',
        if (body != null) 'Content-Type': 'application/json; charset=utf-8',
      });
      if (body != null) {
        req.body = jsonEncode(body);
      }
      final streamed = await sseClient.send(req).timeout(const Duration(seconds: 30));
      if (streamed.statusCode < 200 || streamed.statusCode >= 300) {
        final res = await http.Response.fromStream(streamed);
        sseClient.close();
        _throwHttpError(res, _decodeBody(res));
      }

      String? currentId;
      String currentEvent = 'message';
      final dataLines = <String>[];

      void dispatch() {
        if (dataLines.isEmpty && currentEvent == 'message' && currentId == null) {
          return;
        }
        final ev = SseEvent(
          id: currentId,
          event: currentEvent.isEmpty ? 'message' : currentEvent,
          data: dataLines.join('\n'),
        );
        currentId = null;
        currentEvent = 'message';
        dataLines.clear();
        if (!conn.isClosed) {
          onEvent(ev);
        }
      }

      conn._sub = streamed.stream
          .transform(const Utf8Decoder(allowMalformed: true))
          .transform(const LineSplitter())
          .listen(
        (line) {
          if (conn.isClosed) return;
          if (line.isEmpty) {
            dispatch();
            return;
          }
          if (line.startsWith(':')) return; // keepalive ping comment
          final colon = line.indexOf(':');
          final field = colon == -1 ? line : line.substring(0, colon);
          var value = colon == -1 ? '' : line.substring(colon + 1);
          if (value.startsWith(' ')) value = value.substring(1);

          switch (field) {
            case 'id':
              currentId = value;
              break;
            case 'event':
              currentEvent = value;
              break;
            case 'data':
              dataLines.add(value);
              break;
          }
        },
        onError: (Object err) {
          if (!conn.isClosed) {
            onError?.call(err);
          }
        },
        onDone: () {
          if (!conn.isClosed) {
            dispatch();
            conn._closed = true;
            sseClient.close();
            onDone?.call();
          }
        },
        cancelOnError: false,
      );
      return conn;
    } catch (e) {
      await conn.close();
      rethrow;
    }
  }

  /* ───────────────────────── Health & Auth ───────────────────────── */

  Future<Map<String, dynamic>> checkHealth() async {
    final res = await getJson('/api/health', timeout: const Duration(seconds: 8));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> authStatus() async {
    final res = await getJson('/api/auth/status', timeout: const Duration(seconds: 10));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> login(String username, String password) async {
    final res = await postJson('/api/auth/login', body: {
      'username': username,
      'password': password,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> register(String username, String password) async {
    final res = await postJson('/api/auth/register', body: {
      'username': username,
      'password': password,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> logout() async {
    try {
      await postJson('/api/auth/logout');
    } catch (_) {}
    setSessionToken(null);
  }

  Future<void> changePassword(String current, String next) async {
    await postJson('/api/auth/change-password', body: {
      'current': current,
      'next': next,
    });
  }

  Future<List<Map<String, dynamic>>> listUsers() async {
    final res = await getJson('/api/auth/users') as Map;
    final list = res['users'] as List? ?? const [];
    return list.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<Map<String, dynamic>> createUser(String username, String password, {bool isAdmin = false}) async {
    final res = await postJson('/api/auth/users', body: {
      'username': username,
      'password': password,
      'is_admin': isAdmin,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> updateUser(int id, {required bool isAdmin}) async {
    final res = await patchJson('/api/auth/users/$id', body: {'is_admin': isAdmin});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> deleteUser(int id) async {
    await deleteJson('/api/auth/users/$id');
  }

  /* ───────────────────────── Settings & System ───────────────────────── */

  Future<Map<String, dynamic>> getSettings() async {
    final res = await getJson('/api/settings');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> updateSettings(Map<String, dynamic> patch) async {
    final res = await putJson('/api/settings', body: patch);
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getAiHealth() async {
    final res = await getJson('/api/settings/health', timeout: const Duration(seconds: 6));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> testSettings({String? baseUrl, String? apiKey, String? model}) async {
    final res = await postJson('/api/settings/test', body: {
      'api_base_url': ?baseUrl,
      if (apiKey != null && apiKey.isNotEmpty) 'api_key': apiKey,
      'model': ?model,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> listModels() async {
    final res = await getJson('/api/settings/models', timeout: const Duration(seconds: 15));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> restartAiServer() async {
    final res = await postJson('/api/settings/restart-ai-server');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> stopAiServer() async {
    final res = await postJson('/api/settings/stop-ai-server');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> restartSelf({bool force = false}) async {
    final res = await postJson('/api/settings/restart-self', body: {'force': force});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getSystemMetrics() async {
    final res = await getJson('/api/settings/system-metrics', timeout: const Duration(seconds: 6));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getLlmLogs() async {
    final res = await getJson('/api/settings/llm-logs');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> clearLlmLogs() async {
    await postJson('/api/settings/llm-logs/clear');
  }

  /* ───────────────────────── Prompts & MCP ───────────────────────── */

  Future<List<Map<String, dynamic>>> listPrompts() async {
    final res = await getJson('/api/prompts');
    if (res is List) {
      return res.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
    }
    return const [];
  }

  Future<Map<String, dynamic>> createPrompt({
    required String name,
    required String content,
    String description = '',
    bool isDefault = false,
  }) async {
    final res = await postJson('/api/prompts', body: {
      'name': name,
      'content': content,
      'description': description,
      'is_default': isDefault,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> updatePrompt(int id, Map<String, dynamic> patch) async {
    final res = await putJson('/api/prompts/$id', body: patch);
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> setDefaultPrompt(int id) async {
    await postJson('/api/prompts/$id/default');
  }

  Future<void> deletePrompt(int id) async {
    await deleteJson('/api/prompts/$id');
  }

  Future<List<Map<String, dynamic>>> listMcpServers() async {
    final res = await getJson('/api/mcp');
    if (res is List) {
      return res.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
    }
    return const [];
  }

  Future<Map<String, dynamic>> refreshMcpTools() async {
    final res = await postJson('/api/mcp/tools/refresh', timeout: const Duration(seconds: 60));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> createMcpServer(Map<String, dynamic> payload) async {
    final res = await postJson('/api/mcp', body: payload, timeout: const Duration(seconds: 60));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> updateMcpServer(int id, Map<String, dynamic> payload) async {
    final res = await putJson('/api/mcp/$id', body: payload, timeout: const Duration(seconds: 60));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> connectMcpServer(int id) async {
    await postJson('/api/mcp/$id/connect', timeout: const Duration(seconds: 60));
  }

  Future<void> disconnectMcpServer(int id) async {
    await postJson('/api/mcp/$id/disconnect');
  }

  Future<Map<String, dynamic>> callMcpTool(int id, String tool, Map<String, dynamic> arguments, {Map<String, dynamic>? policy}) async {
    final res = await postJson('/api/mcp/$id/call', body: {
      'tool': tool,
      'arguments': arguments,
      'policy': ?policy,
    }, timeout: const Duration(seconds: 120));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> deleteMcpServer(int id) async {
    await deleteJson('/api/mcp/$id');
  }

  /* ───────────────────────── Conversations & Chat ───────────────────────── */

  Future<List<Map<String, dynamic>>> listConversations() async {
    final res = await getJson('/api/conversations');
    if (res is List) {
      return res.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
    }
    return const [];
  }

  Future<Map<String, dynamic>> createConversation([Map<String, dynamic>? payload]) async {
    final res = await postJson('/api/conversations', body: payload ?? const {});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getConversation(int id, {int? limitTurns = 20, bool includeChanges = true}) async {
    final res = await getJson('/api/conversations/$id', query: {
      'limit_turns': ?limitTurns,
      if (includeChanges) 'include_changes': '1',
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getEarlierMessages(int id, {required int beforeId, int limitTurns = 10, bool all = false}) async {
    final res = await getJson('/api/conversations/$id/messages', query: {
      'before_id': beforeId,
      if (all) 'all': '1' else 'limit_turns': limitTurns,
      'include_changes': '1',
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> patchConversation(int id, Map<String, dynamic> patch) async {
    final res = await patchJson('/api/conversations/$id', body: patch);
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> generateTitle(int id) async {
    final res = await postJson('/api/conversations/$id/generate-title', timeout: const Duration(seconds: 60));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> deleteConversation(int id) async {
    await deleteJson('/api/conversations/$id');
  }

  Future<void> deleteMessage(int convId, int messageId) async {
    await deleteJson('/api/conversations/$convId/messages/$messageId');
  }

  Future<void> truncateAfter(int convId, int messageId) async {
    await postJson('/api/conversations/$convId/truncate-after', body: {'message_id': messageId});
  }

  Future<Uint8List> exportConversation(int id, {String format = 'md'}) {
    return getBytes('/api/conversations/$id/export', query: {'format': format});
  }

  Future<Map<String, dynamic>> sendChat(Map<String, dynamic> payload) async {
    final res = await postJson('/api/chat', body: payload, timeout: const Duration(seconds: 30));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<List<Map<String, dynamic>>> listRunningChats() async {
    final res = await getJson('/api/chat/running', timeout: const Duration(seconds: 10)) as Map;
    final list = res['runs'] as List? ?? const [];
    return list.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<void> stopChat(int convId) async {
    await postJson('/api/chat/stop', body: {'conversation_id': convId});
  }

  Future<void> stopTool(int convId, String callId) async {
    await postJson('/api/chat/stop-tool', body: {'conversation_id': convId, 'call_id': callId});
  }

  Future<void> steerChat(int convId, String content, {String target = 'auto'}) async {
    await postJson('/api/chat/steer', body: {
      'conversation_id': convId,
      'content': content,
      'target': target,
    });
  }

  Future<Map<String, dynamic>> videoBatchPause(int convId, {String? callId, required String mode}) async {
    final res = await postJson('/api/chat/video-batch/pause', body: {
      'conversation_id': convId,
      'call_id': ?callId,
      'mode': mode,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getLongVideoStatus(int convId, {String? source}) async {
    final res = await getJson('/api/chat/$convId/long-video', query: {
      'source': ?source,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> llmPreflight() async {
    final res = await getJson('/api/chat/llm-preflight', timeout: const Duration(seconds: 10));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> ensureLlm({bool forceKillOthers = false}) async {
    final res = await postJson(
      '/api/chat/ensure-llm',
      body: {'force_kill_others': forceKillOthers},
      timeout: const Duration(minutes: 5),
    );
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> compactConversation(int convId, {String level = 'medium'}) async {
    final res = await postJson(
      '/api/chat/compact',
      body: {'conversation_id': convId, 'level': level},
      timeout: const Duration(minutes: 2),
    );
    return Map<String, dynamic>.from(res as Map);
  }

  /* ───────────────────────── Approvals & Questions ───────────────────────── */

  Future<Map<String, dynamic>> listApprovals() async {
    final res = await getJson('/api/approvals');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> resolveApproval(String id, {required bool allowed, String scope = 'once', String? reason}) async {
    await postJson('/api/approvals/$id', body: {
      'allowed': allowed,
      'scope': scope,
      if (reason != null && reason.isNotEmpty) 'reason': reason,
    });
  }

  Future<void> clearApprovalGrants() async {
    await postJson('/api/approvals/grants/clear');
  }

  Future<List<Map<String, dynamic>>> listPendingQuestions({int? conversationId}) async {
    final res = await getJson('/api/questions/pending', query: {
      'conversation_id': ?conversationId,
    }) as Map;
    final list = res['questions'] as List? ?? const [];
    return list.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<void> answerQuestion(String id, Map<String, dynamic> answers) async {
    await postJson('/api/questions/$id/answer', body: {'answers': answers});
  }

  Future<void> cancelQuestion(String id, {String? reason}) async {
    await postJson('/api/questions/$id/cancel', body: {
      'reason': ?reason,
    });
  }

  /* ───────────────────────── Files & Diffs ───────────────────────── */

  Future<Map<String, dynamic>> browseServerFs([String path = '']) async {
    final res = await getJson('/api/fs/browse', query: {'path': path});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> mkdirServerFs(String path) async {
    final res = await postJson('/api/fs/mkdir', body: {'path': path});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> renameServerFs(String from, String to) async {
    final res = await postJson('/api/fs/rename', body: {'from': from, 'to': to});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> listConvFs(int convId, [String path = '']) async {
    final res = await getJson('/api/conversations/$convId/fs', query: {
      if (path.isNotEmpty) 'path': path,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> readConvFileText(int convId, String path) async {
    final res = await getJson('/api/conversations/$convId/fs/raw', query: {'path': path});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Uint8List> downloadConvFileBytes(int convId, String path) {
    return getBytes('/api/conversations/$convId/fs/raw', query: {'path': path, 'download': '1'});
  }

  Future<Uint8List> downloadConvZipBytes(int convId, String path) {
    return getBytes('/api/conversations/$convId/fs/zip', query: {'path': path}, timeout: const Duration(minutes: 3));
  }

  Future<Map<String, dynamic>> mkdirConvFs(int convId, String path) async {
    final res = await postJson('/api/conversations/$convId/fs/mkdir', body: {'path': path});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> writeConvFile(int convId, String path, String content) async {
    final res = await postJson('/api/conversations/$convId/fs/write', body: {'path': path, 'content': content});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> uploadConvFile(int convId, String path, Uint8List bytes) async {
    final res = await postJson(
      '/api/conversations/$convId/fs/upload',
      body: {'path': path, 'content_base64': base64Encode(bytes)},
      timeout: const Duration(minutes: 2),
    );
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> attachServerFile(int convId, String path) async {
    final res = await postJson('/api/conversations/$convId/fs/attach-server', body: {'path': path});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> renameConvFs(int convId, String from, String to) async {
    final res = await postJson('/api/conversations/$convId/fs/rename', body: {'from': from, 'to': to});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> deleteConvFs(int convId, String path) async {
    await postJson('/api/conversations/$convId/fs/delete', body: {'path': path});
  }

  Future<void> cancelUpscale(int convId, String jobId) async {
    await postJson('/api/conversations/$convId/fs/upscale/cancel', body: {'job_id': jobId});
  }

  Future<List<Map<String, dynamic>>> listFileChanges(int convId) async {
    final res = await getJson('/api/conversations/$convId/fs/changes') as Map;
    final list = res['changes'] as List? ?? const [];
    return list.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<Map<String, dynamic>> getFileChangeDetail(int convId, int changeId) async {
    final res = await getJson('/api/conversations/$convId/fs/changes/$changeId');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> revertFileChange(int convId, int changeId) async {
    final res = await postJson('/api/conversations/$convId/fs/changes/$changeId/revert');
    return Map<String, dynamic>.from(res as Map);
  }

  /* ───────────────────────── Memories ───────────────────────── */

  Future<Map<String, dynamic>> listMemories({
    String store = 'all',
    String kind = 'all',
    String scope = 'all',
    String query = '',
    int? conversationId,
  }) async {
    final res = await getJson('/api/memories', query: {
      'store': store,
      'kind': kind,
      'scope': scope,
      if (query.isNotEmpty) 'q': query,
      'conversation_id': ?conversationId,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> setAutoMemory(bool enabled) async {
    final res = await putJson('/api/memories/settings', body: {'auto_enabled': enabled});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> createMemory(Map<String, dynamic> payload) async {
    final res = await postJson('/api/memories', body: payload);
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> updateMemory(String store, int id, Map<String, dynamic> patch) async {
    final res = await patchJson('/api/memories/$store/$id', body: patch);
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> deleteMemory(String store, int id) async {
    await deleteJson('/api/memories/$store/$id');
  }

  Future<Map<String, dynamic>> promoteMemory(int id) async {
    final res = await postJson('/api/memories/auto/$id/promote');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> clearMemories({String store = 'all', String scope = 'all', int? conversationId}) async {
    await deleteJson('/api/memories', query: {
      'store': store,
      'scope': scope,
      'conversation_id': ?conversationId,
    });
  }

  Future<Map<String, dynamic>> attachMemory(String store, int id, int conversationId) async {
    final res = await postJson('/api/memories/$store/$id/attach', body: {'conversation_id': conversationId});
    return Map<String, dynamic>.from(res as Map);
  }

  /* ───────────────────────── Background Tasks ───────────────────────── */

  Future<Map<String, dynamic>> listTasks({int? conversationId, bool all = true}) async {
    final res = await getJson('/api/tasks', query: {
      'conversation_id': ?conversationId,
      if (all) 'all': '1',
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getTask(String id) async {
    final res = await getJson('/api/tasks/$id');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> killTask(String id) async {
    await postJson('/api/tasks/$id/kill');
  }

  /* ───────────────────────── Antigravity IDE Control ───────────────────────── */

  Future<Map<String, dynamic>> getIdeStatus() async {
    final res = await getJson('/api/ide/status');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> listIdeInstances({bool refresh = false}) async {
    final res = await getJson('/api/ide/instances', query: {if (refresh) 'refresh': '1'});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> openIdeWorkspace(String targetPath, {bool newWindow = true}) async {
    final res = await postJson('/api/ide/open', body: {'path': targetPath, 'newWindow': newWindow});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getIdeState(String hwnd) async {
    final res = await getJson('/api/ide/instances/$hwnd/state', timeout: const Duration(seconds: 30));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> listIdeHistory(String hwnd, {String query = '', int more = 0}) async {
    final res = await getJson('/api/ide/instances/$hwnd/history', query: {
      if (query.isNotEmpty) 'q': query,
      if (more > 0) 'more': more,
    }, timeout: const Duration(seconds: 30));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> createIdeConversation(String hwnd, {String initialMessage = ''}) async {
    final res = await postJson('/api/ide/instances/$hwnd/conversations/new', body: {
      if (initialMessage.isNotEmpty) 'initialMessage': initialMessage,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> selectIdeConversation(String hwnd, {String? title, int? index}) async {
    final res = await postJson('/api/ide/instances/$hwnd/conversations/select', body: {
      'title': ?title,
      'index': ?index,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> sendIdeMessage(String hwnd, String message, {bool submit = true}) async {
    final res = await postJson('/api/ide/instances/$hwnd/send', body: {
      'message': message,
      'submit': submit,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> cancelIdeTurn(String hwnd) async {
    await postJson('/api/ide/instances/$hwnd/cancel');
  }

  Future<void> focusIdeWindow(String hwnd) async {
    await postJson('/api/ide/instances/$hwnd/focus');
  }

  Future<void> closeIdeWindow(String hwnd) async {
    await postJson('/api/ide/instances/$hwnd/close');
  }

  Future<Map<String, dynamic>> getIdeChangedFiles(String hwnd, {bool expand = true}) async {
    final res = await getJson('/api/ide/instances/$hwnd/changes', query: {if (expand) 'expand': '1'});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> getIdeFileDiff(String filePath) async {
    final res = await getJson('/api/ide/file-diff', query: {'path': filePath});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> runIdeTerminal(String hwnd, String command, {String cwd = '', bool newTerminal = false}) async {
    final res = await postJson('/api/ide/instances/$hwnd/terminal/run', body: {
      'command': command,
      if (cwd.isNotEmpty) 'cwd': cwd,
      'capture': true,
      'newTerminal': newTerminal,
    }, timeout: const Duration(minutes: 2));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> cdIdeTerminal(String hwnd, String cwd) async {
    final res = await postJson('/api/ide/instances/$hwnd/terminal/cd', body: {'cwd': cwd});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> newIdeTerminal(String hwnd, {String cwd = ''}) async {
    final res = await postJson('/api/ide/instances/$hwnd/terminal/new', body: {
      if (cwd.isNotEmpty) 'cwd': cwd,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> interruptIdeTerminal(String hwnd) async {
    await postJson('/api/ide/instances/$hwnd/terminal/interrupt');
  }

  /* ───────────────────────── YouTube Upload ───────────────────────── */

  Future<Map<String, dynamic>> getYoutubeStatus(int convId) async {
    final res = await getJson('/api/conversations/$convId/youtube/status');
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> openYoutubeStudio(int convId) async {
    final res = await postJson('/api/conversations/$convId/youtube/open-studio');
    return Map<String, dynamic>.from(res as Map);
  }

  /* ───────────────────────── Remote Desktop & Screenshots ───────────────────────── */

  Future<Map<String, dynamic>> getRemoteStatus({bool fresh = false}) async {
    final res = await getJson('/api/remote/status', query: {if (fresh) 'fresh': '1'});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<RemoteFrameResult> getRemoteFrame({
    String monitor = 'primary',
    int quality = 65,
    int maxWidth = 1280,
    bool cursor = true,
  }) async {
    final res = await _client
        .get(
          uri('/api/remote/frame', {
            'monitor': monitor,
            'quality': quality,
            'maxWidth': maxWidth,
            'cursor': cursor ? '1' : '0',
          }),
          headers: authHeaders,
        )
        .timeout(const Duration(seconds: 15));
    _captureCookie(res);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      _throwHttpError(res, _decodeBody(res));
    }
    return RemoteFrameResult(
      bytes: res.bodyBytes,
      width: int.tryParse(res.headers['x-rd-width'] ?? '') ?? 0,
      height: int.tryParse(res.headers['x-rd-height'] ?? '') ?? 0,
      captureMs: int.tryParse(res.headers['x-rd-capture-ms'] ?? '') ?? 0,
      activeHandle: int.tryParse(res.headers['x-rd-active-window'] ?? '') ?? 0,
    );
  }

  /// Connects to `/api/remote/stream` (multipart/x-mixed-replace MJPEG) and emits
  /// every decoded JPEG frame (SOI 0xFF 0xD8 .. EOI 0xFF 0xD9).
  Future<MjpegConnection> openRemoteMjpegStream({
    String monitor = 'primary',
    int fps = 15,
    int quality = 65,
    int maxWidth = 1280,
    bool cursor = true,
    required void Function(Uint8List jpegBytes) onFrame,
    void Function(Object error)? onError,
    void Function()? onDone,
  }) async {
    final client = http.Client();
    final conn = MjpegConnection._(client);
    try {
      final req = http.Request(
        'GET',
        uri('/api/remote/stream', {
          'monitor': monitor,
          'fps': fps,
          'quality': quality,
          'maxWidth': maxWidth,
          'cursor': cursor ? '1' : '0',
        }),
      );
      req.headers.addAll({...authHeaders, 'Cache-Control': 'no-cache'});
      final streamed = await client.send(req).timeout(const Duration(seconds: 15));
      if (streamed.statusCode < 200 || streamed.statusCode >= 300) {
        final res = await http.Response.fromStream(streamed);
        client.close();
        _throwHttpError(res, _decodeBody(res));
      }

      final buf = <int>[];
      int soi = -1;

      conn._sub = streamed.stream.listen(
        (chunk) {
          if (conn.isClosed) return;
          final startCheck = buf.isEmpty ? 0 : buf.length - 1;
          buf.addAll(chunk);
          var i = startCheck;
          while (i < buf.length - 1) {
            if (soi == -1) {
              if (buf[i] == 0xFF && buf[i + 1] == 0xD8) {
                soi = i;
                i += 2;
                continue;
              }
            } else {
              if (buf[i] == 0xFF && buf[i + 1] == 0xD9) {
                final frame = Uint8List.fromList(buf.sublist(soi, i + 2));
                buf.removeRange(0, i + 2);
                soi = -1;
                i = 0;
                if (!conn.isClosed) onFrame(frame);
                continue;
              }
            }
            i++;
          }
          // Guard against unbounded header buffer growth
          if (soi == -1 && buf.length > 65536) {
            buf.removeRange(0, buf.length - 4);
          } else if (buf.length > 16 * 1024 * 1024) {
            buf.clear();
            soi = -1;
          }
        },
        onError: (Object err) {
          if (!conn.isClosed) onError?.call(err);
        },
        onDone: () {
          if (!conn.isClosed) {
            conn._closed = true;
            client.close();
            onDone?.call();
          }
        },
        cancelOnError: false,
      );
      return conn;
    } catch (e) {
      await conn.close();
      rethrow;
    }
  }

  Future<void> stopRemoteStream() async {
    try {
      await postJson('/api/remote/stream/stop');
    } catch (_) {}
  }

  Future<void> stopRemoteWorker() async {
    try {
      await postJson('/api/remote/stop');
    } catch (_) {}
  }

  Future<Map<String, dynamic>> listRemoteWindows() async {
    final res = await getJson('/api/remote/windows', timeout: const Duration(seconds: 10));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> focusRemoteWindow(int handle) async {
    final res = await postJson('/api/remote/windows/focus', body: {'handle': handle});
    return Map<String, dynamic>.from(res as Map);
  }

  Future<Map<String, dynamic>> sendRemoteInput(Map<String, dynamic> payload) async {
    final res = await postJson('/api/remote/input', body: payload, timeout: const Duration(seconds: 10));
    return Map<String, dynamic>.from(res as Map);
  }

  Future<void> sendRemoteSas() async {
    await postJson('/api/remote/sas');
  }

  Future<Uint8List> downloadRdpFileBytes([String? host]) {
    return getBytes('/api/remote/rdp-file', query: {'host': ?host});
  }

  Future<List<Map<String, dynamic>>> listRemoteScreenshots() async {
    final res = await getJson('/api/remote/screenshots') as Map;
    final list = res['screenshots'] as List? ?? const [];
    return list.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<Map<String, dynamic>> captureRemoteScreenshot({
    String monitor = 'primary',
    String format = 'png',
    int quality = 90,
    bool cursor = true,
  }) async {
    final res = await postJson('/api/remote/screenshots', body: {
      'monitor': monitor,
      'format': format,
      'quality': quality,
      'cursor': cursor,
    });
    return Map<String, dynamic>.from(res as Map);
  }

  String remoteScreenshotUrl(String name, {bool download = false}) {
    return uri('/api/remote/screenshots/${Uri.encodeComponent(name)}', {
      if (download) 'download': '1',
    }).toString();
  }

  Future<Uint8List> downloadRemoteScreenshotBytes(String name) {
    return getBytes('/api/remote/screenshots/${Uri.encodeComponent(name)}', query: {'download': '1'});
  }

  Future<void> deleteRemoteScreenshot(String name) async {
    await deleteJson('/api/remote/screenshots/${Uri.encodeComponent(name)}');
  }
}
