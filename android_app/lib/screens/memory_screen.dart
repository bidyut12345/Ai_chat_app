import 'dart:convert';
import 'dart:io';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/feature_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

class MemoryScreen extends StatefulWidget {
  final int? conversationId;
  const MemoryScreen({super.key, this.conversationId});

  @override
  State<MemoryScreen> createState() => _MemoryScreenState();
}

class _MemoryScreenState extends State<MemoryScreen> {
  String _store = 'manual'; // manual | auto | all
  String _kind = 'all'; // all | text | face | object | image
  String _scope = 'all'; // all | global | project
  String _query = '';
  bool _autoEnabled = true;
  bool _loading = true;
  String? _error;
  List<MemoryItem> _items = [];
  int _manualCount = 0;
  int _autoCount = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final api = context.read<AppController>().api;
      final res = await api.listMemories(
        store: _store,
        kind: _kind,
        scope: _scope,
        query: _query,
        conversationId: widget.conversationId,
      );
      final rawItems = res['items'] ?? res['memories'] ?? const [];
      final list = <MemoryItem>[];
      if (rawItems is List) {
        for (final m in rawItems) {
          if (m is Map) list.add(MemoryItem.fromJson(Map<String, dynamic>.from(m)));
        }
      } else {
        for (final bucket in ['manual', 'auto']) {
          final arr = res[bucket];
          if (arr is List) {
            for (final m in arr) {
              if (m is Map) {
                list.add(MemoryItem.fromJson({'store': bucket, ...Map<String, dynamic>.from(m)}));
              }
            }
          }
        }
      }
      final counts = res['counts'] is Map ? res['counts'] as Map : const {};
      if (!mounted) return;
      setState(() {
        _items = list;
        _manualCount = (counts['manual'] as num?)?.toInt() ?? 0;
        _autoCount = (counts['auto'] as num?)?.toInt() ?? 0;
        _autoEnabled = res['auto_enabled'] != false;
        _loading = false;
      });
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = e.toString();
          _loading = false;
        });
      }
    }
  }

  Future<void> _toggleAuto(bool v) async {
    try {
      await context.read<AppController>().api.setAutoMemory(v);
      setState(() => _autoEnabled = v);
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _confirmClear(String store) async {
    final label = store == 'all' ? 'ALL manual and auto memories' : 'all $store memories';
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Clear memories?'),
        content: Text('Permanently delete $label?'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: context.rc.danger),
            child: const Text('Clear'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    try {
      await context.read<AppController>().api.clearMemories(
            store: store,
            scope: _scope,
            conversationId: widget.conversationId,
          );
      await _load();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Memories cleared')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _openAddDialog([MemoryItem? edit]) async {
    final keyCtrl = TextEditingController(text: edit?.key ?? '');
    final contentCtrl = TextEditingController(text: edit?.content ?? '');
    final tagsCtrl = TextEditingController(text: edit?.tags.join(', ') ?? '');
    String kind = edit?.kind ?? 'text';
    String scope = edit?.scope ?? (widget.conversationId != null ? 'project' : 'global');
    String category = edit?.category ?? 'general';
    String? imgBase64;
    String? imgFilename;

    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: Text(edit == null ? 'Add Memory' : 'Edit Memory'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (edit == null) ...[
                  DropdownButtonFormField<String>(
                    initialValue: kind,
                    decoration: const InputDecoration(labelText: 'Kind'),
                    items: const [
                      DropdownMenuItem(value: 'text', child: Text('Text')),
                      DropdownMenuItem(value: 'face', child: Text('Face Reference')),
                      DropdownMenuItem(value: 'object', child: Text('Object Reference')),
                      DropdownMenuItem(value: 'image', child: Text('Visual / Image')),
                    ],
                    onChanged: (v) => setD(() => kind = v ?? 'text'),
                  ),
                  const SizedBox(height: 8),
                  DropdownButtonFormField<String>(
                    initialValue: scope,
                    decoration: const InputDecoration(labelText: 'Scope'),
                    items: [
                      if (widget.conversationId != null)
                        const DropdownMenuItem(value: 'project', child: Text('This Project')),
                      const DropdownMenuItem(value: 'global', child: Text('Global')),
                    ],
                    onChanged: (v) => setD(() => scope = v ?? 'global'),
                  ),
                  const SizedBox(height: 8),
                ],
                DropdownButtonFormField<String>(
                  initialValue: const ['general', 'preference', 'fact', 'project', 'workflow', 'person'].contains(category)
                      ? category
                      : 'general',
                  decoration: const InputDecoration(labelText: 'Category'),
                  items: const ['general', 'preference', 'fact', 'project', 'workflow', 'person']
                      .map((cat) => DropdownMenuItem(value: cat, child: Text(cat)))
                      .toList(),
                  onChanged: (v) => setD(() => category = v ?? 'general'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: keyCtrl,
                  decoration: const InputDecoration(labelText: 'Name / Key (optional)'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: contentCtrl,
                  maxLines: 3,
                  decoration: const InputDecoration(labelText: 'Description / Fact'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: tagsCtrl,
                  decoration: const InputDecoration(labelText: 'Tags (comma separated)'),
                ),
                if (edit == null && kind != 'text') ...[
                  const SizedBox(height: 10),
                  OutlinedButton.icon(
                    onPressed: () async {
                      final x = await ImagePicker().pickImage(source: ImageSource.gallery);
                      if (x != null) {
                        final bytes = await File(x.path).readAsBytes();
                        setD(() {
                          imgBase64 = base64Encode(bytes);
                          imgFilename = x.name;
                        });
                      }
                    },
                    icon: const Icon(Icons.image_outlined, size: 18),
                    label: Text(imgFilename ?? 'Pick Image'),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(
              onPressed: () async {
                final api = context.read<AppController>().api;
                try {
                  final tags = tagsCtrl.text
                      .split(',')
                      .map((s) => s.trim())
                      .where((s) => s.isNotEmpty)
                      .toList();
                  if (edit == null) {
                    await api.createMemory({
                      'store': 'manual',
                      'kind': kind,
                      'scope': scope,
                      'category': category,
                      if (keyCtrl.text.trim().isNotEmpty) 'key': keyCtrl.text.trim(),
                      'content': contentCtrl.text.trim(),
                      'tags': tags,
                      'conversation_id': ?widget.conversationId,
                      'image_base64': ?imgBase64,
                      'image_filename': ?imgFilename,
                    });
                  } else {
                    await api.updateMemory(edit.store, edit.id, {
                      'key': keyCtrl.text.trim(),
                      'content': contentCtrl.text.trim(),
                      'category': category,
                      'tags': tags,
                    });
                  }
                  if (ctx.mounted) Navigator.pop(ctx, true);
                } catch (e) {
                  if (ctx.mounted) {
                    ScaffoldMessenger.of(ctx).showSnackBar(SnackBar(content: Text('$e')));
                  }
                }
              },
              child: const Text('Save'),
            ),
          ],
        ),
      ),
    );
    if (saved == true) _load();
  }

  Future<void> _attachVisual(MemoryItem m) async {
    final convId = widget.conversationId;
    if (convId == null) return;
    try {
      final res = await context.read<AppController>().api.attachMemory(m.store, m.id, convId);
      final entry = res['entry'];
      if (entry is Map && mounted) {
        context.read<ChatController>().addAttachment(
              PendingAttachment(
                name: (entry['name'] ?? m.key ?? 'memory.png').toString(),
                serverPath: entry['path']?.toString(),
                isImage: true,
              ),
            );
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Attached memory to composer')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final api = context.read<AppController>().api;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Persistent Memory'),
        actions: [
          Row(
            children: [
              Text('Auto', style: TextStyle(fontSize: 12, color: c.muted)),
              Switch(
                value: _autoEnabled,
                onChanged: _toggleAuto,
                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
            ],
          ),
          IconButton(icon: const Icon(Icons.add), tooltip: 'Add memory', onPressed: () => _openAddDialog()),
          PopupMenuButton<String>(
            onSelected: _confirmClear,
            itemBuilder: (_) => const [
              PopupMenuItem(value: 'manual', child: Text('Clear Manual memories')),
              PopupMenuItem(value: 'auto', child: Text('Clear Auto memories')),
              PopupMenuItem(value: 'all', child: Text('Clear ALL memories')),
            ],
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
            child: Column(
              children: [
                Row(
                  children: [
                    Expanded(
                      child: SegmentedButton<String>(
                        segments: [
                          ButtonSegment(value: 'manual', label: Text('Manual ($_manualCount)')),
                          ButtonSegment(value: 'auto', label: Text('Auto ($_autoCount)')),
                          const ButtonSegment(value: 'all', label: Text('All')),
                        ],
                        selected: {_store},
                        onSelectionChanged: (s) {
                          setState(() => _store = s.first);
                          _load();
                        },
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search memories, faces, objects, tags…',
                    prefixIcon: Icon(Icons.search, size: 18),
                    isDense: true,
                  ),
                  onChanged: (v) {
                    _query = v;
                    _load();
                  },
                ),
                const SizedBox(height: 6),
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final sc in const [('all', 'All'), ('project', 'Project'), ('global', 'Global')])
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ChoiceChip(
                            label: Text(sc.$2, style: const TextStyle(fontSize: 11)),
                            selected: _scope == sc.$1,
                            onSelected: (_) {
                              setState(() => _scope = sc.$1);
                              _load();
                            },
                            visualDensity: VisualDensity.compact,
                          ),
                        ),
                      const SizedBox(width: 6),
                      for (final k in const [
                        ('all', 'All types'),
                        ('text', 'Text'),
                        ('face', 'Faces'),
                        ('object', 'Objects'),
                        ('image', 'Images'),
                      ])
                        Padding(
                          padding: const EdgeInsets.only(right: 6),
                          child: ChoiceChip(
                            label: Text(k.$2, style: const TextStyle(fontSize: 11)),
                            selected: _kind == k.$1,
                            onSelected: (_) {
                              setState(() => _kind = k.$1);
                              _load();
                            },
                            visualDensity: VisualDensity.compact,
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error != null
                    ? Center(child: Text(_error!, style: TextStyle(color: c.danger)))
                    : _items.isEmpty
                        ? Center(child: Text('No memories found.', style: TextStyle(color: c.muted)))
                        : ListView.separated(
                            padding: const EdgeInsets.all(12),
                            itemCount: _items.length,
                            separatorBuilder: (_, _) => const SizedBox(height: 8),
                            itemBuilder: (context, idx) {
                              final m = _items[idx];
                              return Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: c.surfaceAlt,
                                  borderRadius: BorderRadius.circular(12),
                                  border: Border.all(color: c.border),
                                ),
                                child: Row(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    if (m.hasImage)
                                      Padding(
                                        padding: const EdgeInsets.only(right: 10),
                                        child: ClipRRect(
                                          borderRadius: BorderRadius.circular(8),
                                          child: Image.network(
                                            api.memoryImageUrl(m.store, m.id),
                                            headers: api.authHeaders,
                                            width: 58,
                                            height: 58,
                                            fit: BoxFit.cover,
                                            errorBuilder: (_, _, _) => const Icon(Icons.image_outlined),
                                          ),
                                        ),
                                      ),
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          Row(
                                            children: [
                                              Container(
                                                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                                decoration: BoxDecoration(
                                                  color: c.accent.withValues(alpha: 0.16),
                                                  borderRadius: BorderRadius.circular(6),
                                                ),
                                                child: Text(
                                                  '${m.store} · ${m.kind} · ${m.scope}',
                                                  style: TextStyle(fontSize: 10, color: c.accent, fontWeight: FontWeight.w600),
                                                ),
                                              ),
                                              if (m.key != null && m.key!.isNotEmpty) ...[
                                                const SizedBox(width: 6),
                                                Expanded(
                                                  child: Text(
                                                    m.key!,
                                                    style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c.text),
                                                    overflow: TextOverflow.ellipsis,
                                                  ),
                                                ),
                                              ],
                                            ],
                                          ),
                                          const SizedBox(height: 5),
                                          Text(m.content, style: TextStyle(fontSize: 13, color: c.text)),
                                          if (m.tags.isNotEmpty) ...[
                                            const SizedBox(height: 5),
                                            Wrap(
                                              spacing: 4,
                                              children: [
                                                for (final t in m.tags)
                                                  Text('#$t', style: TextStyle(fontSize: 11, color: c.muted)),
                                              ],
                                            ),
                                          ],
                                        ],
                                      ),
                                    ),
                                    PopupMenuButton<String>(
                                      onSelected: (act) async {
                                        if (act == 'edit') {
                                          await _openAddDialog(m);
                                        } else if (act == 'promote') {
                                          await api.promoteMemory(m.id);
                                          _load();
                                        } else if (act == 'attach') {
                                          await _attachVisual(m);
                                        } else if (act == 'delete') {
                                          await api.deleteMemory(m.store, m.id);
                                          _load();
                                        }
                                      },
                                      itemBuilder: (_) => [
                                        const PopupMenuItem(value: 'edit', child: Text('Edit')),
                                        if (m.store == 'auto')
                                          const PopupMenuItem(value: 'promote', child: Text('Promote to manual')),
                                        if (m.hasImage && widget.conversationId != null)
                                          const PopupMenuItem(value: 'attach', child: Text('Attach to chat')),
                                        const PopupMenuItem(value: 'delete', child: Text('Delete')),
                                      ],
                                    ),
                                  ],
                                ),
                              );
                            },
                          ),
          ),
        ],
      ),
    );
  }
}
