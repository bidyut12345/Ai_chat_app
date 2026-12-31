import 'dart:async';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/feature_models.dart';
import '../state/app_controller.dart';

class TasksScreen extends StatefulWidget {
  final int? conversationId;
  const TasksScreen({super.key, this.conversationId});

  @override
  State<TasksScreen> createState() => _TasksScreenState();
}

class _TasksScreenState extends State<TasksScreen> {
  List<BackgroundTask> _tasks = [];
  bool _onlyActive = true;
  bool _allChats = true;
  bool _loading = true;
  String? _error;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    _load();
    _poll = Timer.periodic(const Duration(seconds: 4), (_) => _load(silent: true));
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final res = await context.read<AppController>().api.listTasks(
            conversationId: _allChats ? null : widget.conversationId,
            all: _allChats,
          );
      final raw = res['tasks'] as List? ?? const [];
      final list = raw
          .whereType<Map>()
          .map((m) => BackgroundTask.fromJson(Map<String, dynamic>.from(m)))
          .toList();
      if (!mounted) return;
      setState(() {
        _tasks = list;
        _loading = false;
      });
    } catch (e) {
      if (mounted && !silent) {
        setState(() {
          _error = e.toString();
          _loading = false;
        });
      }
    }
  }

  Future<void> _kill(BackgroundTask t) async {
    try {
      await context.read<AppController>().api.killTask(t.id);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Task killed')));
      }
      await _load();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  Future<void> _showTaskOutput(BackgroundTask t) async {
    try {
      final res = await context.read<AppController>().api.getTask(t.id);
      final detail = res['task'] is Map
          ? BackgroundTask.fromJson(Map<String, dynamic>.from(res['task'] as Map))
          : t;
      if (!mounted) return;
      showModalBottomSheet(
        context: context,
        isScrollControlled: true,
        builder: (ctx) {
          final c = ctx.rc;
          return DraggableScrollableSheet(
            expand: false,
            initialChildSize: 0.75,
            builder: (ctx, sc) => Column(
              children: [
                ListTile(
                  title: Text(detail.command, maxLines: 1, overflow: TextOverflow.ellipsis),
                  subtitle: Text('Status: ${detail.status}${detail.pid != null ? " · PID ${detail.pid}" : ""}'),
                  trailing: detail.isRunning
                      ? TextButton(
                          onPressed: () {
                            Navigator.pop(ctx);
                            _kill(detail);
                          },
                          child: Text('Kill', style: TextStyle(color: c.danger)),
                        )
                      : null,
                ),
                Expanded(
                  child: Container(
                    width: double.infinity,
                    color: c.codeBg,
                    child: SingleChildScrollView(
                      controller: sc,
                      padding: const EdgeInsets.all(12),
                      child: SelectableText(
                        detail.output.isEmpty ? '(No output yet)' : detail.output,
                        style: TextStyle(fontFamily: 'monospace', fontSize: 11.5, color: c.text),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          );
        },
      );
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final runningCount = _tasks.where((t) => t.isRunning).length;
    final visible = _onlyActive ? _tasks.where((t) => t.isRunning).toList() : _tasks;

    return Scaffold(
      appBar: AppBar(
        title: Text('Background Tasks ($runningCount)'),
        actions: [
          if (widget.conversationId != null)
            TextButton(
              onPressed: () {
                setState(() => _allChats = !_allChats);
                _load();
              },
              child: Text(_allChats ? 'All chats' : 'This chat'),
            ),
          IconButton(icon: const Icon(Icons.refresh), onPressed: () => _load()),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
            child: SegmentedButton<bool>(
              segments: [
                ButtonSegment(value: true, label: Text('Active ($runningCount)')),
                ButtonSegment(value: false, label: Text('All (${_tasks.length})')),
              ],
              selected: {_onlyActive},
              onSelectionChanged: (s) => setState(() => _onlyActive = s.first),
            ),
          ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error != null
                    ? Center(child: Text(_error!, style: TextStyle(color: c.danger)))
                    : visible.isEmpty
                        ? Center(
                            child: Text(
                              _onlyActive ? 'No active background tasks.' : 'No background tasks.',
                              style: TextStyle(color: c.muted),
                            ),
                          )
                        : ListView.separated(
                            padding: const EdgeInsets.all(12),
                            itemCount: visible.length,
                            separatorBuilder: (_, _) => const SizedBox(height: 8),
                            itemBuilder: (context, idx) {
                              final t = visible[idx];
                              return ListTile(
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(12),
                                  side: BorderSide(color: c.border),
                                ),
                                tileColor: c.surfaceAlt,
                                leading: Icon(
                                  t.isRunning ? Icons.bolt : Icons.check_circle_outline,
                                  color: t.isRunning ? c.accent : c.muted,
                                ),
                                title: Text(
                                  t.command,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontFamily: 'monospace', fontSize: 12.5, color: c.text),
                                ),
                                subtitle: Text(
                                  '${t.status}${t.exitCode != null ? " (exit ${t.exitCode})" : ""}${t.cwd != null ? "\n${t.cwd}" : ""}',
                                  style: TextStyle(fontSize: 11, color: c.muted),
                                ),
                                onTap: () => _showTaskOutput(t),
                                trailing: t.isRunning
                                    ? IconButton(
                                        tooltip: 'Kill task',
                                        icon: Icon(Icons.stop_circle_outlined, color: c.danger),
                                        onPressed: () => _kill(t),
                                      )
                                    : null,
                              );
                            },
                          ),
          ),
        ],
      ),
    );
  }
}
