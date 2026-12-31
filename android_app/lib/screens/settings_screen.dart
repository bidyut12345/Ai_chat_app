import 'dart:convert';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../models/auth_models.dart';
import '../models/feature_models.dart';
import '../models/tool_models.dart';
import '../state/app_controller.dart';

class SettingsScreen extends StatefulWidget {
  final int initialTab;
  const SettingsScreen({super.key, this.initialTab = 0});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> with SingleTickerProviderStateMixin {
  late TabController _tabs;

  @override
  void initState() {
    super.initState();
    _tabs = TabController(length: 5, vsync: this, initialIndex: widget.initialTab.clamp(0, 4));
  }

  @override
  void dispose() {
    _tabs.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Settings'),
        bottom: TabBar(
          controller: _tabs,
          isScrollable: true,
          tabAlignment: TabAlignment.start,
          tabs: const [
            Tab(text: 'AI Server'),
            Tab(text: 'Model Scripts'),
            Tab(text: 'MCP Servers'),
            Tab(text: 'Personas'),
            Tab(text: 'Account'),
          ],
        ),
      ),
      body: TabBarView(
        controller: _tabs,
        children: const [
          _AiServerSettingsTab(),
          _ScriptsSettingsTab(),
          _McpServersTab(),
          _PersonasTab(),
          _AccountTab(),
        ],
      ),
    );
  }
}

class _AiServerSettingsTab extends StatefulWidget {
  const _AiServerSettingsTab();

  @override
  State<_AiServerSettingsTab> createState() => _AiServerSettingsTabState();
}

class _AiServerSettingsTabState extends State<_AiServerSettingsTab> {
  final Map<String, TextEditingController> _ctrls = {};
  List<String> _models = [];
  String _reasoningEffort = 'auto';
  bool _allowReg = false;
  bool _saving = false;
  bool _testing = false;
  String? _testResult;

  static const _keys = [
    'api_base_url',
    'api_key',
    'model',
    'temperature',
    'max_tokens',
    'max_tool_rounds',
    'context_window',
    'context_compress_at',
    'context_keep',
    'builtin_shell_timeout',
    'builtin_python_executable',
    'aitemp_root',
  ];

  @override
  void initState() {
    super.initState();
    for (final k in _keys) {
      _ctrls[k] = TextEditingController();
    }
    _hydrate();
  }

