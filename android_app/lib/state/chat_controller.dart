import 'dart:async';
import 'dart:convert';
import 'package:material_ui/material_ui.dart';
import '../core/api_client.dart';
import '../core/storage.dart';
import '../models/conversation_models.dart';
import '../models/tool_models.dart';

class PendingAttachment {
  final String name;
  final String? serverPath;
  final String? imageUrl;
  final bool isImage;
  final int? size;

  const PendingAttachment({
    required this.name,
    this.serverPath,
    this.imageUrl,
    this.isImage = false,
    this.size,
  });
}

class ChatController extends ChangeNotifier {
  final RiSriApiClient api;
  final AppStorage storage;

  List<Conversation> conversations = [];
  Set<int> runningConvIds = {};
  Conversation? activeConversation;

  List<ChatMessage> messages = [];
  List<FileChangeSummary> fileChanges = [];
  MessagePagination pagination = const MessagePagination();
  ContextStatus contextStatus = const ContextStatus();

  bool loadingList = false;
  bool loadingChat = false;
  bool loadingEarlier = false;
  bool useTools = true;
  String searchQuery = '';

  // Live streaming state for the active conversation
  bool isStreaming = false;
  String liveText = '';
  String liveReasoning = '';
  String? liveNotice;
  String? liveError;
  final List<LiveToolCall> liveTools = [];
  final List<MessageFile> liveFiles = [];
  final List<MessageSegment> liveSegments = [];
  final List<String> steeringQueue = [];
  final List<QueuedMessage> messageQueue = [];
  int _queueSeq = 0;

  // Shared cumulative terminal logs (never auto-cleared between runs)
  final List<String> sharedTerminalLogs = [];
  static const int _maxTerminalLogs = 5000;
  String? activeTerminalToolId;

  // Composer pending attachments
  final List<PendingAttachment> pendingAttachments = [];

  SseConnection? _chatSse;
  int _lastEventId = 0;
  bool _replaying = false;
  Timer? _notifyThrottle;
  bool _dirty = false;
  Timer? _runningPollTimer;
  bool _disposed = false;

  ChatController({required this.api, required this.storage});

  List<Conversation> get filteredConversations {
    final q = searchQuery.trim().toLowerCase();
    if (q.isEmpty) return conversations;
    return conversations.where((c) {
      return c.title.toLowerCase().contains(q) ||
          c.preview.toLowerCase().contains(q) ||
          (c.promptName?.toLowerCase().contains(q) ?? false);
    }).toList();
  }

  List<FileChangeSummary> changesForMessage(int messageId) {
    return fileChanges.where((c) => c.messageId == messageId).toList();
  }

  LiveToolCall? get activeTerminalTool {
    if (liveTools.isEmpty) return null;
    if (activeTerminalToolId != null) {
      for (final t in liveTools) {
        if (t.id == activeTerminalToolId) return t;
      }
    }
    for (var i = liveTools.length - 1; i >= 0; i--) {
      if (liveTools[i].status == 'running' || liveTools[i].logs.isNotEmpty) {
        return liveTools[i];
      }
    }
    return liveTools.last;
  }

  void setSearchQuery(String q) {
    searchQuery = q;
    notifyListeners();
  }

  void setUseTools(bool enabled) {
    useTools = enabled;
    notifyListeners();
  }

  void addAttachment(PendingAttachment a) {
    pendingAttachments.add(a);
    notifyListeners();
  }

  void removeAttachmentAt(int idx) {
    if (idx >= 0 && idx < pendingAttachments.length) {
      pendingAttachments.removeAt(idx);
      notifyListeners();
    }
  }

  void clearAttachments() {
    pendingAttachments.clear();
    notifyListeners();
  }

  void clearSharedTerminalLogs() {
    sharedTerminalLogs.clear();
    for (final t in liveTools) {
      t.logs.clear();
    }
    notifyListeners();
  }

  void resetAll() {
    _closeStream();
    _runningPollTimer?.cancel();
    _runningPollTimer = null;
    conversations = [];
    runningConvIds = {};
    activeConversation = null;
    messages = [];
    fileChanges = [];
    pagination = const MessagePagination();
    contextStatus = const ContextStatus();
    _resetLiveTurn();
    pendingAttachments.clear();
    notifyListeners();
  }

