import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/conversation_models.dart';
import '../models/tool_models.dart';
import '../state/app_controller.dart';
import '../state/chat_controller.dart';

const _efforts = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

class ChatSetupPanel extends StatelessWidget {
  final bool inline;
  final VoidCallback onOpenFiles;
  final VoidCallback onPickServerFolder;
  final VoidCallback onCreatePersona;

  const ChatSetupPanel({
    super.key,
    required this.inline,
    required this.onOpenFiles,
    required this.onPickServerFolder,
    required this.onCreatePersona,
  });

  bool _isServerOnForChat(McpServerInfo s, Conversation conv) {
    if (s.name == 'files') return conv.filesEnabled;
    if (s.name == 'shell') return conv.shellEnabled;
    if (s.name == 'python') return conv.pythonEnabled;
    if (conv.mcpDisabled.contains(s.name)) return false;
    if (s.enabled) return true;
    return conv.mcpEnabled.contains(s.name);
  }

  Future<void> _toggleServer(
    BuildContext context,
    McpServerInfo s,
    bool nextOn,
    Conversation conv,
  ) async {
    final chat = context.read<ChatController>();
    try {
      if (s.name == 'files') {
        await chat.patchActiveConversation({'files_enabled': nextOn});
      } else if (s.name == 'shell') {
        await chat.patchActiveConversation({'shell_enabled': nextOn});
      } else if (s.name == 'python') {
        await chat.patchActiveConversation({'python_enabled': nextOn});
      } else {
        final disabled = Set<String>.from(conv.mcpDisabled);
        final enabled = Set<String>.from(conv.mcpEnabled);
        if (nextOn) {
          disabled.remove(s.name);
          if (!s.enabled) enabled.add(s.name);
        } else {
          enabled.remove(s.name);
          if (s.enabled) disabled.add(s.name);
        }
        await chat.patchActiveConversation({
          'mcp_disabled': disabled.toList(),
          'mcp_enabled': enabled.toList(),
        });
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
    final conv = chat.activeConversation;
    if (conv == null) return const SizedBox.shrink();
    final c = context.rc;

    final builtins = app.mcpServers.where((s) => s.builtin).toList();
    final customs = app.mcpServers.where((s) => !s.builtin).toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (inline)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Text(
              'Configure this chat in one tap — or start typing below.',
              textAlign: TextAlign.center,
              style: TextStyle(color: c.muted, fontSize: 13),
            ),
          ),

        // Card 1: Workspace & Tool Policy
        _SetupCard(
          title: 'Workspace & Access',
          children: [
            // Working folder row
            Row(
              children: [
                Icon(Icons.folder_outlined, size: 18, color: c.muted),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    conv.workdir.isEmpty ? 'Default workspace' : conv.workdir,
                    style: TextStyle(fontSize: 12.5, fontFamily: 'monospace', color: c.text),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (app.isAdmin)
                  IconButton(
                    tooltip: 'Pick folder on server',
                    icon: const Icon(Icons.drive_folder_upload_outlined, size: 20),
                    onPressed: onPickServerFolder,
                    visualDensity: VisualDensity.compact,
                  ),
                TextButton.icon(
                  onPressed: onOpenFiles,
                  icon: const Icon(Icons.folder_open, size: 16),
                  label: const Text('Files'),
                  style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                ),
              ],
            ),
            const Divider(height: 16),

            // Approval mode
            _PolicySegRow(
              icon: Icons.shield_outlined,
              label: 'Approval',
              value: conv.approvalMode,
              options: const [('ask', 'Ask me first'), ('auto', 'Allow all')],
              onChanged: (v) => _patchSafe(context, {'approval_mode': v}),
            ),
            const SizedBox(height: 8),

            // File tools
            _PolicySegRow(
              icon: Icons.description_outlined,
              label: 'File tools',
              value: conv.fileAccess,
              options: const [('restricted', 'Restricted'), ('full', 'Full')],
              switchValue: conv.filesEnabled,
              onSwitchChanged: (v) => _patchSafe(context, {'files_enabled': v}),
              onChanged: (v) => _patchSafe(context, {'file_access': v}),
            ),
            const SizedBox(height: 8),

            // Shell tools
            _PolicySegRow(
              icon: Icons.terminal_outlined,
              label: 'Shell tools',
              value: conv.shellAccess,
              options: const [('restricted', 'Restricted'), ('full', 'Full')],
              switchValue: conv.shellEnabled,
              onSwitchChanged: (v) => _patchSafe(context, {'shell_enabled': v}),
              onChanged: (v) => _patchSafe(context, {'shell_access': v}),
            ),
            const SizedBox(height: 8),

            // Python tools
            _PolicySegRow(
              icon: Icons.code,
              label: 'Python',
              value: conv.pythonEnvMode,
              options: const [('venv', 'Env'), ('global', 'Global')],
              switchValue: conv.pythonEnabled,
              onSwitchChanged: (v) => _patchSafe(context, {'python_enabled': v}),
              onChanged: (v) => _patchSafe(context, {'python_env_mode': v}),
            ),
          ],
        ),

        const SizedBox(height: 10),

        // Card 2: Persona & Thinking Effort (one-click chips!)
        _SetupCard(
          title: 'Persona & Thinking',
          trailing: IconButton(
            tooltip: 'New persona',
            icon: const Icon(Icons.add, size: 18),
            onPressed: onCreatePersona,
            visualDensity: VisualDensity.compact,
          ),
          children: [
            Text('Persona', style: TextStyle(fontSize: 12, color: c.muted, fontWeight: FontWeight.w500)),
            const SizedBox(height: 6),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                ChoiceChip(
                  label: const Text('None'),
                  selected: conv.promptId == null,
                  onSelected: (_) => _patchSafe(context, {'prompt_id': null}),
                  visualDensity: VisualDensity.compact,
                ),
                for (final p in app.prompts)
                  ChoiceChip(
                    label: Text(p.name),
                    selected: conv.promptId == p.id,
                    onSelected: (_) => _patchSafe(context, {'prompt_id': p.id}),
                    visualDensity: VisualDensity.compact,
                  ),
              ],
            ),
            const SizedBox(height: 12),
            Text('Thinking effort', style: TextStyle(fontSize: 12, color: c.muted, fontWeight: FontWeight.w500)),
            const SizedBox(height: 6),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final e in _efforts)
                  ChoiceChip(
                    label: Text(e),
                    selected: conv.reasoningEffort == e,
                    onSelected: (_) => _patchSafe(context, {'reasoning_effort': e}),
                    visualDensity: VisualDensity.compact,
                  ),
              ],
            ),
          ],
        ),

        const SizedBox(height: 10),

        // Card 3: MCP Tools master toggle + individual server toggles
        _SetupCard(
          title: 'MCP Tools',
          trailing: Switch(
            value: chat.useTools,
            onChanged: chat.setUseTools,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          ),
          children: [
            Opacity(
              opacity: chat.useTools ? 1.0 : 0.5,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (builtins.isNotEmpty) ...[
                    Text('Built-in servers', style: TextStyle(fontSize: 11.5, color: c.muted, fontWeight: FontWeight.w600)),
                    const SizedBox(height: 4),
                    for (final s in builtins) _buildServerRow(context, s, conv, app.isAdmin),
                  ],
                  if (customs.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    Text('Custom MCP servers', style: TextStyle(fontSize: 11.5, color: c.muted, fontWeight: FontWeight.w600)),
                    const SizedBox(height: 4),
                    for (final s in customs) _buildServerRow(context, s, conv, app.isAdmin),
                  ],
                  if (builtins.isEmpty && customs.isEmpty)
                    Text('No MCP servers found.', style: TextStyle(fontSize: 12.5, color: c.muted)),
                ],
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildServerRow(BuildContext context, McpServerInfo s, Conversation conv, bool isAdmin) {
    final c = context.rc;
    final on = _isServerOnForChat(s, conv);
    final blockedNonAdmin = !s.enabled && !isAdmin && !on;
    final statusColor = s.status == 'connected' || s.liveStatus == 'connected'
        ? c.success
        : (s.status == 'error' ? c.danger : c.muted);

    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: blockedNonAdmin ? null : () => _toggleServer(context, s, !on, conv),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
        child: Row(
          children: [
            Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(color: statusColor, shape: BoxShape.circle),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(s.name, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text)),
                  Text(
                    blockedNonAdmin
                        ? 'Switched off in Settings'
                        : '${s.tools.length} tools · ${s.status}',
                    style: TextStyle(fontSize: 11, color: c.muted),
                  ),
                ],
              ),
            ),
            Switch(
              value: on,
              onChanged: blockedNonAdmin ? null : (v) => _toggleServer(context, s, v, conv),
              materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _patchSafe(BuildContext context, Map<String, dynamic> patch) async {
    try {
      await context.read<ChatController>().patchActiveConversation(patch);
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }
}

class _SetupCard extends StatelessWidget {
  final String title;
  final Widget? trailing;
  final List<Widget> children;

  const _SetupCard({required this.title, this.trailing, required this.children});

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.surfaceAlt,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(title, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.text)),
              const Spacer(),
              ?trailing,
            ],
          ),
          const SizedBox(height: 8),
          ...children,
        ],
      ),
    );
  }
}

