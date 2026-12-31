import 'dart:async';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/feature_models.dart';
import '../state/app_controller.dart';
import 'files_screen.dart';

/// Full Antigravity IDE Control (Admin only):
/// Master/Detail mobile layout: Windows list -> Agent / History / Terminal + Changed Files Diff.
class IdeControlScreen extends StatefulWidget {
  const IdeControlScreen({super.key});

  @override
  State<IdeControlScreen> createState() => _IdeControlScreenState();
}

class _IdeControlScreenState extends State<IdeControlScreen> {
  List<IdeInstance> _instances = [];
  IdeInstance? _selected;
  bool _loadingList = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _loadInstances();
  }

  Future<void> _loadInstances({bool refresh = false}) async {
    setState(() {
      _loadingList = true;
      _error = null;
    });
    try {
      final res = await context.read<AppController>().api.listIdeInstances(refresh: refresh);
      final raw = res['instances'] as List? ?? const [];
      final list = raw
          .whereType<Map>()
          .map((m) => IdeInstance.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      if (!mounted) return;
      setState(() {
        _instances = list;
        _loadingList = false;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _loadingList = false;
        });
      }
    }
  }

  Future<void> _openWorkspace() async {
    final picked = await Navigator.push<List<String>>(
      context,
      MaterialPageRoute(builder: (_) => const ServerFsPickerScreen(pickDirectory: true)),
    );
    if (picked == null || picked.isEmpty || !mounted) return;
    final target = picked.first;
    try {
      await context.read<AppController>().api.openIdeWorkspace(target, newWindow: true);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Opening IDE for $target…')));
        await Future.delayed(const Duration(seconds: 2));
        _loadInstances(refresh: true);
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_selected != null) {
      return _IdeDetailView(
        instance: _selected!,
        onBack: () => setState(() => _selected = null),
        onClosed: () {
          setState(() => _selected = null);
          _loadInstances(refresh: true);
        },
      );
    }

    final c = context.rc;
    return Scaffold(
      appBar: AppBar(
        title: Text('Antigravity IDE (${_instances.length})'),
        actions: [
          IconButton(tooltip: 'Open folder in IDE', icon: const Icon(Icons.folder_open), onPressed: _openWorkspace),
          IconButton(tooltip: 'Refresh windows', icon: const Icon(Icons.refresh), onPressed: () => _loadInstances(refresh: true)),
        ],
      ),
      body: _loadingList
          ? const Center(child: CircularProgressIndicator())
          : _error != null
              ? Center(child: Padding(padding: const EdgeInsets.all(20), child: Text(_error!, style: TextStyle(color: c.danger))))
              : _instances.isEmpty
                  ? Center(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text('No open Antigravity IDE windows.', style: TextStyle(color: c.muted)),
                          const SizedBox(height: 12),
                          FilledButton.icon(
                            onPressed: _openWorkspace,
                            icon: const Icon(Icons.folder_open, size: 18),
                            label: const Text('Open Folder in IDE'),
                          ),
                        ],
                      ),
                    )
                  : ListView.separated(
                      padding: const EdgeInsets.all(12),
                      itemCount: _instances.length,
                      separatorBuilder: (_, _) => const SizedBox(height: 8),
                      itemBuilder: (context, idx) {
                        final inst = _instances[idx];
                        return ListTile(
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(12),
                            side: BorderSide(color: inst.focused ? c.accent : c.border),
                          ),
                          tileColor: c.surfaceAlt,
                          leading: Icon(Icons.rocket_launch_outlined, color: c.accent),
                          title: Text(inst.workspace, style: TextStyle(fontWeight: FontWeight.w600, color: c.text)),
                          subtitle: Text(
                            inst.folder ?? inst.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 11.5, color: c.muted),
                          ),
                          trailing: const Icon(Icons.chevron_right),
                          onTap: () => setState(() => _selected = inst),
                        );
                      },
                    ),
    );
  }
}

class _IdeDetailView extends StatefulWidget {
  final IdeInstance instance;
  final VoidCallback onBack;
  final VoidCallback onClosed;

  const _IdeDetailView({
    required this.instance,
    required this.onBack,
    required this.onClosed,
  });

