import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

class PaletteAction {
  final String label;
  final String subtitle;
  final IconData icon;
  final VoidCallback onRun;

  const PaletteAction({
    required this.label,
    required this.subtitle,
    required this.icon,
    required this.onRun,
  });
}

Future<void> showCommandPalette(
  BuildContext context, {
  required List<PaletteAction> actions,
}) async {
  await showModalBottomSheet(
    context: context,
    isScrollControlled: true,
    builder: (ctx) => _CommandPaletteSheet(actions: actions),
  );
}

class _CommandPaletteSheet extends StatefulWidget {
  final List<PaletteAction> actions;
  const _CommandPaletteSheet({required this.actions});

  @override
  State<_CommandPaletteSheet> createState() => _CommandPaletteSheetState();
}

class _CommandPaletteSheetState extends State<_CommandPaletteSheet> {
  String _query = '';

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    final chat = context.watch<ChatController>();
    final app = context.watch<AppController>();
    final q = _query.trim().toLowerCase();

    final matchingActions = widget.actions.where((a) {
      if (q.isEmpty) return true;
      return a.label.toLowerCase().contains(q) || a.subtitle.toLowerCase().contains(q);
    }).toList();

    final matchingChats = chat.conversations.where((conv) {
      if (q.isEmpty) return true;
      return conv.title.toLowerCase().contains(q) || conv.preview.toLowerCase().contains(q);
    }).take(15).toList();

    return DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.78,
      maxChildSize: 0.94,
      builder: (ctx, sc) => Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 12, 12, 8),
            child: TextField(
              autofocus: true,
              decoration: InputDecoration(
                hintText: 'Search chats or run a command…',
                prefixIcon: const Icon(Icons.search, size: 19),
                suffixIcon: IconButton(
                  icon: const Icon(Icons.close, size: 18),
                  onPressed: () => Navigator.pop(ctx),
                ),
              ),
              onChanged: (v) => setState(() => _query = v),
            ),
          ),
          Expanded(
            child: ListView(
              controller: sc,
              padding: const EdgeInsets.symmetric(horizontal: 10),
              children: [
                if (matchingActions.isNotEmpty) ...[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(6, 4, 6, 4),
                    child: Text('COMMANDS', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: c.muted)),
                  ),
                  for (final act in matchingActions)
                    ListTile(
                      dense: true,
                      leading: Icon(act.icon, size: 19, color: c.accent),
                      title: Text(act.label, style: TextStyle(fontSize: 13.5, color: c.text)),
                      subtitle: act.subtitle.isNotEmpty
                          ? Text(act.subtitle, style: TextStyle(fontSize: 11, color: c.muted))
                          : null,
                      onTap: () {
                        Navigator.pop(ctx);
                        act.onRun();
                      },
                    ),
                ],
                if (matchingChats.isNotEmpty) ...[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(6, 10, 6, 4),
                    child: Text(
                      'CHATS (${app.serverUrl.replaceFirst(RegExp(r'^https?://'), '')})',
                      style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w700, color: c.muted),
                    ),
                  ),
                  for (final conv in matchingChats)
                    ListTile(
                      dense: true,
                      leading: Icon(
                        conv.pinned ? Icons.push_pin : Icons.chat_bubble_outline,
                        size: 17,
                        color: conv.pinned ? c.accent : c.muted,
                      ),
                      title: Text(conv.title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13.5, color: c.text)),
                      subtitle: conv.preview.isNotEmpty
                          ? Text(conv.preview, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11, color: c.muted))
                          : null,
                      onTap: () {
                        Navigator.pop(ctx);
                        chat.openConversation(conv.id);
                      },
                    ),
                ],
                if (matchingActions.isEmpty && matchingChats.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(24),
                    child: Center(child: Text('No matches found.', style: TextStyle(color: c.muted))),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
