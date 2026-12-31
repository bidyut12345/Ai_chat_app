import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import '../core/theme.dart';
import '../state/app_controller.dart';

class ConnectScreen extends StatefulWidget {
  const ConnectScreen({super.key});

  @override
  State<ConnectScreen> createState() => _ConnectScreenState();
}

class _ConnectScreenState extends State<ConnectScreen> {
  final _urlCtrl = TextEditingController();
  final _userCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  final _confirmCtrl = TextEditingController();

  bool _isRegisterMode = false;
  bool _authBusy = false;
  bool _obscure = true;
  String? _authError;

  @override
  void initState() {
    super.initState();
    final app = context.read<AppController>();
    _urlCtrl.text = app.serverUrl.isNotEmpty
        ? app.serverUrl
        : (app.savedServers.isNotEmpty ? app.savedServers.first : 'http://192.168.0.195:3000');
  }

  @override
  void dispose() {
    _urlCtrl.dispose();
    _userCtrl.dispose();
    _passCtrl.dispose();
    _confirmCtrl.dispose();
    super.dispose();
  }

  Future<void> _connect([String? overrideUrl]) async {
    final target = (overrideUrl ?? _urlCtrl.text).trim();
    if (overrideUrl != null) _urlCtrl.text = target;
    setState(() => _authError = null);
    final ok = await context.read<AppController>().connectToServer(target);
    if (ok && mounted) {
      final st = context.read<AppController>().authStatus;
      if (st?.needsSetup == true) {
        setState(() => _isRegisterMode = true);
      }
    }
  }