  @override
  void dispose() {
    for (final c in _ctrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _hydrate() async {
    final app = context.read<AppController>();
    await app.refreshSettings();
    final s = app.settings;
    for (final k in _keys) {
      _ctrls[k]!.text = k == 'api_key' ? '' : (s[k] ?? '').toString();
    }
    if (mounted) {
      setState(() {
        _reasoningEffort = (s['reasoning_effort'] ?? 'auto').toString();
        _allowReg = s['allow_registration'].toString() == '1';
      });
    }
    _fetchModels();
  }

  Future<void> _fetchModels() async {
    try {
      final res = await context.read<AppController>().api.listModels();
      final list = res['models'] as List? ?? const [];
      if (mounted) {
        setState(() => _models = list.map((e) => e.toString()).toList());
      }
    } catch (_) {}
  }

  Future<void> _testConnection() async {
    setState(() {
      _testing = true;
      _testResult = null;
    });
    try {
      final res = await context.read<AppController>().api.testSettings(
            baseUrl: _ctrls['api_base_url']!.text.trim(),
            apiKey: _ctrls['api_key']!.text.trim(),
            model: _ctrls['model']!.text.trim(),
          );
      if (mounted) {
        setState(() {
          _testing = false;
          _testResult = res['ok'] == true
              ? 'Online: ${res['modelCount'] ?? 0} model(s) at ${res['baseUrl']}'
              : 'Failed: ${res['error'] ?? res['status']}';
          if (res['models'] is List) {
            _models = (res['models'] as List).map((e) => e.toString()).toList();
          }
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _testing = false;
          _testResult = 'Error: $e';
        });
      }
    }
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      final patch = <String, dynamic>{
        'reasoning_effort': _reasoningEffort,
        'allow_registration': _allowReg ? '1' : '0',
      };
      for (final k in _keys) {
        final v = _ctrls[k]!.text.trim();
        if (k == 'api_key' && v.isEmpty) continue;
        patch[k] = v;
      }
      final app = context.read<AppController>();
      await app.api.updateSettings(patch);
      await app.refreshSettings();
      await app.refreshAiHealth();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Settings saved')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;
    final admin = app.isAdmin;

    return ListView(
      padding: const EdgeInsets.all(14),
      children: [
        if (!admin)
          Container(
            padding: const EdgeInsets.all(10),
            margin: const EdgeInsets.only(bottom: 12),
            decoration: BoxDecoration(
              color: c.warning.withValues(alpha: 0.14),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Text('Read-only: only administrators can change global server settings.', style: TextStyle(color: c.warning, fontSize: 12.5)),
          ),
        _field('API Base URL', 'api_base_url', enabled: admin),
        _field(
          'API Key (${app.settings['api_key_masked'] ?? "none"})',
          'api_key',
          enabled: admin,
          obscure: true,
          hint: 'Leave blank to keep existing key',
        ),
        _field('Model ID', 'model', enabled: admin),
        if (_models.isNotEmpty && admin) ...[
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              for (final m in _models.take(12))
                ActionChip(
                  label: Text(m, style: const TextStyle(fontSize: 11)),
                  onPressed: () => setState(() => _ctrls['model']!.text = m),
                  visualDensity: VisualDensity.compact,
                ),
            ],
          ),
          const SizedBox(height: 8),
        ],
        if (admin) ...[
          Row(
            children: [
              OutlinedButton.icon(
                onPressed: _testing ? null : _testConnection,
                icon: const Icon(Icons.network_check, size: 16),
                label: Text(_testing ? 'Testing…' : 'Test'),
              ),
              const SizedBox(width: 8),
              OutlinedButton(
                onPressed: _fetchModels,
                child: const Text('Models'),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: FilledButton(
                  onPressed: _saving ? null : _save,
                  style: FilledButton.styleFrom(backgroundColor: c.accent),
                  child: Text(_saving ? 'Saving…' : 'Save'),
                ),
              ),
            ],
          ),
          if (_testResult != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(_testResult!, style: TextStyle(fontSize: 12, color: c.muted)),
            ),
        ],
        const Divider(height: 24),
        Text('Generation & Context', style: TextStyle(fontWeight: FontWeight.w600, color: c.text)),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(child: _field('Temperature', 'temperature', enabled: admin)),
            const SizedBox(width: 8),
            Expanded(child: _field('Max Tokens', 'max_tokens', enabled: admin)),
          ],
        ),
        Row(
          children: [
            Expanded(child: _field('Max Tool Rounds', 'max_tool_rounds', enabled: admin)),
            const SizedBox(width: 8),
            Expanded(child: _field('Shell Timeout (s)', 'builtin_shell_timeout', enabled: admin)),
          ],
        ),
        DropdownButtonFormField<String>(
          initialValue: const ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].contains(_reasoningEffort)
              ? _reasoningEffort
              : 'auto',
          decoration: const InputDecoration(labelText: 'Default Thinking Effort'),
          items: const ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
              .map((e) => DropdownMenuItem(value: e, child: Text(e)))
              .toList(),
          onChanged: admin ? (v) => setState(() => _reasoningEffort = v ?? 'auto') : null,
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(child: _field('Context Window', 'context_window', enabled: admin)),
            const SizedBox(width: 8),
            Expanded(child: _field('Recent Keep', 'context_keep', enabled: admin)),
            const SizedBox(width: 8),
            Expanded(child: _field('Hard Cap', 'context_compress_at', enabled: admin)),
          ],
        ),
        const Divider(height: 24),
        Text('Workspace & Execution', style: TextStyle(fontWeight: FontWeight.w600, color: c.text)),
        const SizedBox(height: 8),
        _field('Workspace Root (aitemp_root)', 'aitemp_root', enabled: admin),
        _field('Global Python Executable', 'builtin_python_executable', enabled: admin),
        SwitchListTile(
          title: const Text('Allow new user sign-ups'),
          value: _allowReg,
          onChanged: admin ? (v) => setState(() => _allowReg = v) : null,
          contentPadding: EdgeInsets.zero,
        ),
        const Divider(height: 24),
        Text('Server Actions & Approvals', style: TextStyle(fontWeight: FontWeight.w600, color: c.text)),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton.icon(
              onPressed: () async {
                await app.api.clearApprovalGrants();
                if (context.mounted) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('Cleared remembered tool approvals')),
                  );
                }
              },
              icon: const Icon(Icons.shield_outlined, size: 16),
              label: const Text('Forget Approvals'),
            ),
            if (admin) ...[
              OutlinedButton.icon(
                onPressed: () async {
                  try {
                    final r = await app.api.restartAiServer();
                    if (context.mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${r['message'] ?? 'Restarted AI'}')));
                    }
                  } catch (e) {
                    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                  }
                },
                icon: const Icon(Icons.refresh, size: 16),
                label: const Text('Restart AI'),
              ),
              OutlinedButton.icon(
                onPressed: () async {
                  try {
                    await app.api.stopAiServer();
                    if (context.mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('AI server stopped')));
                    }
                  } catch (e) {
                    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                  }
                },
                icon: Icon(Icons.stop_circle_outlined, size: 16, color: c.danger),
                label: Text('Stop AI', style: TextStyle(color: c.danger)),
              ),
              OutlinedButton.icon(
                onPressed: () async {
                  try {
                    await app.api.restartSelf(force: true);
                    if (context.mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Restarting RiSriGPT server…')));
                    }
                  } catch (e) {
                    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
                  }
                },
                icon: Icon(Icons.restart_alt, size: 16, color: c.warning),
                label: Text('Restart RiSriGPT', style: TextStyle(color: c.warning)),
              ),
            ],
          ],
        ),
        const SizedBox(height: 24),
      ],
    );
  }

  Widget _field(String label, String key, {bool enabled = true, bool obscure = false, String? hint}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: TextField(
        controller: _ctrls[key],
        enabled: enabled,
        obscureText: obscure,
        decoration: InputDecoration(labelText: label, hintText: hint, isDense: true),
        style: const TextStyle(fontSize: 13),
      ),
    );
  }
}