class _PolicySegRow extends StatelessWidget {
  final IconData icon;
  final String label;
  final String value;
  final List<(String, String)> options;
  final bool? switchValue;
  final ValueChanged<bool>? onSwitchChanged;
  final ValueChanged<String> onChanged;

  const _PolicySegRow({
    required this.icon,
    required this.label,
    required this.value,
    required this.options,
    this.switchValue,
    this.onSwitchChanged,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.rc;
    return Row(
      children: [
        Icon(icon, size: 17, color: c.muted),
        const SizedBox(width: 6),
        SizedBox(
          width: 72,
          child: Text(label, style: TextStyle(fontSize: 12.5, color: c.text)),
        ),
        Expanded(
          child: Row(
            children: [
              for (final opt in options)
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 2),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(8),
                      onTap: () => onChanged(opt.$1),
                      child: Container(
                        padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 6),
                        decoration: BoxDecoration(
                          color: value == opt.$1 ? c.accent.withValues(alpha: 0.2) : c.surface,
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(
                            color: value == opt.$1 ? c.accent : c.border,
                          ),
                        ),
                        alignment: Alignment.center,
                        child: Text(
                          opt.$2,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: value == opt.$1 ? FontWeight.w600 : FontWeight.w400,
                            color: value == opt.$1 ? c.accent : c.text,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
        if (switchValue != null && onSwitchChanged != null) ...[
          const SizedBox(width: 4),
          Switch(
            value: switchValue!,
            onChanged: onSwitchChanged,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          ),
        ],
      ],
    );
  }
}
