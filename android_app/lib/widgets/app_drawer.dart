import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/api_client.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../screens/ide_control_screen.dart';
import '../screens/remote_desktop_screen.dart';
import '../screens/settings_screen.dart';
import '../screens/tool_terminal_screen.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

class AppDrawer extends StatelessWidget {
  const AppDrawer({super.key});

  Future<void> _restartApp(BuildContext context, AppController app) async {
    try {
      await app.api.restartSelf(force: false);
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Restarting RiSriGPT server…')),
        );
      }
    } on ApiException catch (e) {
      if (e.statusCode == 409 && e.body?['needs_confirm'] == true && context.mounted) {
        final force = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Force restart RiSriGPT?'),
            content: Text(e.message),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, true),
                style: FilledButton.styleFrom(backgroundColor: context.rc.danger),
                child: const Text('Force restart'),
              ),
            ],
          ),
        );
        if (force == true && context.mounted) {
          await app.api.restartSelf(force: true);
          if (context.mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              const SnackBar(content: Text('Force restarting RiSriGPT…')),
            );
          }
        }
      } else if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
      }
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final chat = context.watch<ChatController>();
    final c = context.rc;

    final filtered = chat.filteredConversations;
    final byParent = <int?, List<Conversation>>{};
    final ids = filtered.map((e) => e.id).toSet();
    for (final conv in filtered) {
      final pid = (conv.parentId != null && ids.contains(conv.parentId)) ? conv.parentId : null;
      byParent.putIfAbsent(pid, () => []).add(conv);
    }
    final ordered = <(Conversation, int)>[];
    void walk(int? parentId, int depth) {
      for (final item in byParent[parentId] ?? const <Conversation>[]) {
        ordered.add((item, depth));
        walk(item.id, depth + 1);
      }
    }
    walk(null, 0);

    return Drawer(
      width: 308,
      child: SafeArea(
        child: Column(
          children: [
            // Brand + User row
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 10, 6),
              child: Row(
                children: [
                  if (chat.runningConvIds.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2, color: c.accent),
                      ),
                    ),
                  Text(
                    'RiSriGPT',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: c.text),
                  ),
                  const Spacer(),
                  InkWell(
                    borderRadius: BorderRadius.circular(20),
                    onTap: () {
                      Navigator.pop(context);
                      Navigator.push(
                        context,
                        MaterialPageRoute(builder: (_) => const SettingsScreen(initialTab: 4)),
                      );
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                      decoration: BoxDecoration(
                        color: c.surfaceAlt,
                        borderRadius: BorderRadius.circular(20),
                        border: Border.all(color: c.border),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          CircleAvatar(
                            radius: 10,
                            backgroundColor: c.accent.withValues(alpha: 0.25),
                            child: Text(
                              (app.user?.username ?? '?').substring(0, 1).toUpperCase(),
                              style: TextStyle(fontSize: 10, color: c.accent, fontWeight: FontWeight.w700),
                            ),
                          ),
                          const SizedBox(width: 6),
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 85),
                            child: Text(
                              app.user?.username ?? '',
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, color: c.text),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),

            // New chat + Admin quick tools
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
              child: Row(
                children: [
                  Expanded(
                    child: OutlinedButton.icon(
                      onPressed: () async {
                        Navigator.pop(context);
                        await chat.createNewChat();
                      },
                      style: OutlinedButton.styleFrom(
                        alignment: Alignment.centerLeft,
                        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                      ),
                      icon: const Icon(Icons.add, size: 18),
                      label: const Text('New chat'),
                    ),
                  ),
                  if (app.isAdmin) ...[
                    const SizedBox(width: 6),
                    IconButton.outlined(
                      tooltip: 'Remote Desktop',
                      icon: const Icon(Icons.desktop_windows_outlined, size: 18),
                      onPressed: () {
                        Navigator.pop(context);
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => RemoteDesktopScreen(activeConversationId: chat.activeConversation?.id),
                          ),
                        );
                      },
                    ),
                    const SizedBox(width: 4),
                    IconButton.outlined(
                      tooltip: 'Antigravity IDE',
                      icon: const Icon(Icons.rocket_launch_outlined, size: 18),
                      onPressed: () {
                        Navigator.pop(context);
                        Navigator.push(context, MaterialPageRoute(builder: (_) => const IdeControlScreen()));
                      },
                    ),
                  ],
                ],
              ),
            ),

            // Search box
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 4, 12, 6),
              child: TextField(
                decoration: InputDecoration(
                  hintText: 'Search chats…',
                  prefixIcon: const Icon(Icons.search, size: 17),
                  isDense: true,
                  contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  suffixIcon: chat.searchQuery.isNotEmpty
                      ? IconButton(
                          icon: const Icon(Icons.close, size: 16),
                          onPressed: () => chat.setSearchQuery(''),
                        )
                      : null,
                ),
                style: const TextStyle(fontSize: 13),
                onChanged: chat.setSearchQuery,
              ),
            ),

            // Conversation list
            Expanded(
              child: chat.loadingList && ordered.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : ordered.isEmpty
                      ? Center(child: Text('No chats yet', style: TextStyle(color: c.muted, fontSize: 13)))
                      : RefreshIndicator(
                          onRefresh: () => chat.refreshConversations(),
                          child: ListView.builder(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                            itemCount: ordered.length,
                            itemBuilder: (context, idx) {
                              final (conv, depth) = ordered[idx];
                              final selected = chat.activeConversation?.id == conv.id;
                              final running = chat.runningConvIds.contains(conv.id);
                              return Padding(
                                padding: EdgeInsets.only(left: (depth * 14.0).clamp(0, 42), bottom: 2),
                                child: ListTile(
                                  dense: true,
                                  visualDensity: VisualDensity.compact,
                                  selected: selected,
                                  selectedTileColor: c.surfaceAlt,
                                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                                  leading: running
                                      ? SizedBox(
                                          width: 14,
                                          height: 14,
                                          child: CircularProgressIndicator(strokeWidth: 2, color: c.accent),
                                        )
                                      : Icon(
                                          conv.pinned
                                              ? Icons.push_pin
                                              : (depth > 0 ? Icons.subdirectory_arrow_right : Icons.chat_bubble_outline),
                                          size: 16,
                                          color: conv.pinned ? c.accent : c.muted,
                                        ),
                                  title: Text(
                                    conv.title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 13,
                                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                      color: c.text,
                                    ),
                                  ),
                                  subtitle: conv.preview.isNotEmpty
                                      ? Text(
                                          conv.preview,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(fontSize: 11, color: c.muted),
                                        )
                                      : null,
                                  onTap: () async {
                                    Navigator.pop(context);
                                    await chat.openConversation(conv.id);
                                  },
                                  trailing: PopupMenuButton<String>(
                                    iconSize: 17,
                                    padding: EdgeInsets.zero,
                                    onSelected: (act) async {
                                      if (act == 'subchat') {
                                        Navigator.pop(context);
                                        await chat.createNewChat(parentId: conv.id);
                                      } else if (act == 'pin') {
                                        await chat.togglePin(conv);
                                      } else if (act == 'ai_title') {
                                        try {
                                          await chat.generateAiTitle(conv.id);
                                        } catch (e) {
                                          if (context.mounted) {
                                            ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                                          }
                                        }
                                      } else if (act == 'rename') {
                                        _promptRename(context, conv);
                                      } else if (act == 'delete') {
                                        _promptDelete(context, conv);
                                      }
                                    },
                                    itemBuilder: (_) => [
                                      const PopupMenuItem(value: 'subchat', child: Text('New sub-chat')),
                                      PopupMenuItem(value: 'pin', child: Text(conv.pinned ? 'Unpin' : 'Pin')),
                                      const PopupMenuItem(value: 'rename', child: Text('Rename')),
                                      const PopupMenuItem(value: 'ai_title', child: Text('Generate AI title')),
                                      const PopupMenuItem(value: 'delete', child: Text('Delete')),
                                    ],
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
            ),

            // Footer: System Hardware Monitor + Status + Quick Buttons
            Container(
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
              decoration: BoxDecoration(
                color: c.bg,
                border: Border(top: BorderSide(color: c.border)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _SystemMetricsCard(app: app),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                          decoration: BoxDecoration(
                            color: c.surfaceAlt,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(color: c.border),
                          ),
                          child: Row(
                            children: [
                              Container(
                                width: 8,
                                height: 8,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: app.aiHealth?.ok == true ? c.success : c.danger,
                                ),
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Text(
                                  app.aiHealth == null
                                      ? 'Checking…'
                                      : (app.aiHealth!.ok
                                          ? '${app.aiHealth!.modelCount} model(s) online'
                                          : 'AI offline'),
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 11.5, color: c.text),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      OutlinedButton.icon(
                        onPressed: () {
                          Navigator.pop(context);
                          Navigator.push(
                            context,
                            MaterialPageRoute(builder: (_) => const ToolTerminalScreen(llmMode: true)),
                          );
                        },
                        style: OutlinedButton.styleFrom(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                          minimumSize: Size.zero,
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        icon: const Icon(Icons.terminal, size: 14),
                        label: const Text('Logs', style: TextStyle(fontSize: 11.5)),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () {
                            Navigator.pop(context);
                            Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen()));
                          },
                          style: OutlinedButton.styleFrom(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            minimumSize: Size.zero,
                          ),
                          icon: const Icon(Icons.settings_outlined, size: 15),
                          label: const Text('Settings', style: TextStyle(fontSize: 11.5)),
                        ),
                      ),
                      if (app.isAdmin) ...[
                        const SizedBox(width: 6),
                        Expanded(
                          child: OutlinedButton.icon(
                            onPressed: () async {
                              try {
                                final r = await app.api.restartAiServer();
                                if (context.mounted) {
                                  ScaffoldMessenger.of(context).showSnackBar(
                                    SnackBar(content: Text('${r['message'] ?? 'Restarting AI…'}')),
                                  );
                                }
                              } catch (e) {
                                if (context.mounted) {
                                  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                                }
                              }
                            },
                            style: OutlinedButton.styleFrom(
                              padding: const EdgeInsets.symmetric(vertical: 6),
                              minimumSize: Size.zero,
                            ),
                            icon: const Icon(Icons.refresh, size: 15),
                            label: const Text('Restart AI', style: TextStyle(fontSize: 11.5)),
                          ),
                        ),
                      ],
                    ],
                  ),
                  if (app.isAdmin) ...[
                    const SizedBox(height: 6),
                    OutlinedButton.icon(
                      onPressed: () => _restartApp(context, app),
                      style: OutlinedButton.styleFrom(
                        padding: const EdgeInsets.symmetric(vertical: 6),
                        minimumSize: Size.zero,
                      ),
                      icon: const Icon(Icons.restart_alt, size: 15),
                      label: const Text('Restart RiSriGPT Server', style: TextStyle(fontSize: 11.5)),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _promptRename(BuildContext context, Conversation conv) async {
    final ctrl = TextEditingController(text: conv.title);
    final name = await showDialog<String>(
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
    if (name != null && name.isNotEmpty && context.mounted) {
      await context.read<ChatController>().renameConversation(conv.id, name);
    }
  }

  Future<void> _promptDelete(BuildContext context, Conversation conv) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete chat?'),
        content: Text('Delete "${conv.title}" and all its messages?'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: context.rc.danger),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (ok == true && context.mounted) {
      await context.read<ChatController>().deleteConversation(conv.id);
    }
  }
}

class _SystemMetricsCard extends StatelessWidget {
  final AppController app;
  const _SystemMetricsCard({required this.app});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final m = app.systemMetrics;

    return Container(
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: c.border),
      ),
      child: Column(
        children: [
          InkWell(
            onTap: () => app.toggleMetricsExpanded(),
            child: Row(
              children: [
                Text('System', style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: c.text)),
                const SizedBox(width: 6),
                if (m?.gpuName != null && m!.gpuName!.isNotEmpty)
                  Expanded(
                    child: Text(
                      m.gpuName!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 10.5, color: c.muted),
                    ),
                  )
                else
                  const Spacer(),
                Icon(
                  app.metricsExpanded ? Icons.expand_less : Icons.expand_more,
                  size: 16,
                  color: c.muted,
                ),
              ],
            ),
          ),
          if (app.metricsExpanded) ...[
            const SizedBox(height: 6),
            Row(
              children: [
                Expanded(child: _MetricBar(label: 'CPU', pct: m?.cpuPct, suffix: m?.cpuTemp != null ? '${m!.cpuTemp!.round()}°' : null)),
                const SizedBox(width: 8),
                Expanded(child: _MetricBar(label: 'RAM', pct: m?.ramPct)),
              ],
            ),
            const SizedBox(height: 5),
            Row(
              children: [
                Expanded(child: _MetricBar(label: 'GPU', pct: m?.gpuPct, suffix: m?.gpuTemp != null ? '${m!.gpuTemp!.round()}°' : null)),
                const SizedBox(width: 8),
                Expanded(child: _MetricBar(label: 'VRAM', pct: m?.vramPct)),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _MetricBar extends StatelessWidget {
  final String label;
  final double? pct;
  final String? suffix;

  const _MetricBar({required this.label, this.pct, this.suffix});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final val = pct != null ? '${pct!.round()}%' : '—';
    final barColor = (pct ?? 0) > 85 ? c.danger : ((pct ?? 0) > 65 ? c.warning : c.accent);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Text(label, style: TextStyle(fontSize: 10, color: c.muted)),
            const Spacer(),
            Text(
              suffix != null ? '$val $suffix' : val,
              style: TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: c.text),
            ),
          ],
        ),
        const SizedBox(height: 2),
        LinearProgressIndicator(
          value: ((pct ?? 0) / 100).clamp(0.0, 1.0),
          minHeight: 3.5,
          backgroundColor: c.border,
          color: barColor,
          borderRadius: BorderRadius.circular(3),
        ),
      ],
    );
  }
}