  void _resetLiveTurn() {
    isStreaming = false;
    liveText = '';
    liveReasoning = '';
    liveNotice = null;
    liveError = null;
    liveTools.clear();
    liveFiles.clear();
    liveSegments.clear();
    steeringQueue.clear();
    activeTerminalToolId = null;
  }

  void enqueueMessage(String text) {
    final clean = text.trim();
    if (clean.isEmpty) return;
    messageQueue.add(QueuedMessage(id: 'mq_${++_queueSeq}', content: clean));
    notifyListeners();
  }

  void updateQueuedMessage(String id, String nextContent) {
    final clean = nextContent.trim();
    if (clean.isEmpty) {
      removeQueuedMessage(id);
      return;
    }
    for (final q in messageQueue) {
      if (q.id == id) {
        q.content = clean;
        notifyListeners();
        return;
      }
    }
  }

  void removeQueuedMessage(String id) {
    messageQueue.removeWhere((q) => q.id == id);
    notifyListeners();
  }

  Future<void> steerFromQueue(String id, {String target = 'auto'}) async {
    final idx = messageQueue.indexWhere((q) => q.id == id);
    if (idx < 0) return;
    final item = messageQueue[idx];
    await steer(item.content, target: target);
    messageQueue.removeAt(idx);
    notifyListeners();
  }

  void _recordLiveSegment(String type, {String? id, int? fileIndex}) {
    if (type == 'r' || type == 't') {
      if (liveSegments.any((s) => s.type == type)) return;
    } else if (type == 'tc' && id != null) {
      if (liveSegments.any((s) => s.type == 'tc' && s.id == id)) return;
    } else if (type == 'f' && fileIndex != null) {
      if (liveSegments.any((s) => s.type == 'f' && s.fileIndex == fileIndex)) return;
    }
    liveSegments.add(MessageSegment(type: type, id: id, fileIndex: fileIndex));
  }

  void _closeStream() {
    _chatSse?.close();
    _chatSse = null;
    _replaying = false;
  }

  void _scheduleNotify() {
    if (_replaying) return;
    if (_notifyThrottle != null) {
      _dirty = true;
      return;
    }
    notifyListeners();
    _notifyThrottle = Timer(const Duration(milliseconds: 35), () {
      _notifyThrottle = null;
      if (_dirty && !_disposed) {
        _dirty = false;
        notifyListeners();
      }
    });
  }

  Future<void> initAfterLogin() async {
    _runningPollTimer?.cancel();
    _runningPollTimer = Timer.periodic(const Duration(seconds: 8), (_) {
      if (!_disposed) refreshRunningChats();
    });

    final savedId = storage.lastConversationId;
    await Future.wait([
      refreshConversations(),
      refreshRunningChats(),
    ]);

    if (savedId != null && conversations.any((c) => c.id == savedId)) {
      await openConversation(savedId);
    } else if (conversations.isNotEmpty) {
      await openConversation(conversations.first.id);
    } else {
      await createNewChat();
    }
  }

  Future<void> refreshConversations() async {
    loadingList = true;
    notifyListeners();
    try {
      final rows = await api.listConversations();
      conversations = rows.map(Conversation.fromJson).toList();
      if (activeConversation != null) {
        final idx = conversations.indexWhere((c) => c.id == activeConversation!.id);
        if (idx >= 0) {
          activeConversation = conversations[idx];
        }
      }
    } finally {
      loadingList = false;
      notifyListeners();
    }
  }

  Future<void> refreshRunningChats() async {
    try {
      final runs = await api.listRunningChats();
      final next = runs
          .map((r) => (r['conversation_id'] as num?)?.toInt() ?? 0)
          .where((id) => id > 0)
          .toSet();
      final changed = next.length != runningConvIds.length ||
          !next.every(runningConvIds.contains);
      runningConvIds = next;
      if (changed) {
        notifyListeners();
        final activeId = activeConversation?.id;
        if (activeId != null && runningConvIds.contains(activeId) && !isStreaming) {
          await attachStream(activeId);
        }
      }
    } catch (_) {}
  }