  @override
  State<_IdeDetailView> createState() => _IdeDetailViewState();
}

class _IdeDetailViewState extends State<_IdeDetailView> with SingleTickerProviderStateMixin {
  late TabController _tabs;
  Map<String, dynamic>? _state;
  bool _loadingState = true;
  bool _autoSync = true;
  Timer? _syncTimer;

  final _msgCtrl = TextEditingController();
  bool _sending = false;

  // History tab
  final _histSearchCtrl = TextEditingController();
  List<Map<String, dynamic>> _history = [];
  bool _loadingHist = false;
  bool _histWorkspaceOnly = false;
  int _histMore = 0;

  // Terminal tab
  final _cmdCtrl = TextEditingController();
  final List<String> _termLogs = [];
  bool _runningCmd = false;
  String _termCwd = '';

  @override
  void initState() {
    super.initState();
    _tabs = TabController(length: 3, vsync: this);
    _termCwd = widget.instance.folder ?? '';
    _refreshState();
    _syncTimer = Timer.periodic(const Duration(seconds: 3), (_) {
      if (mounted && _autoSync && _tabs.index == 0) {
        _refreshState(silent: true);
      }
    });
  }

  @override
  void dispose() {
    _syncTimer?.cancel();
    _tabs.dispose();
    _msgCtrl.dispose();
    _histSearchCtrl.dispose();
    _cmdCtrl.dispose();
    super.dispose();
  }