class _ScriptsSettingsTab extends StatefulWidget {
  const _ScriptsSettingsTab();

  @override
  State<_ScriptsSettingsTab> createState() => _ScriptsSettingsTabState();
}

class _ScriptsSettingsTabState extends State<_ScriptsSettingsTab> {
  static const _scriptFields = [
    ('llm_model_script', 'LLM server start script', r'C:\AI\gufo-build-start.cmd'),
    ('image_model_script', 'Image model script / folder (Qwen-Image)', r'C:\AI\gufo\run-qwen-image-int8.cmd'),
    ('ming_image_model_script', 'Ming-Image-0.2-Design script / folder', r'C:\AI\gufo\run-ming-image-0.2.cmd'),
    ('video_model_script', 'Video model script / folder (MiniMax H3)', r'C:\AI\gufo\run-minimax-h3-ref2va-bf16.cmd'),
    ('tts_model_script', 'TTS model script / folder (Qwen3-TTS)', r'C:\AI\gufo\run-qwen3-tts.cmd'),
    ('maya2_tts_model_script', 'Maya2-Native TTS script / folder', r'C:\AI\gufo\run_maya2_native.cmd'),
    ('acemusic_model_script', 'ACE-Music V1 script / folder', r'C:\AI\gufo\start_music_ui.ps1'),
    ('asr_model_script', 'ASR model script / folder (Qwen3-ASR)', r'C:\AI\gufo\run-qwen3-asr.cmd'),
  ];