  Future<void> openConversation(int id, {bool forceReload = false}) async {
    if (!forceReload && activeConversation?.id == id && messages.isNotEmpty) {
      return;
    }
    _closeStream();
    _resetLiveTurn();
    pendingAttachments.clear();
    messageQueue.clear();
    loadingChat = true;
    notifyListeners();

    try {
      final data = await api.getConversation(id, limitTurns: 25, includeChanges: true);
      activeConversation = Conversation.fromJson(data);
      final rawMsgs = data['messages'] as List? ?? const [];
      messages = rawMsgs
          .whereType<Map>()
          .map((m) => ChatMessage.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      final rawChanges = data['file_changes'] as List? ?? const [];
      fileChanges = rawChanges
          .whereType<Map>()
          .map((m) => FileChangeSummary.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      if (data['pagination'] is Map) {
        pagination = MessagePagination.fromJson(
          Map<String, dynamic>.from(data['pagination'] as Map),
        );
      } else {
        pagination = const MessagePagination();
      }
      if (data['context'] is Map) {
        contextStatus = ContextStatus.fromJson(
          Map<String, dynamic>.from(data['context'] as Map),
        );
      }
      await storage.setLastConversationId(id);
      loadingChat = false;
      notifyListeners();

      if (runningConvIds.contains(id)) {
        await attachStream(id);
      } else {
        // Also check once in case a run started from another device/tab
        await refreshRunningChats();
      }
    } catch (e) {
      loadingChat = false;
      notifyListeners();
      rethrow;
    }
  }

  Future<void> loadEarlierMessages({bool all = false}) async {
    final conv = activeConversation;
    final earliest = pagination.earliestId;
    if (conv == null || earliest == null || loadingEarlier || !pagination.hasMore) return;
    loadingEarlier = true;
    notifyListeners();
    try {
      final data = await api.getEarlierMessages(conv.id, beforeId: earliest, limitTurns: 12, all: all);
      final rawMsgs = data['messages'] as List? ?? const [];
      final older = rawMsgs
          .whereType<Map>()
          .map((m) => ChatMessage.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      final existingIds = messages.map((m) => m.id).toSet();
      final toPrepend = older.where((m) => !existingIds.contains(m.id)).toList();
      messages = [...toPrepend, ...messages];

      final rawChanges = data['file_changes'] as List? ?? const [];
      final olderChanges = rawChanges
          .whereType<Map>()
          .map((m) => FileChangeSummary.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      final changeIds = fileChanges.map((c) => c.id).toSet();
      fileChanges = [
        ...olderChanges.where((c) => !changeIds.contains(c.id)),
        ...fileChanges,
      ];

      if (data['pagination'] is Map) {
        pagination = MessagePagination.fromJson(
          Map<String, dynamic>.from(data['pagination'] as Map),
        );
      }
    } finally {
      loadingEarlier = false;
      notifyListeners();
    }
  }

  Future<Conversation> createNewChat({int? parentId, String? title}) async {
    final payload = <String, dynamic>{
      'parent_id': ?parentId,
      if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
    };
    final created = Conversation.fromJson(await api.createConversation(payload));
    conversations.insert(0, created);
    _closeStream();
    _resetLiveTurn();
    pendingAttachments.clear();
    activeConversation = created;
    messages = [];
    fileChanges = [];
    pagination = const MessagePagination();
    contextStatus = const ContextStatus();
    await storage.setLastConversationId(created.id);
    notifyListeners();
    return created;
  }

  Future<void> patchActiveConversation(Map<String, dynamic> patch) async {
    final conv = activeConversation;
    if (conv == null) return;
    final updated = Conversation.fromJson(await api.patchConversation(conv.id, patch));
    activeConversation = updated;
    final idx = conversations.indexWhere((c) => c.id == updated.id);
    if (idx >= 0) {
      conversations[idx] = conversations[idx].copyWith(
        title: updated.title,
        promptId: updated.promptId,
        promptName: updated.promptName,
        model: updated.model,
        workdir: updated.workdir,
        approvalMode: updated.approvalMode,
        fileAccess: updated.fileAccess,
        shellAccess: updated.shellAccess,
        filesEnabled: updated.filesEnabled,
        shellEnabled: updated.shellEnabled,
        pythonEnabled: updated.pythonEnabled,
        pythonEnvMode: updated.pythonEnvMode,
        mcpDisabled: updated.mcpDisabled,
        mcpEnabled: updated.mcpEnabled,
        reasoningEffort: updated.reasoningEffort,
        pinned: updated.pinned,
        updatedAt: updated.updatedAt,
      );
    }
    notifyListeners();
  }

  Future<void> togglePin(Conversation conv) async {
    final updated = Conversation.fromJson(
      await api.patchConversation(conv.id, {'pinned': !conv.pinned}),
    );
    if (activeConversation?.id == conv.id) {
      activeConversation = updated;
    }
    await refreshConversations();
  }

  Future<void> renameConversation(int id, String title) async {
    final clean = title.trim();
    if (clean.isEmpty) return;
    final updated = Conversation.fromJson(
      await api.patchConversation(id, {'title': clean}),
    );
    if (activeConversation?.id == id) {
      activeConversation = updated;
    }
    await refreshConversations();
  }

  Future<void> generateAiTitle(int id) async {
    final updated = Conversation.fromJson(await api.generateTitle(id));
    if (activeConversation?.id == id) {
      activeConversation = updated;
    }
    await refreshConversations();
  }

  Future<void> deleteConversation(int id) async {
    await api.deleteConversation(id);
    conversations.removeWhere((c) => c.id == id || c.parentId == id);
    if (activeConversation?.id == id) {
      if (conversations.isNotEmpty) {
        await openConversation(conversations.first.id, forceReload: true);
      } else {
        await createNewChat();
      }
    } else {
      notifyListeners();
    }
  }

  Future<void> sendMessage({
    String text = '',
    bool regenerate = false,
    bool cont = false,
  }) async {
    var conv = activeConversation;
    conv ??= await createNewChat();

    String? imageUrl;
    final attachedFiles = <Map<String, dynamic>>[];

    if (!regenerate && !cont) {
      for (final a in pendingAttachments) {
        if (a.imageUrl != null && imageUrl == null) {
          imageUrl = a.imageUrl;
        } else if (a.serverPath != null) {
          attachedFiles.add({'path': a.serverPath});
        }
      }
    }

    final payload = <String, dynamic>{
      'conversation_id': conv.id,
      'use_tools': useTools,
      if (!regenerate && !cont) 'content': text.trim(),
      'image_url': ?imageUrl,
      if (attachedFiles.isNotEmpty) 'files': attachedFiles,
      if (regenerate) 'regenerate': true,
      if (cont) 'continue': true,
    };

    final ack = await api.sendChat(payload);

    if (!regenerate && !cont) {
      pendingAttachments.clear();
      if (ack['user_message'] is Map) {
        final um = ChatMessage.fromJson(
          Map<String, dynamic>.from(ack['user_message'] as Map),
        );
        messages.add(um);
      }
    } else if (regenerate) {
      if (messages.isNotEmpty && messages.last.role == 'assistant') {
        messages.removeLast();
      }
    }

    if (ack['title'] != null || ack['workdir'] != null) {
      activeConversation = conv.copyWith(
        title: ack['title']?.toString() ?? conv.title,
        workdir: ack['workdir']?.toString() ?? conv.workdir,
      );
    }

    runningConvIds.add(conv.id);
    _resetLiveTurn();
    isStreaming = true;
    notifyListeners();

    await attachStream(conv.id);
    unawaited(refreshConversations());
  }

  Future<void> attachStream(int convId, {bool resynced = false}) async {
    _closeStream();
    _lastEventId = 0;
    final sinceMsgId = messages.isNotEmpty ? messages.last.id : 0;

    try {
      isStreaming = true;
      _replaying = true;
      notifyListeners();

      _chatSse = await api.openSse(
        '/api/chat/stream',
        query: {
          'conversation_id': convId,
          if (_lastEventId > 0) 'last_event_id': _lastEventId,
          if (sinceMsgId > 0) 'since_msg_id': sinceMsgId,
          if (resynced) 'resynced': '1',
        },
        onEvent: (ev) => _handleChatEvent(convId, ev),
        onError: (err) {
          _replaying = false;
          if (activeConversation?.id == convId && isStreaming) {
            liveNotice = 'Connection interrupted — reconnecting…';
            notifyListeners();
            Future.delayed(const Duration(seconds: 2), () {
              if (!_disposed && activeConversation?.id == convId && isStreaming) {
                attachStream(convId, resynced: true);
              }
            });
          }
        },
        onDone: () {
          _replaying = false;
        },
      );
    } catch (e) {
      _replaying = false;
      isStreaming = false;
      liveError = e.toString();
      notifyListeners();
    }
  }

  void _handleChatEvent(int convId, SseEvent ev) {
    if (activeConversation?.id != convId) return;

    final parsedId = int.tryParse(ev.id ?? '');
    if (ev.event != 'replay_end' && ev.event != 'idle' && ev.event != 'resync' && ev.event != 'hello') {
      if (parsedId != null) {
        if (parsedId <= _lastEventId) return;
        _lastEventId = parsedId;
      }
    }

    final j = ev.json;

    switch (ev.event) {
      case 'hello':
        _replaying = true;
        break;
      case 'replay_end':
        _replaying = false;
        notifyListeners();
        break;
      case 'idle':
        _replaying = false;
        isStreaming = false;
        runningConvIds.remove(convId);
        _closeStream();
        notifyListeners();
        break;
      case 'resync':
        _replaying = false;
        _closeStream();
        openConversation(convId, forceReload: true);
        break;
      case 'delta':
        liveNotice = null;
        liveText += (j['text'] ?? '').toString();
        _recordLiveSegment('t');
        _scheduleNotify();
        break;
      case 'reasoning':
        liveNotice = null;
        liveReasoning += (j['text'] ?? '').toString();
        _recordLiveSegment('r');
        _scheduleNotify();
        break;
      case 'notice':
        liveNotice = (j['message'] ?? '').toString();
        _scheduleNotify();
        break;
      case 'tool_generating':
        final id = (j['id'] ?? '').toString();
        final name = (j['name'] ?? '').toString();
        final chars = (j['args_chars'] as num?)?.toInt() ?? 0;
        final t = _findOrAddLiveTool(id, name);
        t.argsChars = chars;
        if (t.status != 'running') t.status = 'generating';
        _recordLiveSegment('tc', id: t.id);
        _scheduleNotify();
        break;
      case 'tool_call':
        final id = (j['id'] ?? '').toString();
        final name = (j['name'] ?? '').toString();
        final args = j['arguments'];
        final t = _findOrAddLiveTool(id, name);
        t.rawArguments = args is String ? args : jsonEncode(args ?? {});
        t.status = 'running';
        t.startedAt = DateTime.now();
        activeTerminalToolId = id;
        _recordLiveSegment('tc', id: t.id);
        if (!t.isVideoGenTool && sharedTerminalLogs.isNotEmpty) {
          final now = DateTime.now();
          final hh = now.hour.toString().padLeft(2, '0');
          final mm = now.minute.toString().padLeft(2, '0');
          final ss = now.second.toString().padLeft(2, '0');
          _appendSharedLog('─── [$hh:$mm:$ss] $name ───');
        }
        _scheduleNotify();
        break;
      case 'tool_progress':
        final id = (j['id'] ?? '').toString();
        final name = (j['tool'] ?? j['name'] ?? '').toString();
        final t = _findOrAddLiveTool(id, name);
        if (j['progress'] is num) t.progress = (j['progress'] as num).toDouble();
        if (j['stage'] != null) t.stage = j['stage'].toString();
        if (j['status'] != null) t.statusText = j['status'].toString();
        if (j['message'] != null && t.statusText == null) {
          t.statusText = j['message'].toString();
        }
        if (j['phase'] != null) t.phase = j['phase'].toString();
        if (j['pause_mode'] != null) t.pauseMode = j['pause_mode'].toString();
        if (j['pause_state'] != null) t.pauseState = j['pause_state'].toString();
        if (j['eta_ms'] is num) t.etaMs = (j['eta_ms'] as num).toInt();

        if (j['prompts'] is List) {
          final rawPrompts = j['prompts'] as List;
          t.prompts = [
            for (var i = 0; i < rawPrompts.length; i++)
              if (rawPrompts[i] is Map)
                PromptEntry.fromJson(Map<String, dynamic>.from(rawPrompts[i] as Map), i),
          ];
        }
        if (j['prompt_meta'] is Map) {
          t.promptMeta = Map<String, dynamic>.from(j['prompt_meta'] as Map);
        }
        final rawLogs = j['logs'];
        if (rawLogs is List && rawLogs.isNotEmpty) {
          for (final l in rawLogs) {
            final line = l.toString();
            t.logs.add(line);
            _appendSharedLog(line);
          }
          if (t.logs.length > _maxTerminalLogs) {
            t.logs.removeRange(0, t.logs.length - _maxTerminalLogs);
          }
        }
        activeTerminalToolId = id;
        _scheduleNotify();
        break;
      case 'subagent_thought':
        final id = (j['call_id'] ?? '').toString();
        if (id.isNotEmpty) {
          final t = _findOrAddLiveTool(id, 'subagent');
          t.subagentThought += (j['text'] ?? '').toString();
          _scheduleNotify();
        }
        break;
      case 'tool_result':
        final id = (j['id'] ?? '').toString();
        final name = (j['name'] ?? '').toString();
        final t = _findOrAddLiveTool(id, name);
        t.result = (j['result'] ?? '').toString();
        t.durationMs = (j['duration_ms'] as num?)?.toInt();
        t.status = j['cancelled'] == true ? 'cancelled' : 'done';
        t.phase = t.status;
        _scheduleNotify();
        break;
      case 'tool_cancelled':
        final id = (j['id'] ?? '').toString();
        final t = _findOrAddLiveTool(id, (j['name'] ?? '').toString());
        t.status = 'cancelled';
        t.phase = 'cancelled';
        t.durationMs = (j['duration_ms'] as num?)?.toInt();
        _scheduleNotify();
        break;
      case 'tool_denied':
        final id = (j['id'] ?? '').toString();
        final t = _findOrAddLiveTool(id, (j['name'] ?? '').toString());
        t.status = 'denied';
        t.result = (j['reason'] ?? 'Denied by user').toString();
        _scheduleNotify();
        break;
      case 'tool_unavailable':
        final id = (j['id'] ?? '').toString();
        final t = _findOrAddLiveTool(id, (j['name'] ?? '').toString());
        t.status = 'unavailable';
        _scheduleNotify();
        break;
      case 'file_created':
        final f = MessageFile.fromJson(j);
        if (f.path.isNotEmpty && !liveFiles.any((e) => e.path == f.path)) {
          liveFiles.add(f);
          _recordLiveSegment('f', fileIndex: liveFiles.length - 1);
          _scheduleNotify();
        }
        break;
      case 'steer_queued':
        final content = (j['content'] ?? '').toString();
        if (content.isNotEmpty) {
          steeringQueue.add(content);
          _scheduleNotify();
        }
        break;
      case 'steer_applied':
        final content = (j['content'] ?? '').toString();
        steeringQueue.remove(content);
        liveNotice = 'Steering applied';
        _scheduleNotify();
        break;
      case 'title':
        final nextTitle = j['title']?.toString();
        final nextWorkdir = j['workdir']?.toString();
        if (activeConversation != null) {
          activeConversation = activeConversation!.copyWith(
            title: nextTitle ?? activeConversation!.title,
            workdir: nextWorkdir ?? activeConversation!.workdir,
          );
          unawaited(refreshConversations());
          _scheduleNotify();
        }
        break;
      case 'error':
        liveError = (j['message'] ?? 'Stream error').toString();
        _scheduleNotify();
        break;
      case 'done':
        _replaying = false;
        isStreaming = false;
        runningConvIds.remove(convId);
        _closeStream();
        // Reload persisted messages + file changes cleanly so DB IDs, stats, and diffs match 100%
        unawaited(_refreshAfterDone(convId));
        break;
    }
  }

  Future<void> _refreshAfterDone(int convId) async {
    try {
      final data = await api.getConversation(convId, limitTurns: 25, includeChanges: true);
      if (activeConversation?.id != convId) return;
      activeConversation = Conversation.fromJson(data);
      final rawMsgs = data['messages'] as List? ?? const [];
      messages = rawMsgs
          .whereType<Map>()
          .map((m) => ChatMessage.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      final rawChanges = data['file_changes'] as List? ?? const [];
      fileChanges = rawChanges
          .whereType<Map>()
          .map((m) => FileChangeSummary.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      if (data['context'] is Map) {
        contextStatus = ContextStatus.fromJson(
          Map<String, dynamic>.from(data['context'] as Map),
        );
      }
      _resetLiveTurn();
      notifyListeners();
      unawaited(refreshConversations());
      // Auto-send the next queued message if any
      if (messageQueue.isNotEmpty && activeConversation?.id == convId && !isStreaming) {
        final next = messageQueue.removeAt(0);
        notifyListeners();
        unawaited(sendMessage(text: next.content).catchError((_) {}));
      }
    } catch (_) {
      notifyListeners();
    }
  }

  LiveToolCall _findOrAddLiveTool(String id, String name) {
    final effectiveId = id.isNotEmpty ? id : 'tool_${liveTools.length}';
    for (final t in liveTools) {
      if (t.id == effectiveId) return t;
    }
    final created = LiveToolCall(
      id: effectiveId,
      name: name.isNotEmpty ? name : 'tool',
    );
    liveTools.add(created);
    return created;
  }

  void _appendSharedLog(String line) {
    sharedTerminalLogs.add(line);
    if (sharedTerminalLogs.length > _maxTerminalLogs) {
      sharedTerminalLogs.removeRange(0, sharedTerminalLogs.length - _maxTerminalLogs);
    }
  }

  Future<void> stopGeneration() async {
    final conv = activeConversation;
    if (conv == null) return;
    await api.stopChat(conv.id);
    liveNotice = 'Stopping…';
    notifyListeners();
  }

  Future<void> cancelTool(String callId) async {
    final conv = activeConversation;
    if (conv == null) return;
    await api.stopTool(conv.id, callId);
  }

  Future<void> steer(String content, {String target = 'auto'}) async {
    final conv = activeConversation;
    if (conv == null || content.trim().isEmpty) return;
    await api.steerChat(conv.id, content.trim(), target: target);
  }

  Future<Map<String, dynamic>> pauseVideoBatch(String mode, {String? callId}) async {
    final conv = activeConversation;
    if (conv == null) return {};
    return api.videoBatchPause(conv.id, callId: callId, mode: mode);
  }

  Future<void> deleteUserMessage(int messageId) async {
    final conv = activeConversation;
    if (conv == null) return;
    await api.truncateAfter(conv.id, messageId);
    await openConversation(conv.id, forceReload: true);
    unawaited(refreshConversations());
  }

  Future<void> regenerateFromUserMessage(int userMessageId) async {
    final conv = activeConversation;
    if (conv == null) return;
    // Truncate everything *after* this user message, then call chat with regenerate=true
    final idx = messages.indexWhere((m) => m.id == userMessageId);
    if (idx >= 0 && idx + 1 < messages.length) {
      await api.truncateAfter(conv.id, messages[idx + 1].id);
      messages.removeRange(idx + 1, messages.length);
      notifyListeners();
    }
    await sendMessage(regenerate: true);
  }

  Future<void> editAndResendUserMessage(int userMessageId, String newText) async {
    final conv = activeConversation;
    if (conv == null || newText.trim().isEmpty) return;
    await api.truncateAfter(conv.id, userMessageId);
    messages.removeWhere((m) => m.id >= userMessageId);
    notifyListeners();
    await sendMessage(text: newText.trim());
  }

  Future<Map<String, dynamic>> compactContext(String level) async {
    final conv = activeConversation;
    if (conv == null) return {};
    final res = await api.compactConversation(conv.id, level: level);
    if (res['context'] is Map) {
      contextStatus = ContextStatus.fromJson(
        Map<String, dynamic>.from(res['context'] as Map),
      );
      notifyListeners();
    }
    return res;
  }

  Future<void> revertFileChange(int changeId) async {
    final conv = activeConversation;
    if (conv == null) return;
    await api.revertFileChange(conv.id, changeId);
    final updated = await api.listFileChanges(conv.id);
    fileChanges = updated.map(FileChangeSummary.fromJson).toList();
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _closeStream();
    _notifyThrottle?.cancel();
    _runningPollTimer?.cancel();
    super.dispose();
  }
}