  Future<void> _refreshState({bool silent = false}) async {
    if (!silent) setState(() => _loadingState = true);
    try {
      final st = await context.read<AppController>().api.getIdeState(widget.instance.hwnd);
      if (mounted) {
        setState(() {
          _state = st;
          _loadingState = false;
        });
      }
    } catch (e) {
      if (mounted && !silent) {
        setState(() => _loadingState = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _loadHistory({int more = 0}) async {
    setState(() {
      _loadingHist = true;
      _histMore = more;
    });
    try {
      final res = await context.read<AppController>().api.listIdeHistory(
            widget.instance.hwnd,
            query: _histSearchCtrl.text.trim(),
            more: more,
          );
      final raw = res['items'] ?? res['conversations'] ?? res['history'] ?? const [];
      if (mounted) {
        setState(() {
          _history = raw is List
              ? raw.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList()
              : [];
          _loadingHist = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() => _loadingHist = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _sendAgentMessage({bool newChatFirst = false}) async {
    final text = _msgCtrl.text.trim();
    if (text.isEmpty && !newChatFirst) return;
    setState(() => _sending = true);
    try {
      final api = context.read<AppController>().api;
      if (newChatFirst) {
        await api.createIdeConversation(widget.instance.hwnd, initialMessage: text);
      } else {
        await api.sendIdeMessage(widget.instance.hwnd, text);
      }
      _msgCtrl.clear();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(newChatFirst ? 'Started new IDE chat' : 'Sent to IDE agent')),
        );
      }
      await Future.delayed(const Duration(seconds: 1));
      await _refreshState();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _browseTerminalCwd() async {
    final picked = await Navigator.push<List<String>>(
      context,
      MaterialPageRoute(
        builder: (_) => ServerFsPickerScreen(pickDirectory: true, initialPath: _termCwd),
      ),
    );
    if (picked == null || picked.isEmpty || !mounted) return;
    final nextDir = picked.first;
    try {
      await context.read<AppController>().api.cdIdeTerminal(widget.instance.hwnd, nextDir);
      setState(() {
        _termCwd = nextDir;
        _termLogs.add('cd "$nextDir"');
      });
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _runTerminalCmd() async {
    final cmd = _cmdCtrl.text.trim();
    if (cmd.isEmpty) return;
    _cmdCtrl.clear();
    setState(() {
      _runningCmd = true;
      _termLogs.add('PS ${_termCwd.isEmpty ? "." : _termCwd}> $cmd');
    });
    try {
      final res = await context.read<AppController>().api.runIdeTerminal(
            widget.instance.hwnd,
            cmd,
            cwd: _termCwd,
          );
      final out = (res['output'] ?? res['stdout'] ?? '').toString();
      final err = (res['stderr'] ?? '').toString();
      if (res['cwd'] != null) _termCwd = res['cwd'].toString();
      if (mounted) {
        setState(() {
          if (out.isNotEmpty) _termLogs.add(out);
          if (err.isNotEmpty) _termLogs.add(err);
          _runningCmd = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _termLogs.add('ERROR: $e');
          _runningCmd = false;
        });
      }
    }
  }

  Future<void> _showChangedFiles() async {
    try {
      final api = context.read<AppController>().api;
      final res = await api.getIdeChangedFiles(widget.instance.hwnd, expand: true);
      final raw = res['files'] as List? ?? const [];
      final files = raw
          .whereType<Map>()
          .map((m) => IdeChangedFile.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      if (!mounted) return;
      showModalBottomSheet(
        context: context,
        isScrollControlled: true,
        builder: (ctx) => _IdeChangedFilesSheet(files: files),
      );
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final api = context.read<AppController>().api;
    final statusStr = (_state?['status'] ?? _state?['agentStatus'] ?? 'Idle').toString();
    final modelStr = (_state?['model'] ?? '').toString();
    final permStr = (_state?['mode'] ?? _state?['permissionMode'] ?? '').toString();
    final activeTitle = (_state?['conversationTitle'] ?? _state?['activeConversation'] ?? '').toString();
    final transcript = (_state?['transcript'] ?? _state?['text'] ?? '').toString();
    final changedCount = (_state?['changedFilesCount'] as num?)?.toInt();

    final visibleHist = _histWorkspaceOnly
        ? _history.where((h) {
            final ws = (h['workspace'] ?? h['folder'] ?? h['title'] ?? '').toString().toLowerCase();
            return ws.contains(widget.instance.workspace.toLowerCase());
          }).toList()
        : _history;

    return Scaffold(
      appBar: AppBar(
        leading: IconButton(icon: const Icon(Icons.arrow_back), onPressed: widget.onBack),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(widget.instance.workspace, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15)),
            Text(
              [statusStr, if (modelStr.isNotEmpty) modelStr, if (permStr.isNotEmpty) permStr].join(' · '),
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 10.5, color: c.accent),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: 'Changed files',
            icon: Badge(
              isLabelVisible: (changedCount ?? 0) > 0,
              label: Text('${changedCount ?? 0}'),
              child: const Icon(Icons.difference_outlined, size: 20),
            ),
            onPressed: _showChangedFiles,
          ),
          IconButton(
            tooltip: 'Focus window on PC',
            icon: const Icon(Icons.open_in_new, size: 20),
            onPressed: () => api.focusIdeWindow(widget.instance.hwnd),
          ),
          IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh, size: 20), onPressed: () => _refreshState()),
          PopupMenuButton<String>(
            onSelected: (v) async {
              if (v == 'new') {
                await api.createIdeConversation(widget.instance.hwnd);
                _refreshState();
              } else if (v == 'cancel') {
                await api.cancelIdeTurn(widget.instance.hwnd);
                _refreshState();
              } else if (v == 'close') {
                await api.closeIdeWindow(widget.instance.hwnd);
                widget.onClosed();
              }
            },
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'new', child: Text('New IDE Conversation')),
              PopupMenuItem(value: 'cancel', child: Text('Cancel IDE Turn')),
              PopupMenuItem(value: 'close', child: Text('Close IDE Window')),
            ],
          ),
        ],
        bottom: TabBar(
          controller: _tabs,
          onTap: (idx) {
            if (idx == 1 && _history.isEmpty) _loadHistory();
          },
          tabs: const [
            Tab(text: 'Agent'),
            Tab(text: 'History'),
            Tab(text: 'Terminal'),
          ],
        ),
      ),
      body: TabBarView(
        controller: _tabs,
        children: [
          // Tab 1: Agent
          Column(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                color: c.surfaceAlt,
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        activeTitle.isEmpty ? 'Active Agent Conversation' : activeTitle,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: c.text),
                      ),
                    ),
                    Text('Auto-sync', style: TextStyle(fontSize: 11, color: c.muted)),
                    Switch(
                      value: _autoSync,
                      onChanged: (v) => setState(() => _autoSync = v),
                      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                  ],
                ),
              ),
              Expanded(
                child: _loadingState
                    ? const Center(child: CircularProgressIndicator())
                    : SingleChildScrollView(
                        padding: const EdgeInsets.all(12),
                        child: SelectableText(
                          transcript.isEmpty ? 'No agent transcript captured yet.' : transcript,
                          style: TextStyle(fontSize: 13, color: c.text, height: 1.45),
                        ),
                      ),
              ),
              SafeArea(
                top: false,
                child: Padding(
                  padding: const EdgeInsets.all(10),
                  child: Column(
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: _msgCtrl,
                              minLines: 1,
                              maxLines: 4,
                              decoration: const InputDecoration(hintText: 'Message Antigravity IDE agent…'),
                            ),
                          ),
                          const SizedBox(width: 6),
                          IconButton.filledTonal(
                            tooltip: 'New Chat & Send',
                            onPressed: _sending ? null : () => _sendAgentMessage(newChatFirst: true),
                            icon: const Icon(Icons.add_comment_outlined, size: 19),
                          ),
                          const SizedBox(width: 4),
                          IconButton.filled(
                            tooltip: 'Send to IDE',
                            onPressed: _sending ? null : () => _sendAgentMessage(),
                            icon: _sending
                                ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                                : const Icon(Icons.send, size: 19),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),

          // Tab 2: History
          Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(10, 8, 10, 4),
                child: Column(
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            controller: _histSearchCtrl,
                            decoration: const InputDecoration(hintText: 'Search old IDE chats…', isDense: true),
                            onSubmitted: (_) => _loadHistory(),
                          ),
                        ),
                        const SizedBox(width: 6),
                        IconButton(icon: const Icon(Icons.search), onPressed: () => _loadHistory()),
                      ],
                    ),
                    Row(
                      children: [
                        FilterChip(
                          selected: _histWorkspaceOnly,
                          label: const Text('This workspace only', style: TextStyle(fontSize: 11)),
                          onSelected: (v) => setState(() => _histWorkspaceOnly = v),
                          visualDensity: VisualDensity.compact,
                        ),
                        const Spacer(),
                        Text('${visibleHist.length} chats', style: TextStyle(fontSize: 11, color: c.muted)),
                      ],
                    ),
                  ],
                ),
              ),
              Expanded(
                child: _loadingHist
                    ? const Center(child: CircularProgressIndicator())
                    : ListView.separated(
                        itemCount: visibleHist.length + (visibleHist.isNotEmpty ? 1 : 0),
                        separatorBuilder: (_, _) => Divider(height: 1, color: c.border.withValues(alpha: 0.4)),
                        itemBuilder: (context, idx) {
                          if (idx == visibleHist.length) {
                            return Center(
                              child: TextButton(
                                onPressed: () => _loadHistory(more: _histMore + 1),
                                child: const Text('Show more…'),
                              ),
                            );
                          }
                          final item = visibleHist[idx];
                          final title = (item['title'] ?? item['name'] ?? 'Conversation ${idx + 1}').toString();
                          return ListTile(
                            dense: true,
                            title: Text(title, maxLines: 2, overflow: TextOverflow.ellipsis),
                            onTap: () async {
                              await api.selectIdeConversation(widget.instance.hwnd, title: title, index: idx);
                              _tabs.animateTo(0);
                              _refreshState();
                            },
                          );
                        },
                      ),
              ),
            ],
          ),

          // Tab 3: Terminal
          Column(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                color: c.surfaceAlt,
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        'PS ${_termCwd.isEmpty ? "." : _termCwd}>',
                        style: TextStyle(fontFamily: 'monospace', fontSize: 11, color: c.muted),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      tooltip: 'Browse & cd',
                      icon: const Icon(Icons.folder_open, size: 17),
                      onPressed: _browseTerminalCwd,
                      visualDensity: VisualDensity.compact,
                    ),
                    IconButton(
                      tooltip: 'New terminal tab',
                      icon: const Icon(Icons.add_box_outlined, size: 17),
                      onPressed: () => api.newIdeTerminal(widget.instance.hwnd, cwd: _termCwd),
                      visualDensity: VisualDensity.compact,
                    ),
                    TextButton(
                      onPressed: () => api.interruptIdeTerminal(widget.instance.hwnd),
                      style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                      child: Text('Ctrl+C', style: TextStyle(fontSize: 11, color: c.warning)),
                    ),
                    TextButton(
                      onPressed: () => setState(() => _termLogs.clear()),
                      style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                      child: const Text('Clear', style: TextStyle(fontSize: 11)),
                    ),
                  ],
                ),
              ),
              Expanded(
                child: Container(
                  width: double.infinity,
                  color: c.codeBg,
                  child: ListView.builder(
                    padding: const EdgeInsets.all(10),
                    itemCount: _termLogs.length,
                    itemBuilder: (_, idx) => SelectableText(
                      _termLogs[idx],
                      style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text, height: 1.35),
                    ),
                  ),
                ),
              ),
              SafeArea(
                top: false,
                child: Padding(
                  padding: const EdgeInsets.all(10),
                  child: Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _cmdCtrl,
                          style: const TextStyle(fontFamily: 'monospace', fontSize: 13),
                          decoration: const InputDecoration(hintText: 'Run command via Antigravity IDE terminal…', isDense: true),
                          onSubmitted: (_) => _runTerminalCmd(),
                        ),
                      ),
                      const SizedBox(width: 8),
                      IconButton.filled(
                        onPressed: _runningCmd ? null : _runTerminalCmd,
                        icon: _runningCmd
                            ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                            : const Icon(Icons.play_arrow),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _IdeChangedFilesSheet extends StatefulWidget {
  final List<IdeChangedFile> files;
  const _IdeChangedFilesSheet({required this.files});

  @override
  State<_IdeChangedFilesSheet> createState() => _IdeChangedFilesSheetState();
}

class _IdeChangedFilesSheetState extends State<_IdeChangedFilesSheet> {
  String _filter = '';
  String? _selectedDiff;
  String? _selectedName;
  bool _loadingDiff = false;

  Future<void> _loadDiff(IdeChangedFile f) async {
    setState(() {
      _loadingDiff = true;
      _selectedName = f.name;
    });
    try {
      final res = await context.read<AppController>().api.getIdeFileDiff(f.path);
      if (mounted) {
        setState(() {
          _selectedDiff = (res['diff'] ?? res['patch'] ?? 'No diff output').toString();
          _loadingDiff = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _selectedDiff = 'Error: $e';
          _loadingDiff = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final q = _filter.trim().toLowerCase();
    final list = q.isEmpty
        ? widget.files
        : widget.files.where((f) => f.name.toLowerCase().contains(q) || f.path.toLowerCase().contains(q)).toList();

    return DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.85,
      builder: (ctx, sc) => Column(
        children: [
          ListTile(
            title: Text(_selectedName ?? 'Changed Files (${list.length})'),
            trailing: _selectedDiff != null
                ? TextButton(
                    onPressed: () => setState(() {
                      _selectedDiff = null;
                      _selectedName = null;
                    }),
                    child: const Text('Hide diff'),
                  )
                : null,
          ),
          if (_selectedDiff == null)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
              child: TextField(
                decoration: const InputDecoration(hintText: 'Filter changed files…', isDense: true),
                onChanged: (v) => setState(() => _filter = v),
              ),
            ),
          Expanded(
            child: _loadingDiff
                ? const Center(child: CircularProgressIndicator())
                : _selectedDiff != null
                    ? Container(
                        width: double.infinity,
                        color: c.codeBg,
                        child: SingleChildScrollView(
                          controller: sc,
                          padding: const EdgeInsets.all(10),
                          child: SelectableText(
                            _selectedDiff!,
                            style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text),
                          ),
                        ),
                      )
                    : ListView.builder(
                        controller: sc,
                        itemCount: list.length,
                        itemBuilder: (_, idx) {
                          final f = list[idx];
                          return ListTile(
                            dense: true,
                            title: Text(f.name),
                            subtitle: Text(f.path, style: TextStyle(fontSize: 11, color: c.muted)),
                            trailing: (f.added != null || f.removed != null)
                                ? Text(
                                    '+${f.added ?? 0} −${f.removed ?? 0}',
                                    style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: c.muted),
                                  )
                                : null,
                            onTap: () => _loadDiff(f),
                          );
                        },
                      ),
          ),
        ],
      ),
    );
  }
}