  final Map<String, TextEditingController> _ctrls = {};
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    final s = context.read<AppController>().settings;
    for (final (key, _, _) in _scriptFields) {
      _ctrls[key] = TextEditingController(text: (s[key] ?? '').toString());
    }
  }

  @override
  void dispose() {
    for (final c in _ctrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      final patch = <String, dynamic>{
        for (final (key, _, _) in _scriptFields) key: _ctrls[key]!.text.trim(),
      };
      final app = context.read<AppController>();
      await app.api.updateSettings(patch);
      await app.refreshSettings();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Model scripts saved')));
      }
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;
    final admin = app.isAdmin;

    return ListView(
      padding: const EdgeInsets.all(14),
      children: [
        Text(
          'Override local model launcher scripts or directories (leave blank for defaults).',
          style: TextStyle(fontSize: 12.5, color: c.muted),
        ),
        const SizedBox(height: 12),
        for (final (key, label, hint) in _scriptFields)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: TextField(
              controller: _ctrls[key],
              enabled: admin,
              decoration: InputDecoration(labelText: label, hintText: hint, isDense: true),
              style: const TextStyle(fontSize: 12.5, fontFamily: 'monospace'),
            ),
          ),
        if (admin) ...[
          const SizedBox(height: 8),
          FilledButton(
            onPressed: _saving ? null : _save,
            style: FilledButton.styleFrom(backgroundColor: c.accent, padding: const EdgeInsets.symmetric(vertical: 12)),
            child: Text(_saving ? 'Saving…' : 'Save Model Scripts'),
          ),
        ],
      ],
    );
  }
}

class _PersonasTab extends StatelessWidget {
  const _PersonasTab();

  Future<void> _openEditor(BuildContext context, [SystemPrompt? p]) async {
    final nameCtrl = TextEditingController(text: p?.name ?? '');
    final descCtrl = TextEditingController(text: p?.description ?? '');
    final contentCtrl = TextEditingController(text: p?.content ?? '');
    bool isDef = p?.isDefault ?? false;

    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: Text(p == null ? 'New Persona' : 'Edit Persona'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Name')),
                const SizedBox(height: 8),
                TextField(controller: descCtrl, decoration: const InputDecoration(labelText: 'Description')),
                const SizedBox(height: 8),
                TextField(
                  controller: contentCtrl,
                  maxLines: 6,
                  decoration: const InputDecoration(labelText: 'System Prompt'),
                ),
                CheckboxListTile(
                  value: isDef,
                  onChanged: (v) => setD(() => isDef = v ?? false),
                  title: const Text('Default persona'),
                  contentPadding: EdgeInsets.zero,
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(
              onPressed: () async {
                final api = context.read<AppController>().api;
                try {
                  if (p == null) {
                    await api.createPrompt(
                      name: nameCtrl.text.trim(),
                      description: descCtrl.text.trim(),
                      content: contentCtrl.text,
                      isDefault: isDef,
                    );
                  } else {
                    await api.updatePrompt(p.id, {
                      'name': nameCtrl.text.trim(),
                      'description': descCtrl.text.trim(),
                      'content': contentCtrl.text,
                      'is_default': isDef,
                    });
                  }
                  if (ctx.mounted) Navigator.pop(ctx, true);
                } catch (e) {
                  if (ctx.mounted) ScaffoldMessenger.of(ctx).showSnackBar(SnackBar(content: Text('$e')));
                }
              },
              child: const Text('Save'),
            ),
          ],
        ),
      ),
    );
    if (saved == true && context.mounted) {
      await context.read<AppController>().refreshPrompts();
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;

    return Scaffold(
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => _openEditor(context),
        icon: const Icon(Icons.add),
        label: const Text('New Persona'),
      ),
      body: ListView.separated(
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 80),
        itemCount: app.prompts.length,
        separatorBuilder: (_, _) => const SizedBox(height: 8),
        itemBuilder: (context, idx) {
          final p = app.prompts[idx];
          return Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: c.surfaceAlt,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: p.isDefault ? c.accent : c.border),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        p.name,
                        style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text),
                      ),
                    ),
                    if (p.isDefault)
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                        decoration: BoxDecoration(
                          color: c.accent.withValues(alpha: 0.16),
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text('Default', style: TextStyle(fontSize: 10.5, color: c.accent)),
                      ),
                    PopupMenuButton<String>(
                      onSelected: (act) async {
                        if (act == 'edit') {
                          await _openEditor(context, p);
                        } else if (act == 'default') {
                          await app.api.setDefaultPrompt(p.id);
                          await app.refreshPrompts();
                        } else if (act == 'delete') {
                          await app.api.deletePrompt(p.id);
                          await app.refreshPrompts();
                        }
                      },
                      itemBuilder: (_) => [
                        const PopupMenuItem(value: 'edit', child: Text('Edit')),
                        if (!p.isDefault)
                          const PopupMenuItem(value: 'default', child: Text('Set as default')),
                        const PopupMenuItem(value: 'delete', child: Text('Delete')),
                      ],
                    ),
                  ],
                ),
                if (p.description.isNotEmpty)
                  Text(p.description, style: TextStyle(fontSize: 12, color: c.muted)),
                const SizedBox(height: 4),
                Text(
                  p.content,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 11.5, color: c.muted),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}

