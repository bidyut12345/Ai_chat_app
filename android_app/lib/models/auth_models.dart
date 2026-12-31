class AppUser {
  final int id;
  final String username;
  final bool isAdmin;
  final String? createdAt;
  final int conversationCount;

  const AppUser({
    required this.id,
    required this.username,
    required this.isAdmin,
    this.createdAt,
    this.conversationCount = 0,
  });

  factory AppUser.fromJson(Map<String, dynamic> j) {
    return AppUser(
      id: (j['id'] as num?)?.toInt() ?? 0,
      username: (j['username'] ?? '').toString(),
      isAdmin: j['is_admin'] == true || j['is_admin'] == 1,
      createdAt: j['created_at']?.toString(),
      conversationCount: (j['conversation_count'] as num?)?.toInt() ?? 0,
    );
  }
}

class AuthStatus {
  final bool authenticated;
  final AppUser? user;
  final bool needsSetup;
  final bool openRegistration;

  const AuthStatus({
    required this.authenticated,
    required this.user,
    required this.needsSetup,
    required this.openRegistration,
  });

  factory AuthStatus.fromJson(Map<String, dynamic> j) {
    return AuthStatus(
      authenticated: j['authenticated'] == true,
      user: j['user'] is Map<String, dynamic>
          ? AppUser.fromJson(j['user'] as Map<String, dynamic>)
          : null,
      needsSetup: j['needs_setup'] == true,
      openRegistration: j['open_registration'] == true,
    );
  }
}

class AiServerHealth {
  final bool ok;
  final String baseUrl;
  final int modelCount;
  final List<String> models;
  final String? error;

  const AiServerHealth({
    required this.ok,
    required this.baseUrl,
    this.modelCount = 0,
    this.models = const [],
    this.error,
  });

  factory AiServerHealth.fromJson(Map<String, dynamic> j) {
    final rawModels = j['models'];
    return AiServerHealth(
      ok: j['ok'] == true,
      baseUrl: (j['baseUrl'] ?? '').toString(),
      modelCount: (j['modelCount'] as num?)?.toInt() ?? 0,
      models: rawModels is List
          ? rawModels.map((e) => e.toString()).toList()
          : const [],
      error: j['error']?.toString(),
    );
  }
}
