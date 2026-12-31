import 'dart:convert';
import 'dart:io';
import 'package:file_picker/file_picker.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';
import '../widgets/app_drawer.dart';
import '../widgets/approval_question_dock.dart';
import '../widgets/chat_setup_panel.dart';
import '../widgets/command_palette.dart';
import '../widgets/message_widgets.dart';
import 'files_screen.dart';
import 'ide_control_screen.dart';
import 'memory_screen.dart';
import 'remote_desktop_screen.dart';
import 'settings_screen.dart';
import 'tasks_screen.dart';
import 'tool_terminal_screen.dart';

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  final _inputCtrl = TextEditingController();
  final _scrollCtrl = ScrollController();
  String _compactLevel = 'auto';
  bool _showScrollDown = false;
  bool _autoFollow = true;
  bool _sending = false;
  bool _compacting = false;

  @override
  void initState() {
    super.initState();
    _scrollCtrl.addListener(() {
      if (!_scrollCtrl.hasClients) return;
      final dist = _scrollCtrl.position.maxScrollExtent - _scrollCtrl.offset;
      _autoFollow = dist < 80;
      final want = dist > 260;
      if (want != _showScrollDown) setState(() => _showScrollDown = want);
    });
  }

  @override
  void dispose() {
    _inputCtrl.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _scrollToBottom({bool instant = false}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scrollCtrl.hasClients) return;
      final target = _scrollCtrl.position.maxScrollExtent;
      if (instant) {
        _scrollCtrl.jumpTo(target);
      } else {
        _scrollCtrl.animateTo(
          target,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
        );
      }
    });
  }

  Future<bool> _ensureLlmPreflight() async {
    final app = context.read<AppController>();
    try {
      final pre = await app.api.llmPreflight();
      final status = (pre['status'] ?? 'ready').toString();
      if (status == 'ready' || status == 'skipped' || status == 'no_script' || status == 'llm_starting') {
        return true;
      }
      if (status == 'none_running') {
        if (!app.isAdmin) return true;
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('Starting local LLM server…')),
          );
        }
        await app.api.ensureLlm();
        return true;
      }
      if (status == 'other_gufo_running') {
        if (!mounted) return false;
        final procs = pre['processes'] is List ? (pre['processes'] as List) : const [];
        final desc = procs.map((p) => p is Map ? (p['label'] ?? p['name'] ?? 'gufo') : p).join(', ');
        final force = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Another GPU server is running'),
            content: Text('Running: $desc\n\nStop it and start the LLM server?'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
              TextButton(
                onPressed: () {
                  Navigator.pop(ctx, false);
                  Navigator.push(context, MaterialPageRoute(builder: (_) => const ToolTerminalScreen(llmMode: true)));
                },
                child: const Text('View LLM Logs'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('Stop & Start LLM'),
              ),
            ],
          ),
        );
        if (force != true) return false;
        await app.api.ensureLlm(forceKillOthers: true);
        return true;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  Future<void> _sendOrQueue() async {
    final chat = context.read<ChatController>();
    final text = _inputCtrl.text.trim();
    if (chat.isStreaming) {
      if (text.isEmpty) return;
      _inputCtrl.clear();
      chat.enqueueMessage(text);
      return;
    }

    if (text.isEmpty && chat.pendingAttachments.isEmpty) return;
    if (_sending) return;

    setState(() => _sending = true);
    try {
      final ok = await _ensureLlmPreflight();
      if (!ok || !mounted) return;
      _inputCtrl.clear();
      _autoFollow = true;
      await chat.sendMessage(text: text);
      _scrollToBottom();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _openFiles() async {
    final conv = context.read<ChatController>().activeConversation;
    if (conv == null) return;
    await Navigator.push(
      context,
      MaterialPageRoute(builder: (_) => FilesScreen(conversationId: conv.id)),
    );
  }

  Future<void> _pickServerFolder() async {
    final conv = context.read<ChatController>().activeConversation;
    if (conv == null) return;
    final picked = await Navigator.push<List<String>>(
      context,
      MaterialPageRoute(
        builder: (_) => ServerFsPickerScreen(
          pickDirectory: true,
          initialPath: conv.workdir,
        ),
      ),
    );
    if (picked != null && picked.isNotEmpty && mounted) {
      try {
        await context.read<ChatController>().patchActiveConversation({'workdir': picked.first});
      } catch (e) {
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _uploadFromDevice() async {
    final chat = context.read<ChatController>();
    final conv = chat.activeConversation ?? await chat.createNewChat();
    final files = await FilePicker.pickFiles();
    if (files.isEmpty || !mounted) return;
    final api = context.read<AppController>().api;
    for (final f in files) {
      final bytes = await f.readAsBytes();
      try {
        final ext = f.name.toLowerCase();
        final isImg = ext.endsWith('.png') || ext.endsWith('.jpg') || ext.endsWith('.jpeg') || ext.endsWith('.webp');
        final rel = isImg ? 'uploaded/${f.name}' : f.name;
        final uploaded = await api.uploadConvFile(conv.id, rel, bytes);
        chat.addAttachment(
          PendingAttachment(
            name: f.name,
            serverPath: uploaded['path']?.toString() ?? rel,
            imageUrl: isImg && bytes.length <= 8 * 1024 * 1024
                ? 'data:image/${ext.endsWith('.png') ? 'png' : 'jpeg'};base64,${base64Encode(bytes)}'
                : null,
            isImage: isImg,
            size: bytes.length,
          ),
        );
      } catch (e) {
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Upload failed: $e')));
      }
    }
  }

  Future<void> _pickPhoto(ImageSource source) async {
    final chat = context.read<ChatController>();
    final api = context.read<AppController>().api;
    final conv = chat.activeConversation ?? await chat.createNewChat();
    final x = await ImagePicker().pickImage(source: source, imageQuality: 90);
    if (x == null || !mounted) return;
    final bytes = await File(x.path).readAsBytes();
    if (!mounted) return;
    try {
      final uploaded = await api.uploadConvFile(conv.id, 'uploaded/${x.name}', bytes);
      chat.addAttachment(
        PendingAttachment(
          name: x.name,
          serverPath: uploaded['path']?.toString(),
          imageUrl: 'data:image/jpeg;base64,${base64Encode(bytes)}',
          isImage: true,
          size: bytes.length,
        ),
      );
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _attachFromServerDisk() async {
    final chat = context.read<ChatController>();
    final conv = chat.activeConversation;
    if (conv == null) return;
    final pickedList = await Navigator.push<List<String>>(
      context,
      MaterialPageRoute(
        builder: (_) => ServerFsPickerScreen(pickDirectory: false, initialPath: conv.workdir),
      ),
    );
    if (pickedList == null || pickedList.isEmpty || !mounted) return;
    final api = context.read<AppController>().api;
    for (final picked in pickedList) {
      try {
        final res = await api.attachServerFile(conv.id, picked);
        final entry = res['entry'] as Map? ?? {};
        final isImg = res['kind'] == 'image';
        final b64 = (res['data_base64'] ?? '').toString();
        final mime = (res['mime'] ?? 'image/png').toString();
        chat.addAttachment(
          PendingAttachment(
            name: (entry['name'] ?? picked.split(RegExp(r'[/\\]')).last).toString(),
            serverPath: entry['path']?.toString() ?? picked,
            imageUrl: (isImg && b64.isNotEmpty) ? 'data:$mime;base64,$b64' : null,
            isImage: isImg,
          ),
        );
      } catch (e) {
        if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _attachImageUrl() async {
    final ctrl = TextEditingController();
    final url = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Attach image by URL'),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'https://… or data:image/…'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Attach')),
        ],
      ),
    );
    if (url != null && url.isNotEmpty && mounted) {
      context.read<ChatController>().addAttachment(
            PendingAttachment(name: 'Image URL', imageUrl: url, isImage: true),
          );
    }
  }

  void _openPlusSheet() {
    final chat = context.read<ChatController>();
    final app = context.read<AppController>();
    final hasMessages = chat.messages.isNotEmpty || chat.isStreaming;

    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      builder: (ctx) {
        return DraggableScrollableSheet(
          expand: false,
          initialChildSize: hasMessages ? 0.78 : 0.42,
          maxChildSize: 0.94,
          builder: (ctx, scrollCtrl) => ListView(
            controller: scrollCtrl,
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
            children: [
              Center(
                child: Container(
                  width: 36,
                  height: 4,
                  margin: const EdgeInsets.only(bottom: 12),
                  decoration: BoxDecoration(
                    color: ctx.rc.border,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              Text('Attach', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: ctx.rc.muted)),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  ActionChip(
                    avatar: const Icon(Icons.upload_file_outlined, size: 17),
                    label: const Text('Upload files'),
                    onPressed: () {
                      Navigator.pop(ctx);
                      _uploadFromDevice();
                    },
                  ),
                  ActionChip(
                    avatar: const Icon(Icons.photo_library_outlined, size: 17),
                    label: const Text('Gallery'),
                    onPressed: () {
                      Navigator.pop(ctx);
                      _pickPhoto(ImageSource.gallery);
                    },
                  ),
                  ActionChip(
                    avatar: const Icon(Icons.camera_alt_outlined, size: 17),
                    label: const Text('Camera'),
                    onPressed: () {
                      Navigator.pop(ctx);
                      _pickPhoto(ImageSource.camera);
                    },
                  ),
                  if (app.isAdmin)
                    ActionChip(
                      avatar: const Icon(Icons.computer, size: 17),
                      label: const Text('From server disk'),
                      onPressed: () {
                        Navigator.pop(ctx);
                        _attachFromServerDisk();
                      },
                    ),
                  ActionChip(
                    avatar: const Icon(Icons.link, size: 17),
                    label: const Text('Image URL'),
                    onPressed: () {
                      Navigator.pop(ctx);
                      _attachImageUrl();
                    },
                  ),
                ],
              ),
              if (hasMessages) ...[
                const Divider(height: 24),
                ChatSetupPanel(
                  inline: false,
                  onOpenFiles: () {
                    Navigator.pop(ctx);
                    _openFiles();
                  },
                  onPickServerFolder: () {
                    Navigator.pop(ctx);
                    _pickServerFolder();
                  },
                  onCreatePersona: () {
                    Navigator.pop(ctx);
                    Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen(initialTab: 3)));
                  },
                ),
              ],
            ],
          ),
        );
      },
    );
  }

  Future<void> _exportChat(String format) async {
    final conv = context.read<ChatController>().activeConversation;
    if (conv == null) return;
    try {
      final bytes = await context.read<AppController>().api.exportConversation(conv.id, format: format);
      final dir = await getTemporaryDirectory();
      final file = File('${dir.path}/chat-${conv.id}.$format');
      await file.writeAsBytes(bytes, flush: true);
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], text: conv.title));
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Export failed: $e')));
    }
  }

  Future<void> _runCompact() async {
    if (_compacting) return;
    setState(() => _compacting = true);
    try {
      final res = await context.read<ChatController>().compactContext(_compactLevel);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              res['compressed'] == true
                  ? 'Compacted: ${res['before_tokens']} → ${res['after_tokens']} tokens'
                  : 'Skipped: ${res['skipped'] ?? 'nothing to compact'}',
            ),
          ),
        );
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _compacting = false);
    }
  }

  Future<void> _editUserMessage(ChatMessage m) async {
    final ctrl = TextEditingController(text: m.content);
    final updated = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Edit & resend'),
        content: TextField(controller: ctrl, maxLines: 5, autofocus: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Send')),
        ],
      ),
    );
    if (updated != null && updated.isNotEmpty && mounted) {
      await context.read<ChatController>().editAndResendUserMessage(m.id, updated);
      _scrollToBottom();
    }
  }

  Future<void> _renameActiveChat(Conversation conv) async {
    final ctrl = TextEditingController(text: conv.title);
    final next = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Rename chat'),
        content: TextField(controller: ctrl, autofocus: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Save')),
        ],
      ),
    );
    if (next != null && next.isNotEmpty && mounted) {
      await context.read<ChatController>().renameConversation(conv.id, next);
    }
  }

  Future<void> _editQueuedItem(QueuedMessage q) async {
    final ctrl = TextEditingController(text: q.content);
    final next = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Edit queued message'),
        content: TextField(controller: ctrl, maxLines: 4, autofocus: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text('Save')),
        ],
      ),
    );
    if (next != null && mounted) {
      context.read<ChatController>().updateQueuedMessage(q.id, next);
    }
  }

  void _openPalette() {
    final app = context.read<AppController>();
    final chat = context.read<ChatController>();
    final conv = chat.activeConversation;
    showCommandPalette(
      context,
      actions: [
        PaletteAction(
          label: 'New chat',
          subtitle: 'Start a fresh conversation',
          icon: Icons.add_comment_outlined,
          onRun: () => chat.createNewChat(),
        ),
        if (conv != null)
          PaletteAction(
            label: 'New sub-chat',
            subtitle: 'Create a sub-chat inside "${conv.title}"',
            icon: Icons.subdirectory_arrow_right,
            onRun: () => chat.createNewChat(parentId: conv.id),
          ),
        if (conv != null)
          PaletteAction(
            label: 'Workspace Files',
            subtitle: conv.workdir,
            icon: Icons.folder_outlined,
            onRun: _openFiles,
          ),
        PaletteAction(
          label: 'Persistent Memory',
          subtitle: 'Manual & Auto text/visual memories',
          icon: Icons.psychology_outlined,
          onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => MemoryScreen(conversationId: conv?.id))),
        ),
        PaletteAction(
          label: 'Background Tasks',
          subtitle: 'Inspect or kill running processes',
          icon: Icons.bolt_outlined,
          onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => TasksScreen(conversationId: conv?.id))),
        ),
        if (app.isAdmin)
          PaletteAction(
            label: 'Remote Desktop & Screenshots',
            subtitle: 'Live view and control of unlocked PC',
            icon: Icons.desktop_windows_outlined,
            onRun: () => Navigator.push(
              context,
              MaterialPageRoute(builder: (_) => RemoteDesktopScreen(activeConversationId: conv?.id)),
            ),
          ),
        if (app.isAdmin)
          PaletteAction(
            label: 'Antigravity IDE Control',
            subtitle: 'Control open IDE windows, agent, and terminal',
            icon: Icons.rocket_launch_outlined,
            onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const IdeControlScreen())),
          ),
        PaletteAction(
          label: 'Tool / Video Terminal',
          subtitle: 'Live logs, prompts, and pause/resume controls',
          icon: Icons.terminal,
          onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => ToolTerminalScreen(conversationId: conv?.id))),
        ),
        PaletteAction(
          label: 'LLM Server Logs',
          subtitle: 'Live integrated LLM launcher logs',
          icon: Icons.dvr,
          onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const ToolTerminalScreen(llmMode: true))),
        ),
        PaletteAction(
          label: 'Switch Theme',
          subtitle: 'Cycle Dark / Light / System',
          icon: Icons.brightness_6_outlined,
          onRun: () => app.cycleThemeMode(),
        ),
        if (conv != null)
          PaletteAction(
            label: 'Export Markdown',
            subtitle: 'Download transcript as .md',
            icon: Icons.download_outlined,
            onRun: () => _exportChat('md'),
          ),
        PaletteAction(
          label: 'Settings',
          subtitle: 'Server, Model Scripts, MCP, Personas & Accounts',
          icon: Icons.settings_outlined,
          onRun: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen())),
        ),
      ],
    );
  }

  String _toolsSummary(AppController app, ChatController chat, Conversation? conv) {
    if (!chat.useTools || conv == null) return 'MCP off';
    var activeServers = 0;
    var activeTools = 0;
    for (final s in app.mcpServers) {
      bool on;
      if (s.name == 'files') {
        on = conv.filesEnabled;
      } else if (s.name == 'shell') {
        on = conv.shellEnabled;
      } else if (s.name == 'python') {
        on = conv.pythonEnabled;
      } else if (conv.mcpDisabled.contains(s.name)) {
        on = false;
      } else if (s.enabled) {
        on = true;
      } else {
        on = conv.mcpEnabled.contains(s.name);
      }
      if (on) {
        activeServers++;
        activeTools += s.tools.length;
      }
    }
    return '$activeTools tools · $activeServers MCP';
  }

  String _shortWorkdir(String raw) {
    final parts = raw.split(RegExp(r'[/\\]')).where((p) => p.isNotEmpty).toList();
    if (parts.length <= 2) return raw;
    return '…/${parts[parts.length - 2]}/${parts.last}';
  }

  String _fmtTokens(int n) {
    if (n >= 1000) return '${(n / 1000).toStringAsFixed(1)}k';
    return '$n';
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final chat = context.watch<ChatController>();
    final conv = chat.activeConversation;
    final c = context.rc;

    final items = buildTranscriptItems(
      chat.messages,
      chat.fileChanges,
      isStreaming: chat.isStreaming,
    );
    final isBlankChat = items.isEmpty && !chat.isStreaming && !chat.loadingChat;

    // Auto-follow bottom during live streaming
    if (chat.isStreaming && _autoFollow) {
      _scrollToBottom(instant: true);
    }

    Conversation? parentConv;
    if (conv?.parentId != null) {
      for (final item in chat.conversations) {
        if (item.id == conv!.parentId) {
          parentConv = item;
          break;
        }
      }
    }

    final ctx = chat.contextStatus;
    final modelName = (conv?.model ?? app.settings['model'] ?? '').toString();
    final subParts = <String>[
      if (modelName.isNotEmpty) modelName,
      if (conv?.promptName != null && conv!.promptName!.isNotEmpty) conv.promptName!,
      if (conv != null && conv.reasoningEffort != 'auto') 'think:${conv.reasoningEffort}',
    ];

    // Collect top-level turns for the quick-jump pill scroll rail
    final railIndices = <(int itemIndex, bool isUser)>[];
    for (var i = 0; i < items.length; i++) {
      final it = items[i];
      if (it is SingleMessageItem && !it.isStep) {
        railIndices.add((i, it.message.role == 'user'));
      }
    }

    return Scaffold(
      drawer: const AppDrawer(),
      appBar: AppBar(
        titleSpacing: 2,
        title: GestureDetector(
          onTap: conv != null ? () => _renameActiveChat(conv) : null,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (parentConv != null)
                GestureDetector(
                  onTap: () => chat.openConversation(parentConv!.id),
                  child: Text(
                    '← ${parentConv.title}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 10.5, color: c.accent, fontWeight: FontWeight.w500),
                  ),
                ),
              Text(
                conv?.title ?? 'RiSriGPT',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
              ),
              if (subParts.isNotEmpty)
                Text(
                  subParts.join(' · '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 10.5, color: c.muted),
                ),
            ],
          ),
        ),
        actions: [
          IconButton(
            tooltip: 'Command Palette & Search',
            icon: const Icon(Icons.search, size: 20),
            onPressed: _openPalette,
            visualDensity: VisualDensity.compact,
          ),
          IconButton(
            tooltip: 'Workspace Files',
            icon: const Icon(Icons.folder_outlined, size: 20),
            onPressed: conv != null ? _openFiles : null,
            visualDensity: VisualDensity.compact,
          ),
          IconButton(
            tooltip: 'Memory',
            icon: Badge(
              isLabelVisible: app.memoryCount > 0,
              label: Text('${app.memoryCount}'),
              child: const Icon(Icons.psychology_outlined, size: 20),
            ),
            onPressed: () {
              Navigator.push(
                context,
                MaterialPageRoute(builder: (_) => MemoryScreen(conversationId: conv?.id)),
              );
            },
            visualDensity: VisualDensity.compact,
          ),
          if (app.isAdmin)
            IconButton(
              tooltip: 'Remote Desktop & Screenshots',
              icon: const Icon(Icons.desktop_windows_outlined, size: 20),
              onPressed: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(builder: (_) => RemoteDesktopScreen(activeConversationId: conv?.id)),
                );
              },
              visualDensity: VisualDensity.compact,
            ),
          PopupMenuButton<String>(
            onSelected: (act) async {
              if (act == 'subchat' && conv != null) {
                await chat.createNewChat(parentId: conv.id);
              } else if (act == 'ai_title' && conv != null) {
                try {
                  await chat.generateAiTitle(conv.id);
                } catch (e) {
                  if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                }
              } else if (act == 'tasks') {
                Navigator.push(context, MaterialPageRoute(builder: (_) => TasksScreen(conversationId: conv?.id)));
              } else if (act == 'ide') {
                Navigator.push(context, MaterialPageRoute(builder: (_) => const IdeControlScreen()));
              } else if (act == 'terminal') {
                Navigator.push(context, MaterialPageRoute(builder: (_) => ToolTerminalScreen(conversationId: conv?.id)));
              } else if (act == 'llm_logs') {
                Navigator.push(context, MaterialPageRoute(builder: (_) => const ToolTerminalScreen(llmMode: true)));
              } else if (act == 'export_md') {
                _exportChat('md');
              } else if (act == 'export_json') {
                _exportChat('json');
              } else if (act == 'settings') {
                Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen()));
              }
            },
            itemBuilder: (_) => [
              if (conv != null) const PopupMenuItem(value: 'subchat', child: Text('↳ New sub-chat')),
              if (conv != null) const PopupMenuItem(value: 'ai_title', child: Text('✨ Generate AI title')),
              PopupMenuItem(
                value: 'tasks',
                child: Text('⚡ Background Tasks${app.runningTasksCount > 0 ? ' (${app.runningTasksCount})' : ''}'),
              ),
              if (app.isAdmin)
                PopupMenuItem(
                  value: 'ide',
                  child: Text('🚀 Antigravity IDE${app.ideInstanceCount > 0 ? ' (${app.ideInstanceCount})' : ''}'),
                ),
              const PopupMenuItem(value: 'terminal', child: Text('📺 Tool / Video Terminal')),
              const PopupMenuItem(value: 'llm_logs', child: Text('🖥️ LLM Server Logs')),
              if (conv != null) const PopupMenuItem(value: 'export_md', child: Text('⤓ Export Markdown')),
              if (conv != null) const PopupMenuItem(value: 'export_json', child: Text('⤓ Export JSON')),
              const PopupMenuItem(value: 'settings', child: Text('⚙ Settings')),
            ],
          ),
        ],
      ),
      body: Column(
        children: [
          // Main transcript or blank-chat flat setup panel
          Expanded(
            child: Stack(
              children: [
                if (chat.loadingChat)
                  const Center(child: CircularProgressIndicator())
                else if (isBlankChat)
                  ListView(
                    padding: const EdgeInsets.fromLTRB(12, 12, 12, 24),
                    children: [
                      ChatSetupPanel(
                        inline: true,
                        onOpenFiles: _openFiles,
                        onPickServerFolder: _pickServerFolder,
                        onCreatePersona: () {
                          Navigator.push(
                            context,
                            MaterialPageRoute(builder: (_) => const SettingsScreen(initialTab: 3)),
                          );
                        },
                      ),
                    ],
                  )
                else
                  ListView.builder(
                    controller: _scrollCtrl,
                    padding: EdgeInsets.fromLTRB(12, 10, railIndices.length >= 3 ? 22 : 12, 20),
                    itemCount: (chat.pagination.hasMore ? 1 : 0) +
                        items.length +
                        (chat.isStreaming ? 1 : 0),
                    itemBuilder: (context, idx) {
                      var cursor = idx;
                      if (chat.pagination.hasMore) {
                        if (cursor == 0) {
                          return Padding(
                            padding: const EdgeInsets.only(bottom: 12),
                            child: Row(
                              mainAxisAlignment: MainAxisAlignment.center,
                              children: [
                                OutlinedButton(
                                  onPressed: chat.loadingEarlier ? null : () => chat.loadEarlierMessages(all: false),
                                  child: Text(chat.loadingEarlier
                                      ? 'Loading…'
                                      : 'Load earlier (${chat.pagination.hiddenTurns} turns)'),
                                ),
                                const SizedBox(width: 8),
                                TextButton(
                                  onPressed: chat.loadingEarlier ? null : () => chat.loadEarlierMessages(all: true),
                                  child: const Text('Load all'),
                                ),
                              ],
                            ),
                          );
                        }
                        cursor--;
                      }

                      if (cursor < items.length) {
                        final item = items[cursor];
                        if (item is AgentStepsGroupItem) {
                          return AgentStepsGroupWidget(
                            group: item,
                            isStreaming: chat.isStreaming,
                            onContinue: () => chat.sendMessage(cont: true),
                          );
                        }
                        final single = item as SingleMessageItem;
                        final msg = single.message;
                        return MessageBubble(
                          message: msg,
                          toolResults: single.toolResults,
                          fileChanges: single.fileChanges,
                          isLast: single.isLast,
                          isStreaming: chat.isStreaming,
                          compactStep: single.isStep,
                          onEdit: msg.role == 'user' ? () => _editUserMessage(msg) : null,
                          onRegenerate: msg.role == 'user'
                              ? () => chat.regenerateFromUserMessage(msg.id)
                              : null,
                          onDelete: msg.role == 'user'
                              ? () => chat.deleteUserMessage(msg.id)
                              : null,
                          onContinue: msg.role == 'assistant' && single.isLast
                              ? () => chat.sendMessage(cont: true)
                              : null,
                        );
                      }

                      return LiveStreamingTurnWidget(conversationId: conv?.id ?? 0);
                    },
                  ),

                // Quick-jump pill scroll rail on right edge for multi-turn chats
                if (!isBlankChat && railIndices.length >= 3)
                  Positioned(
                    right: 3,
                    top: 16,
                    bottom: 48,
                    child: SizedBox(
                      width: 14,
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                        children: [
                          for (var k = 0; k < railIndices.length; k++)
                            GestureDetector(
                              onTap: () {
                                if (!_scrollCtrl.hasClients) return;
                                final frac = railIndices.length <= 1 ? 0.0 : k / (railIndices.length - 1);
                                _autoFollow = false;
                                _scrollCtrl.animateTo(
                                  (_scrollCtrl.position.maxScrollExtent * frac).clamp(
                                    0.0,
                                    _scrollCtrl.position.maxScrollExtent,
                                  ),
                                  duration: const Duration(milliseconds: 220),
                                  curve: Curves.easeOut,
                                );
                              },
                              child: Container(
                                width: railIndices[k].$2 ? 8 : 5,
                                height: 5,
                                decoration: BoxDecoration(
                                  color: railIndices[k].$2
                                      ? c.accent.withValues(alpha: 0.75)
                                      : c.muted.withValues(alpha: 0.45),
                                  borderRadius: BorderRadius.circular(3),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),

                if (_showScrollDown && !isBlankChat)
                  Positioned(
                    right: 18,
                    bottom: 10,
                    child: FloatingActionButton.small(
                      heroTag: 'scroll_latest',
                      onPressed: () {
                        _autoFollow = true;
                        _scrollToBottom();
                      },
                      child: const Icon(Icons.arrow_downward, size: 18),
                    ),
                  ),
              ],
            ),
          ),

          // Global tool approvals & assistant questions dock
          const ApprovalQuestionDock(),

          // Message Queue Dock (auto-sends after reply finishes, or Steer immediately!)
          if (chat.messageQueue.isNotEmpty)
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(10, 6, 10, 6),
              decoration: BoxDecoration(
                color: c.surfaceAlt,
                border: Border(top: BorderSide(color: c.border)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Text(
                        'Queued (${chat.messageQueue.length})',
                        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: c.text),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          'Auto-sends when done · or tap Steer',
                          style: TextStyle(fontSize: 10.5, color: c.muted),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  for (var i = 0; i < chat.messageQueue.length; i++)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              '${i + 1}. ${chat.messageQueue[i].content}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, color: c.text),
                            ),
                          ),
                          if (chat.isStreaming)
                            TextButton(
                              onPressed: () async {
                                try {
                                  await chat.steerFromQueue(chat.messageQueue[i].id);
                                  if (context.mounted) {
                                    ScaffoldMessenger.of(context).showSnackBar(
                                      const SnackBar(content: Text('Steering directive sent')),
                                    );
                                  }
                                } catch (e) {
                                  if (context.mounted) {
                                    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                                  }
                                }
                              },
                              style: TextButton.styleFrom(
                                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                minimumSize: Size.zero,
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                              child: Text('Steer', style: TextStyle(fontSize: 11, color: c.accent, fontWeight: FontWeight.w600)),
                            ),
                          IconButton(
                            icon: Icon(Icons.edit_outlined, size: 15, color: c.muted),
                            padding: EdgeInsets.zero,
                            constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                            onPressed: () => _editQueuedItem(chat.messageQueue[i]),
                          ),
                          IconButton(
                            icon: Icon(Icons.close, size: 15, color: c.muted),
                            padding: EdgeInsets.zero,
                            constraints: const BoxConstraints(minWidth: 26, minHeight: 26),
                            onPressed: () => chat.removeQueuedMessage(chat.messageQueue[i].id),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),

          // Pending attachments strip
          if (chat.pendingAttachments.isNotEmpty)
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(10, 6, 10, 2),
              color: c.surface,
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    for (var i = 0; i < chat.pendingAttachments.length; i++)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: InputChip(
                          avatar: Icon(
                            chat.pendingAttachments[i].isImage ? Icons.image_outlined : Icons.attach_file,
                            size: 15,
                          ),
                          label: Text(chat.pendingAttachments[i].name, style: const TextStyle(fontSize: 11.5)),
                          onDeleted: () => chat.removeAttachmentAt(i),
                          visualDensity: VisualDensity.compact,
                        ),
                      ),
                  ],
                ),
              ),
            ),

          // Composer + Hint Footer Bar
          SafeArea(
            top: false,
            child: Container(
              padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
              decoration: BoxDecoration(
                color: c.surface,
                border: Border(top: BorderSide(color: c.border)),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      IconButton(
                        tooltip: 'Attach & chat options',
                        icon: const Icon(Icons.add_circle_outline, size: 24),
                        onPressed: _openPlusSheet,
                        visualDensity: VisualDensity.compact,
                      ),
                      Expanded(
                        child: TextField(
                          controller: _inputCtrl,
                          minLines: 1,
                          maxLines: 6,
                          textCapitalization: TextCapitalization.sentences,
                          decoration: InputDecoration(
                            hintText: chat.isStreaming
                                ? 'Queue next message or steer…'
                                : 'Message RiSriGPT…',
                            contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                          ),
                          style: const TextStyle(fontSize: 14.5),
                        ),
                      ),
                      const SizedBox(width: 6),
                      if (chat.isStreaming) ...[
                        IconButton.filledTonal(
                          tooltip: 'Queue message',
                          icon: const Icon(Icons.queue, size: 19),
                          onPressed: _sendOrQueue,
                        ),
                        const SizedBox(width: 4),
                        IconButton.filled(
                          tooltip: 'Stop generation',
                          style: IconButton.styleFrom(backgroundColor: c.danger),
                          icon: const Icon(Icons.stop, color: Colors.white, size: 20),
                          onPressed: () => chat.stopGeneration(),
                        ),
                      ] else
                        IconButton.filled(
                          tooltip: 'Send message',
                          style: IconButton.styleFrom(backgroundColor: c.accent),
                          icon: _sending
                              ? const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                                )
                              : const Icon(Icons.arrow_upward, color: Colors.white, size: 20),
                          onPressed: _sending ? null : _sendOrQueue,
                        ),
                    ],
                  ),
                  const SizedBox(height: 5),
                  // Composer Hint Bar: folder + active tools + tokens + inline Compact control
                  Row(
                    children: [
                      if (conv != null && conv.workdir.isNotEmpty)
                        Flexible(
                          child: InkWell(
                            borderRadius: BorderRadius.circular(6),
                            onTap: app.isAdmin ? _pickServerFolder : _openFiles,
                            child: Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(Icons.folder_outlined, size: 12, color: c.muted),
                                  const SizedBox(width: 3),
                                  Flexible(
                                    child: Text(
                                      _shortWorkdir(conv.workdir),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(fontSize: 10.5, fontFamily: 'monospace', color: c.muted),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 4),
                        child: Text(
                          _toolsSummary(app, chat, conv),
                          style: TextStyle(fontSize: 10.5, color: c.muted),
                        ),
                      ),
                      const Spacer(),
                      if (ctx.tokens > 0)
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: Text(
                            '${_fmtTokens(ctx.tokens)}${ctx.window != null ? '/${_fmtTokens(ctx.window!)}' : ''}',
                            style: TextStyle(
                              fontSize: 10.5,
                              color: (ctx.pct ?? 0) > 80 ? c.warning : c.muted,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      if (conv != null && !isBlankChat && !chat.isStreaming) ...[
                        DropdownButton<String>(
                          value: _compactLevel,
                          isDense: true,
                          underline: const SizedBox.shrink(),
                          style: TextStyle(fontSize: 10.5, color: c.muted),
                          items: const [
                            DropdownMenuItem(value: 'auto', child: Text('Auto')),
                            DropdownMenuItem(value: 'low', child: Text('Low')),
                            DropdownMenuItem(value: 'medium', child: Text('Med')),
                            DropdownMenuItem(value: 'high', child: Text('High')),
                          ],
                          onChanged: (v) => setState(() => _compactLevel = v ?? 'auto'),
                        ),
                        const SizedBox(width: 2),
                        InkWell(
                          borderRadius: BorderRadius.circular(6),
                          onTap: _compacting ? null : _runCompact,
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                            decoration: BoxDecoration(
                              color: c.surfaceAlt,
                              borderRadius: BorderRadius.circular(6),
                              border: Border.all(color: c.border),
                            ),
                            child: Text(
                              _compacting ? '…' : 'Compact',
                              style: TextStyle(fontSize: 10.5, color: c.text),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