class _McpServersTab extends StatelessWidget {
  const _McpServersTab();

  Future<void> _openServerEditor(BuildContext context, [McpServerInfo? edit]) async {
    final nameCtrl = TextEditingController(text: edit?.name ?? '');
    final cmdCtrl = TextEditingController(text: edit?.command ?? '');
    final argsCtrl = TextEditingController(
      text: edit != null ? jsonEncode(edit.args) : '[]',
    );
    final urlCtrl = TextEditingController(text: edit?.url ?? '');
    final envCtrl = TextEditingController(
      text: edit != null && edit.env.isNotEmpty ? const JsonEncoder.withIndent('  ').convert(edit.env) : '{}',
    );
    final headersCtrl = TextEditingController(
      text: edit != null && edit.headers.isNotEmpty ? const JsonEncoder.withIndent('  ').convert(edit.headers) : '{}',
    );
    String transport = (edit != null && !edit.builtin) ? edit.transport : 'stdio';
    String approval = edit?.approval ?? 'auto';
    bool enabled = edit?.enabled ?? true;

    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: Text(edit == null ? 'Add MCP Server' : 'Edit ${edit.name}'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (edit == null || !edit.builtin) ...[
                  TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Name (namespace)')),
                  const SizedBox(height: 8),
                  DropdownButtonFormField<String>(
                    initialValue: const ['stdio', 'http', 'sse'].contains(transport) ? transport : 'stdio',
                    decoration: const InputDecoration(labelText: 'Transport'),
                    items: const [
                      DropdownMenuItem(value: 'stdio', child: Text('stdio (local command)')),
                      DropdownMenuItem(value: 'http', child: Text('http (streamable)')),
                      DropdownMenuItem(value: 'sse', child: Text('sse (legacy)')),
                    ],
                    onChanged: (v) => setD(() => transport = v ?? 'stdio'),
                  ),
                  const SizedBox(height: 8),
                  if (transport == 'stdio') ...[
                    TextField(controller: cmdCtrl, decoration: const InputDecoration(labelText: 'Command (e.g. npx)')),
                    const SizedBox(height: 8),
                    TextField(
                      controller: argsCtrl,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                      decoration: const InputDecoration(labelText: 'Arguments (JSON array)'),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      controller: envCtrl,
                      maxLines: 3,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                      decoration: const InputDecoration(labelText: 'Environment (JSON object)'),
                    ),
                  ] else ...[
                    TextField(controller: urlCtrl, decoration: const InputDecoration(labelText: 'Server URL')),
                    const SizedBox(height: 8),
                    TextField(
                      controller: headersCtrl,
                      maxLines: 3,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                      decoration: const InputDecoration(labelText: 'Headers (JSON object)'),
                    ),
                  ],
                  const SizedBox(height: 8),
                ],
                DropdownButtonFormField<String>(
                  initialValue: const ['auto', 'always', 'never'].contains(approval) ? approval : 'auto',
                  decoration: const InputDecoration(labelText: 'Approval policy'),
                  items: const [
                    DropdownMenuItem(value: 'auto', child: Text('auto (follow chat policy)')),
                    DropdownMenuItem(value: 'always', child: Text('always ask')),
                    DropdownMenuItem(value: 'never', child: Text('never ask')),
                  ],
                  onChanged: (v) => setD(() => approval = v ?? 'auto'),
                ),
                CheckboxListTile(
                  value: enabled,
                  onChanged: (v) => setD(() => enabled = v ?? true),
                  title: const Text('Enabled'),
                  contentPadding: EdgeInsets.zero,
                ),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(
              onPressed: () async {
                final api = context.read<AppController>().api;
                try {
                  if (edit != null && edit.builtin) {
                    await api.updateMcpServer(edit.id, {
                      'enabled': enabled,
                      'approval': approval,
                    });
                  } else {
                    final parsedArgs = argsCtrl.text.trim().isEmpty ? [] : jsonDecode(argsCtrl.text.trim());
                    final parsedEnv = envCtrl.text.trim().isEmpty ? {} : jsonDecode(envCtrl.text.trim());
                    final parsedHeaders = headersCtrl.text.trim().isEmpty ? {} : jsonDecode(headersCtrl.text.trim());
                    final payload = <String, dynamic>{
                      'name': nameCtrl.text.trim(),
                      'transport': transport,
                      'approval': approval,
                      'enabled': enabled,
                      if (transport == 'stdio') 'command': cmdCtrl.text.trim(),
                      if (transport == 'stdio') 'args': parsedArgs,
                      if (transport == 'stdio') 'env': parsedEnv,
                      if (transport != 'stdio') 'url': urlCtrl.text.trim(),
                      if (transport != 'stdio') 'headers': parsedHeaders,
                    };
                    if (edit == null) {
                      await api.createMcpServer(payload);
                    } else {
                      await api.updateMcpServer(edit.id, payload);
                    }
                  }
                  if (ctx.mounted) Navigator.pop(ctx, true);
                } catch (e) {
                  if (ctx.mounted) ScaffoldMessenger.of(ctx).showSnackBar(SnackBar(content: Text('$e')));
                }
              },
              child: const Text('Save & Connect'),
            ),
          ],
        ),
      ),
    );
    if (ok == true && context.mounted) {
      await context.read<AppController>().refreshMcpServers();
    }
  }

  Future<void> _testCallTool(BuildContext context, McpServerInfo s) async {
    if (s.tools.isEmpty) return;
    String selectedTool = s.tools.first.name;
    final argsCtrl = TextEditingController(text: '{}');
    String? resultText;
    bool running = false;

    await showDialog(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: Text('Call ${s.name} tool'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                DropdownButtonFormField<String>(
                  initialValue: selectedTool,
                  items: s.tools.map((t) => DropdownMenuItem(value: t.name, child: Text(t.name))).toList(),
                  onChanged: (v) => setD(() => selectedTool = v ?? selectedTool),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: argsCtrl,
                  maxLines: 4,
                  style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                  decoration: const InputDecoration(labelText: 'JSON Arguments'),
                ),
                if (resultText != null) ...[
                  const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.all(8),
                    constraints: const BoxConstraints(maxHeight: 180),
                    color: ctx.rc.codeBg,
                    child: SingleChildScrollView(
                      child: SelectableText(resultText!, style: const TextStyle(fontFamily: 'monospace', fontSize: 11)),
                    ),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close')),
            FilledButton(
              onPressed: running
                  ? null
                  : () async {
                      final api = context.read<AppController>().api;
                      setD(() => running = true);
                      try {
                        final parsed = jsonDecode(argsCtrl.text.trim().isEmpty ? '{}' : argsCtrl.text.trim());
                        final res = await api.callMcpTool(
                          s.id,
                          selectedTool,
                          parsed is Map ? Map<String, dynamic>.from(parsed) : {},
                        );
                        setD(() {
                          resultText = const JsonEncoder.withIndent('  ').convert(res['result']);
                          running = false;
                        });
                      } catch (e) {
                        setD(() {
                          resultText = 'Error: $e';
                          running = false;
                        });
                      }
                    },
              child: Text(running ? 'Running…' : 'Run'),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;

    return Scaffold(
      floatingActionButton: app.isAdmin
          ? FloatingActionButton.extended(
              onPressed: () => _openServerEditor(context),
              icon: const Icon(Icons.add),
              label: const Text('Add MCP'),
            )
          : null,
      body: ListView(
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 80),
        children: [
          if (app.isAdmin)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: OutlinedButton.icon(
                onPressed: () async {
                  await app.api.refreshMcpTools();
                  await app.refreshMcpServers();
                },
                icon: const Icon(Icons.refresh, size: 18),
                label: const Text('Reconnect & Refresh All MCP Servers'),
              ),
            ),
          for (final s in app.mcpServers)
            Container(
              margin: const EdgeInsets.only(bottom: 10),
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
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              '${s.name} ${s.builtin ? "(built-in)" : "(${s.transport})"}',
                              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: c.text),
                            ),
                            Text(
                              '${s.status} · ${s.tools.length} tools · approval: ${s.approval}',
                              style: TextStyle(fontSize: 11.5, color: s.error != null ? c.danger : c.muted),
                            ),
                          ],
                        ),
                      ),
                      if (app.isAdmin)
                        Switch(
                          value: s.enabled,
                          onChanged: (v) async {
                            await app.api.updateMcpServer(s.id, {'enabled': v});
                            await app.refreshMcpServers();
                          },
                        ),
                    ],
                  ),
                  if (s.tools.isNotEmpty) ...[
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 4,
                      runSpacing: 4,
                      children: [
                        for (final t in s.tools)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                            decoration: BoxDecoration(
                              color: c.surface,
                              borderRadius: BorderRadius.circular(6),
                              border: Border.all(color: c.border),
                            ),
                            child: Text(t.name, style: TextStyle(fontFamily: 'monospace', fontSize: 10.5, color: c.muted)),
                          ),
                      ],
                    ),
                  ],
                  if (app.isAdmin) ...[
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 6,
                      children: [
                        TextButton(
                          onPressed: () => _openServerEditor(context, s),
                          style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                          child: Text(s.builtin ? 'Policy' : 'Edit'),
                        ),
                        if (s.tools.isNotEmpty)
                          TextButton(
                            onPressed: () => _testCallTool(context, s),
                            style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                            child: const Text('Test tool'),
                          ),
                        TextButton(
                          onPressed: () async {
                            await app.api.connectMcpServer(s.id);
                            await app.refreshMcpServers();
                          },
                          style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                          child: const Text('Reconnect'),
                        ),
                        TextButton(
                          onPressed: () async {
                            await app.api.disconnectMcpServer(s.id);
                            await app.refreshMcpServers();
                          },
                          style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                          child: const Text('Disconnect'),
                        ),
                        if (!s.builtin)
                          TextButton(
                            onPressed: () async {
                              await app.api.deleteMcpServer(s.id);
                              await app.refreshMcpServers();
                            },
                            style: TextButton.styleFrom(foregroundColor: c.danger, visualDensity: VisualDensity.compact),
                            child: const Text('Delete'),
                          ),
                      ],
                    ),
                  ],
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _AccountTab extends StatefulWidget {
  const _AccountTab();

  @override
  State<_AccountTab> createState() => _AccountTabState();
}