  Future<void> _submitAuth() async {
    final app = context.read<AppController>();
    final username = _userCtrl.text.trim();
    final password = _passCtrl.text;
    final creating = _isRegisterMode || (app.authStatus?.needsSetup == true);

    if (username.isEmpty || password.isEmpty) {
      setState(() => _authError = 'Enter username and password.');
      return;
    }
    if (creating && password != _confirmCtrl.text) {
      setState(() => _authError = 'Passwords do not match.');
      return;
    }

    setState(() {
      _authBusy = true;
      _authError = null;
    });
    try {
      if (creating) {
        await app.register(username, password);
      } else {
        await app.login(username, password);
      }
    } catch (e) {
      if (mounted) setState(() => _authError = e.toString());
    } finally {
      if (mounted) setState(() => _authBusy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    final c = context.rc;
    final status = app.authStatus;
    final needsSetup = status?.needsSetup == true;
    final showRegister = needsSetup || (_isRegisterMode && status?.openRegistration == true);

    return Scaffold(
      backgroundColor: c.bg,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(20),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Container(
                        width: 44,
                        height: 44,
                        decoration: BoxDecoration(
                          color: c.accent.withValues(alpha: 0.16),
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(color: c.accent.withValues(alpha: 0.5)),
                        ),
                        child: Icon(Icons.auto_awesome, color: c.accent, size: 24),
                      ),
                      const SizedBox(width: 12),
                      Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'RiSriGPT',
                            style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: c.text),
                          ),
                          Text(
                            'Android Full-Access Client',
                            style: TextStyle(fontSize: 12, color: c.muted),
                          ),
                        ],
                      ),
                    ],
                  ),
                  const SizedBox(height: 24),

                  // Step 1: Server connection card
                  Container(
                    padding: const EdgeInsets.all(16),
                    decoration: BoxDecoration(
                      color: c.surface,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: c.border),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Icon(
                              app.serverReachable ? Icons.check_circle : Icons.dns_outlined,
                              size: 18,
                              color: app.serverReachable ? c.success : c.muted,
                            ),
                            const SizedBox(width: 8),
                            Text(
                              'Server Connection',
                              style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: c.text),
                            ),
                            const Spacer(),
                            if (app.serverReachable)
                              TextButton(
                                onPressed: () => app.switchServer(),
                                style: TextButton.styleFrom(visualDensity: VisualDensity.compact),
                                child: const Text('Change'),
                              ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        TextField(
                          controller: _urlCtrl,
                          enabled: !app.connecting,
                          keyboardType: TextInputType.url,
                          textInputAction: TextInputAction.go,
                          onSubmitted: (_) => _connect(),
                          decoration: const InputDecoration(
                            labelText: 'RiSriGPT Server URL',
                            hintText: 'http://192.168.0.195:3000',
                            prefixIcon: Icon(Icons.link, size: 18),
                          ),
                        ),
                        const SizedBox(height: 10),
                        FilledButton.icon(
                          onPressed: app.connecting ? null : () => _connect(),
                          style: FilledButton.styleFrom(
                            backgroundColor: c.accent,
                            padding: const EdgeInsets.symmetric(vertical: 12),
                          ),
                          icon: app.connecting
                              ? const SizedBox(
                                  width: 16,
                                  height: 16,
                                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                                )
                              : const Icon(Icons.bolt, size: 18),
                          label: Text(app.serverReachable ? 'Reconnect' : 'Connect to Server'),
                        ),
                        if (app.connectionError != null) ...[
                          const SizedBox(height: 10),
                          Container(
                            padding: const EdgeInsets.all(10),
                            decoration: BoxDecoration(
                              color: c.danger.withValues(alpha: 0.14),
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(color: c.danger.withValues(alpha: 0.5)),
                            ),
                            child: Text(
                              app.connectionError!,
                              style: TextStyle(fontSize: 12, color: c.danger),
                            ),
                          ),
                        ],
                        if (app.savedServers.isNotEmpty) ...[
                          const SizedBox(height: 12),
                          Text('Recent servers', style: TextStyle(fontSize: 11.5, color: c.muted)),
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 6,
                            runSpacing: 6,
                            children: [
                              for (final s in app.savedServers)
                                InputChip(
                                  label: Text(s, style: const TextStyle(fontSize: 11.5)),
                                  onPressed: () => _connect(s),
                                  onDeleted: () => app.removeSavedServer(s),
                                  visualDensity: VisualDensity.compact,
                                ),
                            ],
                          ),
                        ],
                      ],
                    ),
                  ),

                  // Step 2: Authentication card (shown once server is reachable)
                  if (app.serverReachable && !app.isAuthenticated) ...[
                    const SizedBox(height: 16),
                    Container(
                      padding: const EdgeInsets.all(16),
                      decoration: BoxDecoration(
                        color: c.surface,
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(color: c.border),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(
                            needsSetup
                                ? 'Create Admin Account'
                                : (showRegister ? 'Create Account' : 'Sign In'),
                            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: c.text),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            needsSetup
                                ? 'First account becomes administrator and owns existing chats.'
                                : 'Connected to ${app.serverUrl}',
                            style: TextStyle(fontSize: 12, color: c.muted),
                          ),
                          const SizedBox(height: 14),
                          TextField(
                            controller: _userCtrl,
                            textInputAction: TextInputAction.next,
                            decoration: const InputDecoration(
                              labelText: 'Username',
                              prefixIcon: Icon(Icons.person_outline, size: 18),
                            ),
                          ),
                          const SizedBox(height: 10),
                          TextField(
                            controller: _passCtrl,
                            obscureText: _obscure,
                            textInputAction: showRegister ? TextInputAction.next : TextInputAction.done,
                            onSubmitted: showRegister ? null : (_) => _submitAuth(),
                            decoration: InputDecoration(
                              labelText: 'Password',
                              prefixIcon: const Icon(Icons.lock_outline, size: 18),
                              suffixIcon: IconButton(
                                icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined, size: 18),
                                onPressed: () => setState(() => _obscure = !_obscure),
                              ),
                            ),
                          ),
                          if (showRegister) ...[
                            const SizedBox(height: 10),
                            TextField(
                              controller: _confirmCtrl,
                              obscureText: _obscure,
                              textInputAction: TextInputAction.done,
                              onSubmitted: (_) => _submitAuth(),
                              decoration: const InputDecoration(
                                labelText: 'Confirm Password (8+ chars)',
                                prefixIcon: Icon(Icons.lock_outline, size: 18),
                              ),
                            ),
                          ],
                          if (_authError != null) ...[
                            const SizedBox(height: 10),
                            Text(_authError!, style: TextStyle(fontSize: 12.5, color: c.danger)),
                          ],
                          const SizedBox(height: 14),
                          FilledButton(
                            onPressed: _authBusy ? null : _submitAuth,
                            style: FilledButton.styleFrom(
                              backgroundColor: c.accent,
                              padding: const EdgeInsets.symmetric(vertical: 12),
                            ),
                            child: _authBusy
                                ? const SizedBox(
                                    width: 18,
                                    height: 18,
                                    child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                                  )
                                : Text(showRegister ? 'Create Account' : 'Sign In'),
                          ),
                          if (!needsSetup && status?.openRegistration == true) ...[
                            const SizedBox(height: 8),
                            TextButton(
                              onPressed: () => setState(() {
                                _isRegisterMode = !_isRegisterMode;
                                _authError = null;
                              }),
                              child: Text(_isRegisterMode
                                  ? 'Already have an account? Sign in'
                                  : 'Need an account? Register'),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],

                  const SizedBox(height: 16),
                  Text(
                    'Tip: Make sure RiSriGPT is running on your PC with LAN access (start-server.bat listens on 0.0.0.0:3000) and your phone is on the same Wi-Fi or Tailscale network.',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 11.5, color: c.muted),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