class _AccountTabState extends State<_AccountTab> {
  List<AppUser> _users = [];
  bool _loadingUsers = false;

  @override
  void initState() {
    super.initState();
    if (context.read<AppController>().isAdmin) _loadUsers();
  }

  Future<void> _loadUsers() async {
    setState(() => _loadingUsers = true);
    try {
      final rows = await context.read<AppController>().api.listUsers();
      if (mounted) {
        setState(() {
          _users = rows.map(AppUser.fromJson).toList();
          _loadingUsers = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _loadingUsers = false);
    }
  }

  Future<void> _changePassword() async {
    final curCtrl = TextEditingController();
    final nextCtrl = TextEditingController();
    await showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Change Password'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(controller: curCtrl, obscureText: true, decoration: const InputDecoration(labelText: 'Current password')),
            const SizedBox(height: 8),
            TextField(controller: nextCtrl, obscureText: true, decoration: const InputDecoration(labelText: 'New password (8+ chars)')),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(
            onPressed: () async {
              final api = context.read<AppController>().api;
              try {
                await api.changePassword(curCtrl.text, nextCtrl.text);
                if (ctx.mounted) {
                  Navigator.pop(ctx);
                  ScaffoldMessenger.of(ctx).showSnackBar(const SnackBar(content: Text('Password changed')));
                }
              } catch (e) {
                if (ctx.mounted) ScaffoldMessenger.of(ctx).showSnackBar(SnackBar(content: Text('$e')));
              }
            },
            child: const Text('Update'),
          ),
        ],
      ),
    );
  }

  Future<void> _createUser() async {
    final uCtrl = TextEditingController();
    final pCtrl = TextEditingController();
    bool isAdmin = false;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: const Text('Create User'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(controller: uCtrl, decoration: const InputDecoration(labelText: 'Username')),
              const SizedBox(height: 8),
              TextField(controller: pCtrl, obscureText: true, decoration: const InputDecoration(labelText: 'Password (8+ chars)')),
              CheckboxListTile(
                value: isAdmin,
                onChanged: (v) => setD(() => isAdmin = v ?? false),
                title: const Text('Admin'),
                contentPadding: EdgeInsets.zero,
              ),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(
              onPressed: () async {
                final api = context.read<AppController>().api;
                try {
                  await api.createUser(uCtrl.text.trim(), pCtrl.text, isAdmin: isAdmin);
                  if (ctx.mounted) Navigator.pop(ctx, true);
                } catch (e) {
                  if (ctx.mounted) ScaffoldMessenger.of(ctx).showSnackBar(SnackBar(content: Text('$e')));
                }
              },
              child: const Text('Create'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) _loadUsers();
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;
    final u = app.user;

    return ListView(
      padding: const EdgeInsets.all(14),
      children: [
        ListTile(
          tileColor: c.surfaceAlt,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12), side: BorderSide(color: c.border)),
          leading: CircleAvatar(
            backgroundColor: c.accent.withValues(alpha: 0.2),
            child: Text((u?.username ?? '?').substring(0, 1).toUpperCase(), style: TextStyle(color: c.accent)),
          ),
          title: Text(u?.username ?? 'Not signed in'),
          subtitle: Text('${u?.isAdmin == true ? "Administrator" : "User"} · ${app.serverUrl}'),
        ),
        const SizedBox(height: 12),
        ListTile(
          title: const Text('Theme'),
          trailing: SegmentedButton<ThemeMode>(
            segments: const [
              ButtonSegment(value: ThemeMode.dark, label: Text('Dark')),
              ButtonSegment(value: ThemeMode.light, label: Text('Light')),
              ButtonSegment(value: ThemeMode.system, label: Text('Auto')),
            ],
            selected: {app.themeMode},
            onSelectionChanged: (s) => app.setThemeMode(s.first),
          ),
          contentPadding: EdgeInsets.zero,
        ),
        const Divider(),
        ListTile(
          leading: const Icon(Icons.key_outlined),
          title: const Text('Change password'),
          onTap: _changePassword,
        ),
        ListTile(
          leading: const Icon(Icons.swap_horiz),
          title: const Text('Switch RiSriGPT server'),
          subtitle: Text(app.serverUrl),
          onTap: () {
            Navigator.pop(context);
            app.switchServer();
          },
        ),
        ListTile(
          leading: Icon(Icons.logout, color: c.danger),
          title: Text('Sign out', style: TextStyle(color: c.danger)),
          onTap: () {
            Navigator.pop(context);
            app.logout();
          },
        ),
        if (app.isAdmin) ...[
          const Divider(height: 24),
          Row(
            children: [
              Text('Users (${_users.length})', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text)),
              const Spacer(),
              TextButton.icon(onPressed: _createUser, icon: const Icon(Icons.person_add, size: 16), label: const Text('Add User')),
            ],
          ),
          if (_loadingUsers)
            const LinearProgressIndicator()
          else
            for (final member in _users)
              ListTile(
                dense: true,
                title: Text(member.username),
                subtitle: Text('${member.isAdmin ? "Admin" : "User"} · ${member.conversationCount} chats'),
                trailing: member.id == u?.id
                    ? const Text('You')
                    : Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          IconButton(
                            tooltip: member.isAdmin ? 'Remove admin' : 'Make admin',
                            icon: Icon(
                              member.isAdmin ? Icons.admin_panel_settings : Icons.admin_panel_settings_outlined,
                              color: member.isAdmin ? c.accent : c.muted,
                              size: 20,
                            ),
                            onPressed: () async {
                              await app.api.updateUser(member.id, isAdmin: !member.isAdmin);
                              _loadUsers();
                            },
                          ),
                          IconButton(
                            tooltip: 'Delete user',
                            icon: Icon(Icons.delete_outline, color: c.danger, size: 20),
                            onPressed: () async {
                              await app.api.deleteUser(member.id);
                              _loadUsers();
                            },
                          ),
                        ],
                      ),
              ),
        ],
      ],
    );
  }
}
